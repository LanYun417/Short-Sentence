/**
 * 定时任务服务。
 * 模块职责：把任务注册表注册到 SchedulerRegistry、执行任务并落执行记录、对外提供查询。
 *
 * 三件事的边界：
 * - **注册**（onModuleInit）：按注册表逐个建 cron 任务；已停用的任务不注册。
 * - **执行**（runTask）：自动触发与手动触发走同一条路径，保证执行记录口径一致。
 * - **查询**（listTasks / listTaskLogs）：管理端读执行记录与调度状态。
 *
 * 关于「启动补跑」：cron 只能按点触发，若服务在计划时刻之后才启动，当天那次就会漏掉
 * （日志归档尤其不能漏——昨天的日志会一直堆着）。故启动时会补跑一次：
 * 若「该任务本调度周期内尚无成功执行记录」，则立即执行一次。
 */
import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { SchedulerRegistry } from '@nestjs/schedule';
import { CronJob } from 'cron';
import { TaskRunStatus, TaskTrigger } from '../../common/config/constants.js';
import { AppException } from '../../common/exception/app.exception.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { RedisService } from '../../common/redis/redis.service.js';
import { FileLoggerService } from '../../common/log/file-logger.service.js';
import { LogRetentionService } from '../../common/log/log-retention.service.js';
import { ImageScaleService } from '../../common/file/file-guards.js';
import { SentenceGenService } from '../sentence/sentence-gen.service.js';
import { SentenceService } from '../sentence/sentence.service.js';
import { DailyReminderService } from '../mail/daily-reminder.service.js';
import { WeeklyReportService } from '../mail/weekly-report.service.js';
import { WordRootService } from '../client/word-root/word-root.service.js';
import { SentenceCardService } from '../client/sentence-card/sentence-card.service.js';
import { ChainService } from '../client/chain/chain.service.js';
import { StageService } from '../client/stage/stage.service.js';
import { TeamService } from '../client/team/team.service.js';
import { buildPageResult, parsePagination } from '../../common/utils/utils.js';
import { ConfigService } from '../config/config.service.js';
import { AiSettingsService } from '../../common/ai/ai-settings.service.js';
import { resolveModel } from '../../common/ai/ai-protocol.js';
import {
  buildTaskRegistry,
  cronOf,
  renderTaskDescription,
  type TaskContext,
  type TaskDefinition,
  type TaskDeps,
  type TaskModelLabels,
} from './task.registry.js';

/** 每日提醒的可配置项（存 sys_config，后台「参数管理」可改）。 */
const REMINDER_CONFIG_KEYS = {
  enabled: 'sys.mail.reminderEnabled',
  hour: 'sys.mail.reminderHour',
  minute: 'sys.mail.reminderMinute',
} as const;

/** 每日提醒任务名（重排时按名查找）。 */
const REMINDER_TASK_NAME = 'daily-reminder';

/** 默认发送时间（配置缺失/非法时回退）。 */
const DEFAULT_REMINDER_HOUR = 18;
const DEFAULT_REMINDER_MINUTE = 0;

/** 任务列表项（管理端展示）。 */
export interface TaskItem {
  /** 任务标识 */
  name: string;
  /** 任务名称 */
  title: string;
  /** 任务说明 */
  description: string;
  /** cron 表达式（6 位：秒 分 时 日 月 周） */
  cron: string;
  /** 是否启用（false = 已停用，不参与调度） */
  enabled: boolean;
  /** 下次执行时间；已停用为 null */
  nextRunAt: Date | null;
  /** 是否正在执行中 */
  running: boolean;
  /** 上次执行摘要（从未执行过为 null） */
  lastRun: TaskRunSummary | null;
}

/** 单次执行的摘要。 */
export interface TaskRunSummary {
  /** 执行状态 */
  status: TaskRunStatus;
  /** 触发方式 */
  trigger: TaskTrigger;
  /** 开始时间 */
  startedAt: Date;
  /** 结束时间（执行中为 null） */
  finishedAt: Date | null;
  /** 耗时（毫秒） */
  durationMs: number;
  /** 失败原因 */
  errorMessage: string | null;
  /** 手动触发人账号 */
  operator: string | null;
}

/** 执行记录列表项。 */
export interface TaskLogItem extends TaskRunSummary {
  id: number;
  /** 任务标识 */
  taskName: string;
  /** 任务名称（快照） */
  taskTitle: string;
}

