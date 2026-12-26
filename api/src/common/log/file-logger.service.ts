/**
 * 文件日志服务（按日期与大小滚动写入 JSON Lines）。
 *
 * 职责：缓冲写入、按 UTF-8 字节分片与总容量淘汰（委托 LogFileStore）、昨日归档、慢 SQL 落盘。
 *
 * ⚠️ 归档与保留清理的**调度**已收编到 TaskModule（见 src/modules/task/），
 * 本服务只负责「怎么做」，不自带归档/清理定时器；但有一路 30 秒的容量参数同步定时器，
 * 用于多实例部署时其他实例也能收敛到后台「参数管理」里的最新文件容量。
 */
import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { promises as fsp } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import dayjs from 'dayjs';
import { config } from '../config/config.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { FILE_LIMIT_KEY, TOTAL_LIMIT_KEY, FILE_LIMIT_SEEDS, parseFileLimits } from './log-limits.js';
import { LogFileStore, type LogKind, type LogLine } from './log-file-store.js';

export type { LogKind } from './log-file-store.js';

const MAX_PENDING_BYTES = 4 * 1024 ** 2;
const FLUSH_MS = 25;
const SYNC_LIMITS_MS = 30_000;

function truncationNotice(originalBytes: number): string {
  return JSON.stringify({ time: new Date().toISOString(), truncated: true, originalBytes }) + '\n';
}

/**
 * 拼 tar 归档参数。
 *
 * 为什么单独抽成纯函数：Windows 上 GNU tar 会把带盘符的绝对路径（C:\...）当成
 * 「主机:路径」解析，直接报 `tar (child): Cannot connect to C: resolve failed`
 * 并以退出码 2 结束——这个坑只有把参数摊开看才发现，必须由测试跨平台钉住
 * （真机打包测试只在 Windows 上能暴露）。Unix 上不加这个 GNU 专属选项（BSD/bsdtar 不认）。
 *
 * @param params 打包目标
 * @param params.tarPath 产物 .tar.gz 路径
 * @param params.workDir 变更目录（对应 -C）
 * @param params.names 要打包的文件名（相对 workDir）
 * @param params.platform 运行平台，默认取 process.platform（测试注入用）
 * @returns tar 命令行参数数组
 */
export function buildArchiveArgs(params: {
  tarPath: string;
  workDir: string;
  names: string[];
  platform?: string;
}): string[] {
  const localFlag =
    (params.platform ?? process.platform) === 'win32' && path.win32.isAbsolute(params.tarPath) ? ['--force-local'] : [];
  return [...localFlag, '-czf', params.tarPath, '-C', params.workDir, ...params.names];
}

