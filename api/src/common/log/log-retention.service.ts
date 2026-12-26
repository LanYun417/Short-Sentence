/**
 * 数据库日志保留服务：按「天数」与「每表最大条数」双维度清理。
 *
 * 为什么要按条数上限：只按天数清理时，短时间内被集中刷量（如 Redis 降级时限流失效）
 * 仍能让单表暴涨到千万行、撑爆磁盘与备份。按条数上限在写入后合并检查，超出即分批删最旧，
 * 把单表体量钉死在可预期范围内；调低上限也会清理历史积压。
 *
 * 设计要点：
 * - 入库成功后只标记 dirty，不在请求链路里逐条 COUNT；每 10 秒窗口合并检查一次；
 * - 用真实记录的时间 + id 找到第 N+1 条，删该条及更早记录（自增 id 可能因批量删除不连续，不能按 max(id)-N）；
 * - 先取主键再分批删（每批 1000），避免单条大 DELETE 长锁表；
 * - 上限取自 `sys_config` 内置参数（后台「参数管理」可改），缺失时回落环境变量初始值。
 */
import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service.js';
import { config } from '../config/config.js';
import { TaskRunStatus } from '../config/constants.js';
import { LOG_ROW_LIMITS, LOG_TABLES, parseLogLimit, type LogTable } from './log-limits.js';

const BATCH = 1000;
const CHECK_INTERVAL_MS = 10_000;
const idPage = { select: { id: true }, take: BATCH } as const;

