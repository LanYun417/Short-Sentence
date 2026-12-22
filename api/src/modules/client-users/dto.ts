/**
 * 客户端用户管理 DTO。
 */
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsString, Matches, Max, MaxLength, Min, MinLength, ValidateIf } from 'class-validator';
import {
  PASSWORD_COMPLEXITY_MESSAGE,
  PASSWORD_COMPLEXITY_REGEX,
  PASSWORD_LENGTH_MESSAGE,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
} from '../../common/auth/password-policy.js';

/**
 * 设置单用户专属每日 AI 额度。
 * `dailyQuota` 传 null = 清除专属额度（回到全局配置）；0 = 禁用该用户的 AI 调用；
 * 1 ~ 100000 = 专属额度。用 class-transformer 把空字符串转 null，方便前端清空输入。
 */
export class ClientUserAiQuotaDto {
  // null 表示清除专属额度：跳过数值校验；数字走 0 ~ 100000 校验
  @ValidateIf((_obj, value) => value !== null && value !== undefined)
  @Type(() => Number)
  @IsInt({ message: '额度必须为整数' })
  @Min(0)
  @Max(100_000)
  dailyQuota!: number | null;
}

/** 设置状态。 */
export class ClientUserStatusDto {
  /** 1 启用 / 0 禁用 */
  @Type(() => Number)
  @IsInt({ message: '状态必须为整数' })
  @IsIn([0, 1], { message: '状态只能是 0 或 1' })
  status!: number;
}

/**
 * 重置密码。
 *
 * ⚠️ 长度必须用 `@MinLength` / `@MaxLength`（字符串装饰器）。
 * 曾误写成 `@Min(6)` / `@Max(32)`（数值装饰器），class-validator 会拿字符串做
 * `>= 6` 比较，`'Abc123987' >= 6` 转 NaN 判假，于是「过短」和「过长」两条
 * 错误同时报出，任何密码都重置不了（2026-10-28 线上反馈）。
 * 这里复用口令策略常量，与「新增用户 / 自助改密」保持同一口径。
 */
export class ClientUserResetPasswordDto {
  /** 新密码（受 password-policy 约束） */
  @IsString({ message: PASSWORD_LENGTH_MESSAGE })
  @MinLength(PASSWORD_MIN_LENGTH, { message: PASSWORD_LENGTH_MESSAGE })
  @MaxLength(PASSWORD_MAX_LENGTH, { message: PASSWORD_LENGTH_MESSAGE })
  @Matches(PASSWORD_COMPLEXITY_REGEX, { message: PASSWORD_COMPLEXITY_MESSAGE })
  newPassword!: string;
}

/** 解锁（授予）指定句签入参（管理端一键解锁用）。 */
export class GrantSentenceCardDto {
  /** 句签 id（daily_sentence_card.id） */
  @Type(() => Number)
  @IsInt({ message: '句签 id 必须为整数' })
  @Min(1, { message: '句签 id 必须为正整数' })
  @Max(Number.MAX_SAFE_INTEGER, { message: '句签 id 超出范围' })
  cardId!: number;
}
