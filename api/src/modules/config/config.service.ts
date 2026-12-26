/**
 * 系统参数服务。
 * 模块职责：参数分页查询、CRUD、按键取值（唯一操作 SysConfig 的层）。
 *
 * 关键约定：
 * - `configKey` 即业务引用键，创建后不可修改（编辑 DTO 不含该字段）；
 * - `systemFlag=1` 的内置参数禁止删除（防止误删导致依赖方退化为默认行为），但值可改；
 * - 参数不参与鉴权缓存，变更无需清理鉴权缓存（与角色/菜单不同）。
 */
import { Injectable } from '@nestjs/common';
import { AppException } from '../../common/exception/app.exception.js';
import { buildPageResult, parsePagination, readString } from '../../common/utils/utils.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import type { PageResult } from '../../common/types.js';
import { recordAfter, recordBefore } from '../../common/log/operation-snapshot.js';
import { AI_CONFIG_KEYS } from '../../common/ai/ai.constants.js';
import { MAIL_CONFIG_KEYS } from '../../common/mail/mail.constants.js';
import {
  FILE_LIMIT_KEY,
  TOTAL_LIMIT_KEY,
  isFileLimitKey,
  logTableForKey,
  parseFileLimits,
  parseLogLimit,
} from '../../common/log/log-limits.js';
import { LogRetentionService } from '../../common/log/log-retention.service.js';
import { FileLoggerService } from '../../common/log/file-logger.service.js';
import type { CreateConfigDto, UpdateConfigDto } from './dto/config.dto.js';

/**
 * 由专属页面管理的参数键，不在通用「参数管理」列表出现。
 * `ai.models` 是 AI 模型列表的 JSON 整体（后台「AI 设置」页维护），
 * 在通用列表里既看不懂也没法安全编辑，故隐藏；其余系统参数不受影响。
 */
const DEDICATED_PAGE_KEYS: readonly string[] = [AI_CONFIG_KEYS.models];

/**
 * 敏感参数键：值里含密钥（SES SecretKey/SecretId、AI 模型 apiKey）。
 * 这些键由「邮件设置」「AI 设置」专属页面维护（读取走掩码、写入只写不读），
 * 通用参数接口必须**隐藏 + 屏蔽**：列表/详情/按键取值都不返回明文，也不允许经通用接口改写，
 * 否则任何有参数查看权限的账号都能绕过专属页拿到明文密钥，编辑留痕还会把密钥写进操作日志。
 */
const SENSITIVE_CONFIG_KEYS: readonly string[] = [
  AI_CONFIG_KEYS.models,
  MAIL_CONFIG_KEYS.secretId,
  MAIL_CONFIG_KEYS.secretKey,
];

/** 敏感参数对外展示的掩码值。 */
const MASKED_VALUE = '******';

/** 通用参数接口里不可见的键（专属页面键 + 敏感键）。 */
const HIDDEN_CONFIG_KEYS: readonly string[] = [...new Set([...DEDICATED_PAGE_KEYS, ...SENSITIVE_CONFIG_KEYS])];

/** 是否为敏感参数键。 */
function isSensitiveKey(configKey: string): boolean {
  return SENSITIVE_CONFIG_KEYS.includes(configKey);
}

/** 参数（对外 DTO）。 */
export interface SysConfigBrief {
  id: number;
  configName: string;
  configKey: string;
  configValue: string;
  systemFlag: number;
  remark: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** 业务侧按值取数（精简）。 */
export interface ConfigData {
  configKey: string;
  configValue: string;
}

@Injectable()
export class ConfigService {
  /** 参数变更监听器（业务侧据此热更新，如定时任务按新时间重排）。 */
  private readonly changeListeners = new Set<(configKey: string) => void>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly logRetention: LogRetentionService,
    private readonly fileLogger: FileLoggerService,
  ) {}

