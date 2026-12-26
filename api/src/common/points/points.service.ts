/**
 * 可消费积分服务（服务端权威 / 幂等 / 每日上限）。
 *
 * 与 GamifyService 的 XP 分工：
 * - XP：只增不减，驱动等级与成就；
 * - 积分：答题按规则获得，可消费，唯一用途是兑换历史漏签句签。
 *
 * 幂等与并发：
 * - 发放以 `answer:{recordId}` 为 event_key，同一笔作答重复提交不会重复得分；
 * - 余额落在 client_user.points_balance，发放/消费都在事务内原子增减；
 * - 消费侧用 `updateMany(where: { pointsBalance: { gte: price } })` 做 CAS，
 *   配合 event_key 唯一键，双保险杜绝并发超支或重复扣分。
 */
import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service.js';
import { POINTS_EVENT_LABELS, POINTS_RULES, pointsForAnswer, redeemPrice } from './points.rules.js';
import type { AnswerMode } from '../../modules/client/questions/dto.js';

/** 东八区偏移（与 XP / 额度 / 打卡同口径）。 */
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;

/** 东八区今天零点（UTC Date）。 */
export function shanghaiDayStart(): Date {
  const now = new Date(Date.now() + SHANGHAI_OFFSET_MS);
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - SHANGHAI_OFFSET_MS);
}

/** 积分概览（客户端展示余额 / 今日进度 / 下一张兑换价）。 */
export interface PointsSummary {
  balance: number;
  todayEarned: number;
  dailyEarnCap: number;
  totalEarned: number;
  totalSpent: number;
  redeemedCount: number;
  nextRedeemPrice: number;
}

@Injectable()
export class PointsService {
  private readonly logger = new Logger(PointsService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** 按作答结果发放积分（幂等 + 每日上限）；返回本次实际入账分数。 */
  async awardForAnswer(params: {
    userId: number;
    recordId: number;
    mode: AnswerMode;
    isCorrect: boolean;
    isReview: boolean;
  }): Promise<number> {
    const wanted = pointsForAnswer(params);
    if (wanted <= 0) {
      return 0;
    }
    const uid = BigInt(params.userId);
    const eventKey = `answer:${params.recordId}`;
    const eventType = params.isReview ? 'answer_correct_review' : 'answer_correct_first';
    const since = shanghaiDayStart();

    try {
      return await this.prisma.$transaction(async (tx) => {
        // 幂等：event_key 唯一，重复提交直接返回 0
        const exists = await tx.clientPointLog.findUnique({
          where: { eventKey },
          select: { id: true },
        });
        if (exists) {
          return 0;
        }
        const todayAgg = await tx.clientPointLog.aggregate({
          where: { userId: uid, amount: { gt: 0 }, createdAt: { gte: since } },
          _sum: { amount: true },
        });
        const todayEarned = todayAgg._sum.amount ?? 0;
        const room = POINTS_RULES.dailyEarnCap - todayEarned;
        const amount = Math.min(wanted, Math.max(0, room));
        if (amount <= 0) {
          return 0;
        }
        const created = await tx.clientPointLog.createMany({
          data: [
            {
              eventKey,
              userId: uid,
              eventType,
              amount,
              remark: POINTS_EVENT_LABELS[eventType] ?? '',
            },
          ],
          skipDuplicates: true,
        });
        if (created.count === 0) {
          return 0;
        }
        await tx.clientUser.update({
          where: { id: uid },
          data: { pointsBalance: { increment: amount } },
          select: { id: true },
        });
        return amount;
      });
    } catch (error) {
      // 积分是附加激励，异常不该让答题提交失败
      this.logger.warn(
        `[Points] 发放失败 userId=${params.userId} ${eventKey}：${error instanceof Error ? error.message : String(error)}`,
      );
      return 0;
    }
  }

  /** 积分概览（余额直接读用户表，统计走账本）。 */
  async summary(userId: number): Promise<PointsSummary> {
    const uid = BigInt(userId);
    const since = shanghaiDayStart();
    const [user, todayAgg, allAgg, redeemedCount] = await Promise.all([
      this.prisma.clientUser.findUnique({ where: { id: uid }, select: { pointsBalance: true } }),
      this.prisma.clientPointLog.aggregate({
        where: { userId: uid, amount: { gt: 0 }, createdAt: { gte: since } },
        _sum: { amount: true },
      }),
      this.prisma.clientPointLog.aggregate({
        where: { userId: uid },
        _sum: { amount: true },
      }),
      this.prisma.clientPointLog.count({
        where: { userId: uid, eventType: 'redeem', amount: { lt: 0 } },
      }),
    ]);
    const totalEarned = await this.prisma.clientPointLog.aggregate({
      where: { userId: uid, amount: { gt: 0 } },
      _sum: { amount: true },
    });
    const totalSpent = Math.max(0, (totalEarned._sum.amount ?? 0) - (allAgg._sum.amount ?? 0));
    return {
      balance: user?.pointsBalance ?? 0,
      todayEarned: todayAgg._sum.amount ?? 0,
      dailyEarnCap: POINTS_RULES.dailyEarnCap,
      totalEarned: totalEarned._sum.amount ?? 0,
      totalSpent,
      redeemedCount,
      nextRedeemPrice: redeemPrice(redeemedCount),
    };
  }

  /** 当前余额（轻量查询）。 */
  async balance(userId: number): Promise<number> {
    const user = await this.prisma.clientUser.findUnique({
      where: { id: BigInt(userId) },
      select: { pointsBalance: true },
    });
    return user?.pointsBalance ?? 0;
  }
}