/** 先取主键再分批删，避免 MySQL 在同一条 DELETE 中重复打开目标表。 */
async function removeBatches(
  find: () => Promise<{ id: bigint }[]>,
  remove: (ids: bigint[]) => Promise<unknown>,
  shouldContinue?: () => Promise<boolean>,
): Promise<void> {
  for (;;) {
    const rows = await find();
    if (!rows.length) {
      return;
    }
    await remove(rows.map(({ id }) => id));
    if (rows.length < BATCH) {
      return;
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (shouldContinue && !(await shouldContinue())) {
      return;
    }
  }
}

@Injectable()
export class LogRetentionService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(LogRetentionService.name);
  private readonly dirty = new Set<LogTable>();
  private timer?: NodeJS.Timeout;
  private pending?: Promise<void>;
  private stopped = false;

  constructor(private readonly prisma: PrismaService) {}

  onApplicationBootstrap(): void {
    // 升级或调低限额后，即使某张表没有新流量也要清理历史积压。
    if (!config.log.retentionEnabled) {
      return;
    }
    for (const table of LOG_TABLES) {
      this.written(table);
    }
  }

  /** 写日志成功后调用：标记该表待检查，合并到 10 秒窗口执行。 */
  written(table: LogTable): void {
    if (!config.log.retentionEnabled || this.stopped) {
      return;
    }
    this.dirty.add(table);
    this.schedule();
  }

  private schedule(): void {
    if (!this.dirty.size || this.stopped || this.timer || this.pending) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, CHECK_INTERVAL_MS);
    this.timer.unref();
  }

  /** 合并写入后再读参数，避免逐条查库；失败时保留 dirty 下一轮重试。 */
  flush(): Promise<void> {
    if (this.pending) {
      return this.pending;
    }
    if (this.timer) {
      clearTimeout(this.timer);
    }
    this.timer = undefined;
    const tables = [...this.dirty.values()];
    this.dirty.clear();
    this.pending = this.trimTables(tables).finally(() => {
      this.pending = undefined;
      this.schedule();
    });
    return this.pending;
  }

  private async trimTables(tables: LogTable[]): Promise<void> {
    for (const table of tables) {
      try {
        await this.trim(table);
      } catch (error) {
        this.logger.warn(`${table} 条数清理失败，将重试: ${error instanceof Error ? error.message : String(error)}`);
        this.dirty.add(table);
      }
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
    }
    await this.pending;
    if (this.dirty.size) {
      await this.flush();
    }
  }

  /** 读取某表的当前条数上限（内置参数优先，缺失回落环境变量初始值）。 */
  private async maxRows(table: LogTable): Promise<number> {
    const { configKey } = LOG_ROW_LIMITS[table];
    const row = await this.prisma.sysConfig.findUnique({ where: { configKey }, select: { configValue: true } });
    if (!row) {
      return config.log.maxRows[table];
    }
    const limit = parseLogLimit(row.configValue);
    if (limit === null) {
      throw new Error(`系统参数 ${configKey} 无效，请在参数管理中设置正整数`);
    }
    return limit;
  }

  /** 按条数上限删除最旧记录，保留最新 N 条。 */
  private async trim(table: LogTable): Promise<void> {
    if (!config.log.retentionEnabled) {
      return;
    }
    const skip = await this.maxRows(table);
    // 清理大量积压时，其他实例也可能调高上限。后续批次不能沿用旧的删除边界。
    const sameLimit = async () => {
      if ((await this.maxRows(table)) === skip) {
        return true;
      }
      this.written(table);
      return false;
    };
    switch (table) {
      case 'httpLog': {
        const cutoff = await this.prisma.httpLog.findFirst({
          orderBy: [{ time: 'desc' }, { id: 'desc' }],
          skip,
          select: { time: true, id: true },
        });
        if (!cutoff) {
          return;
        }
        const where = { OR: [{ time: { lt: cutoff.time } }, { time: cutoff.time, id: { lte: cutoff.id } }] };
        return removeBatches(
          () => this.prisma.httpLog.findMany({ ...idPage, orderBy: [{ time: 'asc' }, { id: 'asc' }], where }),
          (ids) => this.prisma.httpLog.deleteMany({ where: { id: { in: ids } } }),
          sameLimit,
        );
      }
      case 'operationLog': {
        const cutoff = await this.prisma.operationLog.findFirst({
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip,
          select: { createdAt: true, id: true },
        });
        if (!cutoff) {
          return;
        }
        const where = {
          OR: [{ createdAt: { lt: cutoff.createdAt } }, { createdAt: cutoff.createdAt, id: { lte: cutoff.id } }],
        };
        return removeBatches(
          () => this.prisma.operationLog.findMany({ ...idPage, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], where }),
          (ids) => this.prisma.operationLog.deleteMany({ where: { id: { in: ids } } }),
          sameLimit,
        );
      }
      case 'loginLog': {
        const cutoff = await this.prisma.loginLog.findFirst({
          orderBy: [{ loginAt: 'desc' }, { id: 'desc' }],
          skip,
          select: { loginAt: true, id: true },
        });
        if (!cutoff) {
          return;
        }
        const where = {
          OR: [{ loginAt: { lt: cutoff.loginAt } }, { loginAt: cutoff.loginAt, id: { lte: cutoff.id } }],
        };
        return removeBatches(
          () => this.prisma.loginLog.findMany({ ...idPage, orderBy: [{ loginAt: 'asc' }, { id: 'asc' }], where }),
          (ids) => this.prisma.loginLog.deleteMany({ where: { id: { in: ids } } }),
          sameLimit,
        );
      }
      case 'taskLog': {
        // 任务尚在执行时还需要按 id 更新终态，只对已结束的记录应用上限。
        const status = { not: TaskRunStatus.RUNNING };
        const cutoff = await this.prisma.taskLog.findFirst({
          where: { status },
          orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
          skip,
          select: { startedAt: true, id: true },
        });
        if (!cutoff) {
          return;
        }
        const where = {
          status,
          OR: [{ startedAt: { lt: cutoff.startedAt } }, { startedAt: cutoff.startedAt, id: { lte: cutoff.id } }],
        };
        return removeBatches(
          () => this.prisma.taskLog.findMany({ ...idPage, orderBy: [{ startedAt: 'asc' }, { id: 'asc' }], where }),
          (ids) => this.prisma.taskLog.deleteMany({ where: { id: { in: ids }, status } }),
          sameLimit,
        );
      }
    }
  }

  /**
   * 每日定时任务或管理端手动触发：同时执行「按天数」与「按条数」清理。
   * 与写入触发的检查共用执行位，避免同时扫描、删除同一批记录。
   */
  async cleanExpiredLogs(): Promise<void> {
    if (!config.log.retentionEnabled) {
      return;
    }
    while (this.pending) {
      await this.pending;
    }
    if (this.timer) {
      clearTimeout(this.timer);
    }
    this.timer = undefined;
    this.dirty.clear();
    this.pending = this.cleanAll().finally(() => {
      this.pending = undefined;
      this.schedule();
    });
    await this.pending;
  }

  private async cleanAll(): Promise<void> {
    const before = (days: number) => new Date(Date.now() - days * 86_400_000);
    const time = { lt: before(config.log.httpLogRetentionDays) };
    const createdAt = { lt: before(config.log.operationLogRetentionDays) };
    const loginAt = { lt: before(config.log.loginLogRetentionDays) };
    const aiCreatedAt = { lt: before(config.log.aiLogRetentionDays) };
    await removeBatches(
      () => this.prisma.httpLog.findMany({ ...idPage, orderBy: [{ time: 'asc' }, { id: 'asc' }], where: { time } }),
      (ids) => this.prisma.httpLog.deleteMany({ where: { id: { in: ids } } }),
    );
    await removeBatches(
      () =>
        this.prisma.operationLog.findMany({
          ...idPage,
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          where: { createdAt },
        }),
      (ids) => this.prisma.operationLog.deleteMany({ where: { id: { in: ids } } }),
    );
    await removeBatches(
      () =>
        this.prisma.loginLog.findMany({ ...idPage, orderBy: [{ loginAt: 'asc' }, { id: 'asc' }], where: { loginAt } }),
      (ids) => this.prisma.loginLog.deleteMany({ where: { id: { in: ids } } }),
    );
    // AI 调用日志（增长最快的表：生题/生图/造句/词根每次一行）
    await removeBatches(
      () =>
        this.prisma.aiCallLog.findMany({
          ...idPage,
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          where: { createdAt: aiCreatedAt },
        }),
      (ids) => this.prisma.aiCallLog.deleteMany({ where: { id: { in: ids } } }),
    );
    for (const table of LOG_TABLES) {
      await this.trim(table);
    }
  }
}