  /** Prisma 参数记录 → SysConfigBrief DTO。 */
  private toSysConfigBrief(row: {
    id: bigint;
    configName: string;
    configKey: string;
    configValue: string;
    systemFlag: number;
    remark: string | null;
    createdAt: Date;
    updatedAt: Date;
  }): SysConfigBrief {
    return {
      id: Number(row.id),
      configName: row.configName,
      configKey: row.configKey,
      // 敏感键即使被按 id 查到也不回明文（列表已隐藏，这里是第二道保险）
      configValue: isSensitiveKey(row.configKey) ? MASKED_VALUE : row.configValue,
      systemFlag: Number(row.systemFlag),
      remark: row.remark,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  /**
   * 分页查询参数。
   * @param query 查询参数（page/pageSize/configName/configKey）
   */
  async listConfigs(query: Record<string, unknown>): Promise<PageResult<SysConfigBrief>> {
    const { page, pageSize, offset, limit } = parsePagination(query);
    const configName = readString(query.configName);
    const configKey = readString(query.configKey);

    const rows = await this.prisma.sysConfig.findMany({
      where: {
        ...(configName ? { configName: { contains: configName } } : {}),
        // 专属页面键（ai.models）与敏感键（SES 密钥等）不出现在通用列表
        configKey: { ...(configKey ? { contains: configKey } : {}), notIn: [...HIDDEN_CONFIG_KEYS] },
      },
      orderBy: { id: 'asc' },
      skip: offset,
      take: limit,
    });
    const count = await this.prisma.sysConfig.count({
      where: {
        ...(configName ? { configName: { contains: configName } } : {}),
        configKey: { ...(configKey ? { contains: configKey } : {}), notIn: [...HIDDEN_CONFIG_KEYS] },
      },
    });

    return buildPageResult(
      rows.map((row) => this.toSysConfigBrief(row)),
      count,
      page,
      pageSize,
    );
  }

  /** 参数详情。 */
  async getConfigDetail(id: number): Promise<SysConfigBrief> {
    const row = await this.prisma.sysConfig.findUnique({ where: { id: BigInt(id) } });
    if (!row) {
      throw AppException.notFound('参数不存在');
    }
    return this.toSysConfigBrief(row);
  }

  /**
   * 按键取参数值（业务取数，仅需登录）。
   * @param configKey 参数键名
   * @returns 键值对；键不存在时返回 null
   */
  async getConfigData(configKey: string): Promise<ConfigData | null> {
    const row = await this.prisma.sysConfig.findUnique({ where: { configKey } });
    if (!row) {
      return null;
    }
    // 敏感键不回明文（专属设置页各自有掩码接口）
    return { configKey: row.configKey, configValue: isSensitiveKey(row.configKey) ? MASKED_VALUE : row.configValue };
  }

  /**
   * 订阅参数变更（返回取消订阅函数）。
   * 监听方异常不影响参数保存：值已落库，热更新失败最多是旧值继续生效。
   */
  onConfigChanged(listener: (configKey: string) => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  /** 通知参数变更（逐个 try，避免一个监听方抛错影响其它监听方）。 */
  private emitConfigChanged(configKey: string): void {
    for (const listener of this.changeListeners) {
      try {
        listener(configKey);
      } catch {
        // 忽略：热更新失败不影响参数保存
      }
    }
  }

  /** 新增参数。 */
  async createConfig(input: CreateConfigDto): Promise<SysConfigBrief> {
    if (HIDDEN_CONFIG_KEYS.includes(input.configKey)) {
      throw AppException.badRequest('该参数由专属设置页维护，不能通过参数管理新增');
    }
    if (logTableForKey(input.configKey) || isFileLimitKey(input.configKey)) {
      throw AppException.conflict('日志保留上限是内置参数，请编辑已有参数');
    }
    const exists = await this.prisma.sysConfig.findUnique({ where: { configKey: input.configKey } });
    if (exists) {
      throw AppException.conflict('参数键名已存在');
    }
    const row = await this.prisma.sysConfig.create({
      data: {
        configName: input.configName,
        configKey: input.configKey,
        configValue: input.configValue ?? '',
        systemFlag: 0,
        remark: input.remark || null,
      },
    });
    const brief = this.toSysConfigBrief(row);
    this.emitConfigChanged(brief.configKey);
    return brief;
  }

  /** 编辑参数（键名不可改，内置参数仅可改值与名称/备注）。 */
  async updateConfig(id: number, input: UpdateConfigDto): Promise<SysConfigBrief> {
    const existing = await this.prisma.sysConfig.findUnique({ where: { id: BigInt(id) } });
    if (!existing) {
      throw AppException.notFound('参数不存在');
    }
    // 敏感参数（含密钥）只能走专属设置页的「留空不改」写入逻辑，
    // 通用接口既不回明文也不允许改写，避免误用掩码值覆盖真密钥 / 密钥进操作日志
    if (isSensitiveKey(existing.configKey)) {
      throw AppException.badRequest('该参数由专属设置页维护，请前往「邮件设置」或「AI 设置」修改');
    }
    const logTable = logTableForKey(existing.configKey);
    const fileLimit = isFileLimitKey(existing.configKey);
    let configValue = input.configValue ?? '';
    if (logTable || fileLimit) {
      const limit = parseLogLimit(configValue);
      if (limit === null) {
        throw AppException.badRequest(
          (fileLimit ? '日志文件容量' : '日志保留条数') + '必须是 1 到 2147483647 之间的整数',
        );
      }
      configValue = String(limit);
    }
    // 变更留痕：系统参数直接影响运行行为，改动前值必须留档
    recordBefore({
      configKey: existing.configKey,
      configName: existing.configName,
      configValue: existing.configValue,
      remark: existing.remark,
    });
    const change = {
      where: { id: BigInt(id) },
      data: {
        configName: input.configName,
        configValue,
        remark: input.remark || null,
      },
    };
    const row = fileLimit
      ? await this.prisma.$transaction(async (tx) => {
          // 同时锁定两个文件容量参数，避免并发修改各自校验通过后，单文件上限却超过总容量。
          const limits = await tx.$queryRaw<{ configKey: string; configValue: string }[]>`
            SELECT config_key AS configKey, config_value AS configValue FROM sys_config
            WHERE system_flag = 1 AND config_key IN (${FILE_LIMIT_KEY}, ${TOTAL_LIMIT_KEY})
            ORDER BY id FOR UPDATE`;
          const target = limits.find((item) => item.configKey === existing.configKey);
          if (!target || target.configValue !== (input.previousValue ?? existing.configValue)) {
            throw AppException.conflict('日志文件容量已变更，请重新打开参数确认');
          }
          target.configValue = configValue;
          parseFileLimits(limits);
          return tx.sysConfig.update(change);
        })
      : await this.prisma.sysConfig.update(change);
    recordAfter({
      configKey: row.configKey,
      configName: row.configName,
      configValue: row.configValue,
      remark: row.remark,
    });
    // 通知业务侧热更新（如提醒时间改动后重排定时任务）
    this.emitConfigChanged(row.configKey);
    // 即使没有新日志，修改上限后也要安排一次检查 / 文件容量同步
    if (logTable && existing.configValue !== row.configValue) {
      this.logRetention.written(logTable);
    }
    if (fileLimit && existing.configValue !== row.configValue) {
      await this.fileLogger.refreshLimits();
    }
    return this.toSysConfigBrief(row);
  }

  /** 删除参数（内置参数不可删除）。 */
  async deleteConfig(id: number): Promise<void> {
    const existing = await this.prisma.sysConfig.findUnique({ where: { id: BigInt(id) } });
    if (!existing) {
      throw AppException.notFound('参数不存在');
    }
    if (Number(existing.systemFlag) === 1) {
      throw AppException.conflict('内置参数不可删除');
    }
    await this.prisma.sysConfig.delete({ where: { id: BigInt(id) } });
  }
}