/** 手动执行的结果。 */
export interface TaskRunResult {
  /** 任务标识 */
  name: string;
  /** 任务名称 */
  title: string;
  /** 执行状态 */
  status: TaskRunStatus;
  /** 耗时（毫秒） */
  durationMs: number;
  /** 失败原因（成功为 null） */
  errorMessage: string | null;
  /** 开始时间 */
  startedAt: Date;
  /** 结束时间 */
  finishedAt: Date;
}

/**
 * 读取查询串里的整数筛选值。
 * 空值返回 undefined（表示不筛选）；非数字返回 undefined 而不是 NaN——
 * NaN 传给 Prisma 会抛出难以理解的类型错误，忽略非法值更符合「筛选条件不匹配」的语义。
 */
function readFilterNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** 任务分布式锁的 TTL：30 分钟。只作崩溃兜底（进程被杀拿不到锁也会自动过期），正常执行完即释放。 */
const TASK_LOCK_TTL_MS = 30 * 60 * 1000;

/** 任务执行体的依赖（由本服务注入真实实现后传给注册表工厂）。 */
@Injectable()
export class TaskService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TaskService.name);
  /** 任务定义表（name → 定义） */
  private readonly definitions = new Map<string, TaskDefinition>();
  /** 正在执行中的任务名（防同任务重入） */
  private readonly running = new Set<string>();
  /** 任务依赖（延迟到 onModuleInit 组装，避免构造期注入顺序问题） */
  private deps: TaskDeps | null = null;
  /** 参数变更订阅的取消函数（销毁时解除） */
  private reminderUnsubscribe: (() => void) | null = null;
  /** 重排串行链：连续改小时/分钟/开关时，避免并发删建同一个 cron job */
  private rescheduleChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly prisma: PrismaService,
    private readonly schedulerRegistry: SchedulerRegistry,
    private readonly fileLogger: FileLoggerService,
    private readonly logRetention: LogRetentionService,
    private readonly imageScale: ImageScaleService,
    private readonly sentenceGen: SentenceGenService,
    private readonly sentenceService: SentenceService,
    private readonly wordRoot: WordRootService,
    private readonly sentenceCard: SentenceCardService,
    private readonly dailyReminder: DailyReminderService,
    private readonly weeklyReport: WeeklyReportService,
    private readonly chain: ChainService,
    private readonly stage: StageService,
    private readonly team: TeamService,
    private readonly configService: ConfigService,
    private readonly aiSettings: AiSettingsService,
    private readonly redis: RedisService,
  ) {}

  async onModuleInit(): Promise<void> {
    this.deps = {
      archiveLogs: () => this.fileLogger.archiveYesterday(),
      cleanLogs: () => this.logRetention.cleanExpiredLogs(),
      sweepImageCache: async () => {
        await this.imageScale.sweep();
      },
      generateSentences: () => this.sentenceGen.runScheduled(),
      cleanAnswerRecords: async () => {
        await this.sentenceService.cleanupAnswerRecords();
      },
      ingestWordRoots: async () => {
        await this.wordRoot.ingestDaily();
      },
      generateDailySentenceCard: () => this.sentenceCard.generateDaily(),
      sendDailyReminders: () => this.dailyReminder.run(),
      sendWeeklyReports: () => this.weeklyReport.run(),
      generateWeeklyChainTopics: (count: number) => this.chain.generateWeeklyTopics(count),
      generateMissingStageCovers: () => this.stage.generateMissingScriptCovers(),
      generateMissingSceneCovers: () => this.sentenceGen.generateMissingCategoryCovers(),
      cleanTeamMessages: () => this.team.cleanTeamMessages(),
    };

    // 每日提醒的时间/开关存 sys_config（后台「参数管理」可改），启动时读出来覆盖注册表默认值
    const reminder = await this.readReminderSetting();
    const registry = buildTaskRegistry();
    const reminderItem = registry.find((item) => item.name === REMINDER_TASK_NAME);
    if (reminderItem) {
      reminderItem.schedule = { kind: 'daily', hour: reminder.hour, minute: reminder.minute };
      reminderItem.enabled = reminder.enabled;
    }

    for (const item of registry) {
      const definition: TaskDefinition = {
        name: item.name,
        title: item.title,
        description: item.description,
        schedule: item.schedule,
        cron: cronOf(item.schedule),
        enabled: item.enabled,
        handler: item.create(this.deps),
      };
      this.definitions.set(definition.name, definition);
      this.registerJob(definition);
    }

    // 参数保存后热更新：只关心提醒相关键，重排 cron（无需重启）
    this.reminderUnsubscribe = this.configService.onConfigChanged((key) => {
      if (key.startsWith('sys.mail.reminder')) {
        this.queueRescheduleReminder();
      }
    });

    await this.catchUpMissedTasks();
  }

  /**
   * 按任务定义注册 cron（停用则只记日志、不注册）。
   * 抽成方法：启动注册与参数变更后的重排共用同一段逻辑。
   */
  private registerJob(definition: TaskDefinition): void {
    if (!definition.enabled) {
      this.logger.warn(`[Task] 任务「${definition.title}」已停用，不注册调度`);
      return;
    }
    // 动态注册：cron 表达式来自配置（运行时才知道），故不能用 @Cron 装饰器
    const job = CronJob.from({
      cronTime: definition.cron,
      onTick: () => {
        void this.runTask(definition.name, TaskTrigger.AUTO, null);
      },
      start: true,
      name: definition.name,
      // 任务执行完才允许下一次触发：慢任务（如大批量删日志）不会因时间点密集而叠加
      waitForCompletion: true,
    });
    this.schedulerRegistry.addCronJob(definition.name, job);
    this.logger.log(
      `[Task] 已注册定时任务「${definition.title}」(cron: ${definition.cron})，下次执行 ${job.nextDate().toISO()}`,
    );
  }

  /**
   * 读取每日提醒配置。
   * 值来自 sys_config（后台「参数管理」），缺失/非法一律回退默认（18:00 开启）。
   */
  private async readReminderSetting(): Promise<{ enabled: boolean; hour: number; minute: number }> {
    const [enabledRow, hourRow, minuteRow] = await Promise.all([
      this.configService.getConfigData(REMINDER_CONFIG_KEYS.enabled),
      this.configService.getConfigData(REMINDER_CONFIG_KEYS.hour),
      this.configService.getConfigData(REMINDER_CONFIG_KEYS.minute),
    ]);
    return {
      enabled: enabledRow?.configValue.trim() !== '0',
      hour: this.parseConfigInt(hourRow?.configValue, 0, 23, DEFAULT_REMINDER_HOUR),
      minute: this.parseConfigInt(minuteRow?.configValue, 0, 59, DEFAULT_REMINDER_MINUTE),
    };
  }

  /** 解析整数配置；空值 / 非整数 / 越界回退默认值。 */
  private parseConfigInt(raw: string | undefined, min: number, max: number, fallback: number): number {
    const text = raw?.trim() ?? '';
    if (!text) {
      return fallback;
    }
    const value = Number(text);
    return Number.isInteger(value) && value >= min && value <= max ? value : fallback;
  }

  /** 串行排队重排（连续改多个参数时避免并发删建同一 job）。 */
  private queueRescheduleReminder(): void {
    this.rescheduleChain = this.rescheduleChain
      .then(() => this.rescheduleReminder())
      .catch((error: unknown) => {
        this.logger.error(`[Task] 每日学习提醒邮件重排失败: ${error instanceof Error ? error.message : String(error)}`);
      });
  }

  /**
   * 按最新参数重排「每日学习提醒邮件」：先摘旧 job，再按新 cron 注册；
   * 停用时只摘不注册。参数保存后即时生效，无需重启。
   */
  private async rescheduleReminder(): Promise<void> {
    const definition = this.definitions.get(REMINDER_TASK_NAME);
    if (!definition) {
      return;
    }
    const setting = await this.readReminderSetting();
    definition.schedule = { kind: 'daily', hour: setting.hour, minute: setting.minute };
    definition.cron = cronOf(definition.schedule);
    definition.enabled = setting.enabled;

    if (this.schedulerRegistry.doesExist('cron', definition.name)) {
      this.schedulerRegistry.deleteCronJob(definition.name);
    }
    this.registerJob(definition);

    const time = `${setting.hour}:${String(setting.minute).padStart(2, '0')}`;
    this.logger.log(`[Task] 每日学习提醒邮件已按参数重排：${setting.enabled ? `${time} 启用` : '已停用'}`);
  }

  onModuleDestroy(): void {
    // 解除参数变更订阅，避免实例销毁后仍被回调
    this.reminderUnsubscribe?.();
    this.reminderUnsubscribe = null;
    // 主动摘除自己注册的 cron 任务：SchedulerRegistry 的清理只覆盖 @Cron 装饰器注册的那批
    for (const name of this.definitions.keys()) {
      if (this.schedulerRegistry.doesExist('cron', name)) {
        this.schedulerRegistry.deleteCronJob(name);
      }
    }
    this.definitions.clear();
  }

  /**
   * 启动补跑：对每个已启用的任务，若「本调度周期内尚无成功执行记录」，则立即执行一次。
   *
   * 判定「本调度周期」的口径：
   * - 每日任务（daily）：看**今天**的计划时刻是否已过，且今天没有成功记录；
   * - 周期任务（everyHours）：看距上次成功执行是否已超过一个周期；从未执行过则补跑。
   *
   * 补跑失败不影响启动（只记日志），否则一个任务失败会带崩整个服务。
   */
  private async catchUpMissedTasks(): Promise<void> {
    for (const definition of this.definitions.values()) {
      if (!definition.enabled) {
        continue;
      }
      const lastSuccess = await this.findLastSuccess(definition.name);
      const needCatchUp = this.shouldCatchUp(definition, lastSuccess);
      if (!needCatchUp) {
        continue;
      }
      this.logger.log(`[Task] 任务「${definition.title}」本周期尚未成功执行，启动时补跑一次`);
      // 不静默吞掉异常：补跑失败必须留下痕迹，否则运维会以为「已补跑」而实际什么都没发生
      void this.runTask(definition.name, TaskTrigger.AUTO, null).catch((error: unknown) => {
        this.logger.error(
          `[Task] 任务「${definition.title}」启动补跑失败: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }
  }

  /**
   * 判断任务是否需要启动补跑。
   * @param definition 任务定义
   * @param lastSuccess 最近一次成功执行的开始时间（无则 null）
   */
  private shouldCatchUp(definition: TaskDefinition, lastSuccess: Date | null): boolean {
    const schedule = definition.schedule;
    if (schedule.kind === 'daily') {
      const now = new Date();
      const pastScheduledTime =
        now.getHours() > schedule.hour || (now.getHours() === schedule.hour && now.getMinutes() >= schedule.minute);
      if (!pastScheduledTime) {
        return false;
      }
      // 今天还没成功过 → 补跑（跨天则 lastSuccess 必然是昨天之前，自然为 true）
      return !lastSuccess || this.isBeforeToday(lastSuccess);
    }
    if (schedule.kind === 'weekly') {
      // 本周的定时时刻（把今天回拨到目标星期几的 hour:minute）
      const now = new Date();
      const diff = (now.getDay() - schedule.dayOfWeek + 7) % 7;
      const scheduled = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate() - diff,
        schedule.hour,
        schedule.minute,
        0,
        0,
      );
      if (now < scheduled) return false;
      // 本周定时点已过、且本周还没成功过 → 补跑
      return !lastSuccess || lastSuccess < scheduled;
    }
    // 周期任务：距上次成功超过一个周期即补跑
    if (!lastSuccess) {
      return true;
    }
    const elapsedHours = (Date.now() - lastSuccess.getTime()) / 3_600_000;
    return elapsedHours >= schedule.hours;
  }

  /** 判断时间是否早于今天 00:00（本地时区）。 */
  private isBeforeToday(value: Date): boolean {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return value.getTime() < today.getTime();
  }

  /** 查某任务最近一次**成功**执行的开始时间。 */
  private async findLastSuccess(taskName: string): Promise<Date | null> {
    const row = await this.prisma.taskLog.findFirst({
      where: { taskName, status: TaskRunStatus.SUCCESS },
      orderBy: { startedAt: 'desc' },
      select: { startedAt: true },
    });
    return row?.startedAt ?? null;
  }

  /**
   * 执行任务（自动与手动共用同一路径）。
   *
   * 步骤：占用执行位 → 落一条 RUNNING 记录 → 执行 → 更新记录为终态 → 释放执行位。
   *
   * @param name 任务标识
   * @param trigger 触发方式
   * @param operator 手动触发人账号（自动触发传 null）
   */
  async runTask(name: string, trigger: TaskTrigger, operator: string | null): Promise<TaskRunResult> {
    const definition = this.definitions.get(name);
    if (!definition) {
      throw AppException.notFound('定时任务不存在');
    }
    if (!definition.enabled) {
      throw AppException.badRequest('该定时任务已停用，无法执行');
    }
    if (this.running.has(name)) {
      throw AppException.conflict('该任务正在执行中，请稍后再试');
    }

    // 多副本部署时，同一 cron 会在每个实例上触发：用 Redis 分布式锁保证只有一个实例真正执行，
    // 避免重复生题 / 重复发邮件 / 重复烧 AI 配额。Redis 未配置（单实例）时退化为本实例直接执行。
    const lockKey = `task:lock:${name}`;
    const instanceId = randomUUID();
    let lockAcquired = true;
    if (this.redis.isReady()) {
      lockAcquired = await this.redis.setNx(lockKey, instanceId, TASK_LOCK_TTL_MS);
      if (!lockAcquired) {
        const message = `任务「${definition.title}」正在其他实例上执行（锁 ${lockKey}），本实例跳过`;
        this.logger.warn(`[Task] ${message}`);
        const skippedAt = new Date();
        await this.prisma.taskLog
          .create({
            data: {
              taskName: definition.name,
              taskTitle: definition.title,
              triggerType: trigger,
              status: TaskRunStatus.SKIPPED,
              startedAt: skippedAt,
              finishedAt: skippedAt,
              duration: 0,
              operator,
            },
          })
          .catch(() => undefined);
        if (trigger === TaskTrigger.MANUAL) {
          throw AppException.conflict('该任务正在其他实例上执行');
        }
        return {
          name: definition.name,
          title: definition.title,
          status: TaskRunStatus.SKIPPED,
          durationMs: 0,
          errorMessage: message,
          startedAt: skippedAt,
          finishedAt: skippedAt,
        };
      }
    }

    this.running.add(name);
    const startedAt = new Date();
    const ctx: TaskContext = { name: definition.name, title: definition.title };

    // 先落 RUNNING 记录：任务执行期间即便进程被杀，也能在列表上看出「卡在哪」
    const logId = await this.prisma.taskLog.create({
      data: {
        taskName: definition.name,
        taskTitle: definition.title,
        triggerType: trigger,
        status: TaskRunStatus.RUNNING,
        startedAt,
        operator,
      },
      select: { id: true },
    });
    this.logRetention.written('taskLog');

    try {
      await definition.handler(ctx);
      const finishedAt = new Date();
      const durationMs = finishedAt.getTime() - startedAt.getTime();
      await this.finishLog(logId.id, TaskRunStatus.SUCCESS, finishedAt, durationMs, null);
      this.logger.log(`[Task] 任务「${definition.title}」执行成功，耗时 ${durationMs}ms`);
      return {
        name: definition.name,
        title: definition.title,
        status: TaskRunStatus.SUCCESS,
        durationMs,
        errorMessage: null,
        startedAt,
        finishedAt,
      };
    } catch (error) {
      const finishedAt = new Date();
      const durationMs = finishedAt.getTime() - startedAt.getTime();
      const message = error instanceof Error ? error.message : String(error);
      await this.finishLog(logId.id, TaskRunStatus.FAILED, finishedAt, durationMs, message.slice(0, 1000));
      this.logger.error(`[Task] 任务「${definition.title}」执行失败: ${message}`);
      // 手动触发时把失败抛给调用方（HTTP 400 + 错误信息）；自动触发时只记日志
      if (trigger === TaskTrigger.MANUAL) {
        throw AppException.badRequest(`任务执行失败：${message}`);
      }
      return {
        name: definition.name,
        title: definition.title,
        status: TaskRunStatus.FAILED,
        durationMs,
        errorMessage: message,
        startedAt,
        finishedAt,
      };
    } finally {
      this.running.delete(name);
      // 只释放自己持有的锁（值比对防误删别人的锁；TTL 兜底崩溃场景）
      if (lockAcquired && this.redis.isReady()) {
        const current = await this.redis.get(lockKey);
        if (current === instanceId) {
          await this.redis.del(lockKey);
        }
      }
    }
  }

  /**
   * 把执行记录更新为终态。
   *
   * 刻意吞掉这里的写库异常：更新失败只意味着「执行记录没写全」，
   * 若让它抛出会**掩盖任务本身的成败**（调用方拿到的是数据库错误而非任务结果），
   * 且自动触发路径下会被上层静默吞掉、表现为「任务永远停在执行中」。
   * 故写库失败只记日志，任务结果照常返回。
   */
  private async finishLog(
    id: bigint,
    status: TaskRunStatus,
    finishedAt: Date,
    durationMs: number,
    errorMessage: string | null,
  ): Promise<void> {
    try {
      await this.prisma.taskLog.update({
        where: { id },
        data: { status, finishedAt, duration: durationMs, errorMessage },
      });
    } catch (error) {
      this.logger.error(`[Task] 写入执行记录终态失败: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** 任务列表（含调度状态与上次执行摘要）。 */
  async listTasks(): Promise<TaskItem[]> {
    const items: TaskItem[] = [];
    for (const definition of this.definitions.values()) {
      const lastRun = await this.findLastRun(definition.name);
      let nextRunAt: Date | null = null;
      if (definition.enabled && this.schedulerRegistry.doesExist('cron', definition.name)) {
        // nextDate() 返回 luxon DateTime，转成原生 Date 供接口序列化
        nextRunAt = this.schedulerRegistry.getCronJob(definition.name).nextDate().toJSDate();
      }
      items.push({
        name: definition.name,
        title: definition.title,
        // 说明里的模型名不写死：返回时用当前生效通道渲染（切到 NIM 后立即反映出来）
        description: renderTaskDescription(definition.description, this.currentModelLabels()),
        cron: definition.cron,
        enabled: definition.enabled,
        nextRunAt,
        running: this.running.has(definition.name),
        lastRun,
      });
    }
    return items;
  }

  /**
   * 当前实际生效的模型名（渲染任务说明用）。
   * 文本/生图各取模型列表里第一个启用的对应用途模型，都没有则显示「未配置」。
   */
  private currentModelLabels(): TaskModelLabels {
    const settings = this.aiSettings.current;
    const text = resolveModel(settings.models, 'text');
    const image = resolveModel(settings.models, 'image');
    return { textModel: text?.modelId || '未配置', imageModel: image?.modelId || '未配置' };
  }

  /** 查某任务最近一次执行（不论成败）。 */
  private async findLastRun(taskName: string): Promise<TaskRunSummary | null> {
    const row = await this.prisma.taskLog.findFirst({
      where: { taskName },
      orderBy: { startedAt: 'desc' },
    });
    if (!row) {
      return null;
    }
    return {
      status: row.status as TaskRunStatus,
      trigger: row.triggerType as TaskTrigger,
      startedAt: row.startedAt,
      finishedAt: row.finishedAt,
      durationMs: row.duration,
      errorMessage: row.errorMessage,
      operator: row.operator,
    };
  }

  /** 某任务的执行记录（分页）。 */
  async listTaskLogs(
    taskName: string,
    query: Record<string, unknown>,
  ): Promise<{ list: TaskLogItem[]; total: number; page: number; pageSize: number }> {
    if (!this.definitions.has(taskName)) {
      throw AppException.notFound('定时任务不存在');
    }
    const { page, pageSize, offset, limit } = parsePagination(query);

    const where: Record<string, unknown> = { taskName };
    const status = readFilterNumber(query.status);
    if (status !== undefined) {
      where.status = status;
    }
    const trigger = readFilterNumber(query.trigger);
    if (trigger !== undefined) {
      where.triggerType = trigger;
    }

    const [rows, total] = await Promise.all([
      this.prisma.taskLog.findMany({
        where,
        orderBy: { startedAt: 'desc' },
        skip: offset,
        take: limit,
      }),
      this.prisma.taskLog.count({ where }),
    ]);

    const list: TaskLogItem[] = rows.map((row) => ({
      id: Number(row.id),
      taskName: row.taskName,
      taskTitle: row.taskTitle,
      status: row.status as TaskRunStatus,
      trigger: row.triggerType as TaskTrigger,
      startedAt: row.startedAt,
      finishedAt: row.finishedAt,
      durationMs: row.duration,
      errorMessage: row.errorMessage,
      operator: row.operator,
    }));

    return buildPageResult(list, total, page, pageSize);
  }

  /** 任务说明文案（供接口文档与调试使用）。 */
  describeTasks(): Array<{ name: string; title: string; cron: string; enabled: boolean }> {
    return [...this.definitions.values()].map((definition) => ({
      name: definition.name,
      title: definition.title,
      cron: definition.cron,
      enabled: definition.enabled,
    }));
  }
}