@Injectable()
export class FileLoggerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(FileLoggerService.name);
  private readonly store = new LogFileStore(config.log);
  private lines: LogLine[] = [];
  private buffered = 0;
  private dropped = 0;
  private timer?: NodeJS.Timeout;
  private limitTimer?: NodeJS.Timeout;
  private syncing: Promise<void> = Promise.resolve();
  private pending: Promise<void> = Promise.resolve();
  private stopped = false;

  constructor(private readonly prisma: PrismaService) {}

  async onModuleInit(): Promise<void> {
    // 首次升级时种子尚未执行，缺失的项采用即将写入的环境初始值。
    await this.loadLimits(true);
    this.subscribeSlowSql();
    this.scheduleLimitSync();
  }

  private async loadLimits(initial = false): Promise<void> {
    const rows = await this.prisma.sysConfig.findMany({
      where: { systemFlag: 1, configKey: { in: [FILE_LIMIT_KEY, TOTAL_LIMIT_KEY] } },
      select: { configKey: true, configValue: true },
    });
    const limits = parseFileLimits(initial ? [...FILE_LIMIT_SEEDS, ...rows] : rows);
    await this.serialize(() => this.store.applyLimits(limits));
  }

  /** 保存后立即同步。读库和写文件分开排队，避免慢查询阻塞日志写入或旧结果覆盖新设置。 */
  refreshLimits(): Promise<void> {
    if (this.stopped) {
      return this.syncing;
    }
    this.syncing = this.syncing
      .then(() => this.loadLimits())
      .catch((error: unknown) => {
        this.logger.warn(
          `[FileLogger] 容量同步或清理失败，将自动重试: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    return this.syncing;
  }

  /** 其他实例也要同步平台设置。空闲时仍需收紧旧文件的总容量。 */
  private scheduleLimitSync(): void {
    if (this.stopped) {
      return;
    }
    this.limitTimer = setTimeout(() => {
      void this.refreshLimits().then(() => this.scheduleLimitSync());
    }, SYNC_LIMITS_MS);
    this.limitTimer.unref();
  }

  /**
   * 订阅 Prisma 查询事件：耗时超过 `LOG_SLOW_SQL_MS` 的写入 `db-YYYY-MM-DD.log`。
   * 仅当 `DB_LOGGING=true` 时 Prisma 才会发出事件（见 PrismaService 的 log 配置）。
   */
  private subscribeSlowSql(): void {
    if (!config.db.logging) {
      return;
    }
    this.prisma.onQuery((event) => {
      if (event.duration >= config.log.slowSqlMs) {
        this.slowSql(event.query, event.duration);
      }
    });
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    if (this.limitTimer) {
      clearTimeout(this.limitTimer);
    }
    await this.syncing;
    await this.flush();
  }

  /** 串行处理文件状态变更。一次失败不会阻塞后续批次。 */
  private serialize<T>(action: () => Promise<T>): Promise<T> {
    const result = this.pending.then(action);
    this.pending = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /** 小批写入，限制排队中与写入中的字节数，防止磁盘变慢时内存持续增长。 */
  write(kind: LogKind, payload: Record<string, unknown>): void {
    if (this.stopped) {
      return;
    }
    try {
      const now = new Date();
      let text = JSON.stringify({ time: now.toISOString(), ...payload }) + '\n';
      let bytes = Buffer.byteLength(text);
      if (bytes > Math.min(this.store.fileMaxBytes, MAX_PENDING_BYTES)) {
        text = truncationNotice(bytes);
        bytes = Buffer.byteLength(text);
      }
      if (this.buffered + bytes > MAX_PENDING_BYTES) {
        this.dropped++;
        return;
      }
      this.lines.push({ kind, day: dayjs(now).format('YYYY-MM-DD'), text, bytes });
      this.buffered += bytes;
      if (!this.timer) {
        this.timer = setTimeout(() => void this.flush(), FLUSH_MS);
        this.timer.unref();
      }
    } catch (error) {
      this.logger.error(`[FileLogger] 序列化失败: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
    }
    this.timer = undefined;
    if (this.lines.length === 0) {
      return this.pending;
    }
    const batch = this.lines;
    const reserved = batch.reduce((sum, line) => sum + line.bytes, 0);
    this.lines = [];
    return this.serialize(async () => {
      try {
        // 排队期间单文件上限可能已下调，按实际落盘时的上限处理超长行。
        for (const line of batch) {
          if (line.bytes <= this.store.fileMaxBytes) {
            continue;
          }
          line.text = truncationNotice(line.bytes);
          line.bytes = Buffer.byteLength(line.text);
        }
        await this.store.append(batch);
      } catch (error) {
        this.logger.error(`[FileLogger] 写入失败: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        this.buffered -= reserved;
        if (this.dropped) {
          this.logger.warn(`[FileLogger] 写入积压，已跳过 ${this.dropped} 条文件日志`);
          this.dropped = 0;
        }
      }
    });
  }

  /** 写应用日志。 */
  info(message: string, meta?: Record<string, unknown>): void {
    this.write('app', { level: 'info', message, ...meta });
  }

  /** 写错误日志。 */
  error(message: string, meta?: Record<string, unknown>): void {
    this.write('error', { level: 'error', message, ...meta });
  }

  /** 写 HTTP 访问日志。 */
  access(meta: Record<string, unknown>): void {
    this.write('access', meta);
  }

  /** 记录慢 SQL。 */
  slowSql(sql: string, durationMs: number): void {
    this.write('db', { sql: sql.slice(0, 4000), duration: durationMs, threshold: config.log.slowSqlMs });
  }

  /** 归档前先排空昨日写入，打包期间允许继续写今天的日志。 */
  async archiveYesterday(): Promise<void> {
    const yesterday = dayjs().subtract(1, 'day').format('YYYY-MM-DD');
    await this.flush();
    const targets = await this.serialize(() => this.store.beginArchive(yesterday));
    if (!targets.length) {
      return;
    }
    const archiveDir = path.join(config.log.archiveDir, yesterday);
    const tarPath = path.join(archiveDir, `${yesterday}.tar.gz`);
    const tempPath = `${tarPath}.${process.pid}.tmp`;
    let complete = false;
    try {
      await fsp.mkdir(archiveDir, { recursive: true });
      // 归档名相对 cwd，无 Windows 盘符，兼容 GNU tar 和系统自带的 bsdtar。
      await this.pack(archiveDir, path.basename(tempPath), targets);
      await fsp.rename(tempPath, tarPath);
      complete = true;
    } finally {
      if (!complete) {
        await fsp.unlink(tempPath).catch(() => undefined);
      }
      await this.serialize(() =>
        this.store.finishArchive(yesterday, targets, complete ? tarPath : undefined, config.log.keepSourceAfterArchive),
      );
    }
    this.info('日志归档完成', { date: yesterday, archive: tarPath });
  }

  private async pack(archiveDir: string, name: string, targets: string[]): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        config.log.tarBin,
        buildArchiveArgs({
          tarPath: name,
          workDir: config.log.dir,
          names: targets.map((t) => path.basename(t)),
        }),
        { cwd: archiveDir },
      );
      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.on('close', (code) => {
        if (code === 0) {
          resolve();
        } else {
          reject(new Error(`tar 退出码 ${code}: ${stderr}`));
        }
      });
      child.on('error', (error: NodeJS.ErrnoException) => {
        // Windows 开发机常见：PATH 里没有 tar.exe，spawn 直接 ENOENT。
        // 裸抛 "spawn tar ENOENT" 没人知道要装什么、怎么配，故补一句可操作提示。
        if (error.code === 'ENOENT') {
          reject(new Error(`未找到 tar 可执行文件（${config.log.tarBin}），可用环境变量 TAR_BIN 指定绝对路径`));
          return;
        }
        reject(error);
      });
    });
  }

  /** 读取当日尚未归档或淘汰的全部分片，按写入顺序拼接。 */
  async readLogFile(kind: LogKind, date: Date): Promise<string> {
    await this.flush();
    return this.serialize(async () => {
      await this.store.init();
      const parts = this.store.parts(dayjs(date).format('YYYY-MM-DD'), kind);
      const chunks: string[] = [];
      for (const part of parts) {
        chunks.push(await fsp.readFile(part.file, 'utf8'));
      }
      return chunks.join('');
    });
  }
}
