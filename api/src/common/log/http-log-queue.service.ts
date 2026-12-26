/**
 * HTTP 访问日志写入缓冲。
 * 模块职责：把「每个请求一条 INSERT」合并为 `createMany` 批量写入，降低数据库往返与连接占用。
 *
 * 设计取舍：
 * - 访问日志是可丢失的观测数据，积压达到上限时淘汰最早的待写记录，保留较新的访问；
 * - 队列达到阈值立即写，否则 500ms 定时写；`onModuleDestroy` 时强制 flush，正常退出不丢尾部；
 * - 写入失败只记 warn，不影响任何业务响应；
 * - 写入成功后通知 LogRetentionService 按条数上限检查，把单表体量钉在可预期范围。
 */
import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { LogRetentionService } from './log-retention.service.js';
import { config } from '../config/config.js';

/** 定时刷盘间隔（毫秒）。 */
const FLUSH_INTERVAL_MS = 500;

/** 达到该条数立即刷盘。 */
const FLUSH_THRESHOLD = 50;

@Injectable()
export class HttpLogQueueService implements OnModuleDestroy {
  private readonly logger = new Logger(HttpLogQueueService.name);
  private readonly buffer: Prisma.HttpLogCreateManyInput[] = [];
  private timer: NodeJS.Timeout | null = null;
  private pendingFlush: Promise<void> | null = null;
  private dropped = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly retention: LogRetentionService,
  ) {}

  /** 入队一条访问日志；队列满时淘汰最早的待写记录。 */
  enqueue(record: Prisma.HttpLogCreateManyInput): void {
    if (this.buffer.length >= config.log.httpQueueMaxSize) {
      this.buffer.shift();
      this.dropped++;
    }
    this.buffer.push(record);
    if (this.buffer.length >= Math.min(FLUSH_THRESHOLD, config.log.httpQueueMaxSize)) {
      void this.flush();
      return;
    }
    this.schedule();
  }

  /** 安排一次定时刷盘（已有定时器时不重复安排）。 */
  private schedule(): void {
    if (this.timer) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, FLUSH_INTERVAL_MS);
    // 不因未刷盘的定时器阻止进程退出（退出前 onModuleDestroy 会再 flush 一次）
    this.timer.unref();
  }

  /** 刷盘；已有写入在途时复用同一个 Promise，保证 onModuleDestroy 能等到真正写完。 */
  flush(): Promise<void> {
    if (this.pendingFlush) {
      return this.pendingFlush;
    }
    if (this.buffer.length === 0) {
      return Promise.resolve();
    }
    const batch = this.buffer.splice(0, FLUSH_THRESHOLD);
    if (this.dropped) {
      this.logger.warn(`HTTP 日志队列已满，淘汰最早的 ${this.dropped} 条待写记录`);
      this.dropped = 0;
    }
    this.pendingFlush = this.writeBatch(batch).finally(() => {
      this.pendingFlush = null;
      if (this.buffer.length >= Math.min(FLUSH_THRESHOLD, config.log.httpQueueMaxSize)) {
        void this.flush();
      } else if (this.buffer.length > 0) {
        this.schedule();
      }
    });
    return this.pendingFlush;
  }

  /** 写入一批日志（失败只告警，不抛出）。 */
  private async writeBatch(batch: Prisma.HttpLogCreateManyInput[]): Promise<void> {
    try {
      await this.prisma.httpLog.createMany({ data: batch });
      this.retention.written('httpLog');
    } catch (error) {
      this.logger.warn(
        `批量写入 HTTP 日志失败（丢弃 ${batch.length} 条）: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    while (this.pendingFlush || this.buffer.length) {
      await this.flush();
    }
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
