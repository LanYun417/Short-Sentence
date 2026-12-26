/**
 * 每日句签 DTO（客户端）。
 */
import { Type } from 'class-transformer';
import { IsInt, Min } from 'class-validator';

/** 用积分兑换一张漏签句签。 */
export class RedeemCardDto {
  /** 目标句签 id（须在用户的漏签范围内） */
  @Type(() => Number)
  @IsInt()
  @Min(1)
  cardId!: number;
}
