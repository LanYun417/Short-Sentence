/**
 * 可消费积分规则（服务端权威）。
 *
 * 设计目标：**「难度不要太简单」**——积分不是答题就撒的安慰奖，而是兑换漏签句签的硬通货：
 * 1. 只有答对才得分，答错 0 分（XP 仍有安慰奖，积分不搞「错了也奖励」）；
 * 2. 首次答对（新题）远高于复习答对，鼓励真正学新句而不是刷熟题；
 * 3. 默写高于拼词、盲听选词略低，与认知负荷一致；
 * 4. 每日获取有硬上限，杜绝集中刷分；
 * 5. 兑换价格随累计已兑换张数递增（60 / 80 / 100 …），越换越贵。
 *
 * 与 XP 体系完全独立：XP 走「只加不减」红线（等级/成就），积分允许消费扣减，
 * 但用途唯一（兑换漏签句签），不设 decays / 断签清零，避免制造流失焦虑。
 */
import type { AnswerMode } from '../../modules/client/questions/dto.js';

export const POINTS_RULES = {
  /** 每日最多可获得的积分（东八区自然日，按账本正向流水统计） */
  dailyEarnCap: 30,
  /** 兑换第 1 张漏签句签的价格 */
  redeemBasePrice: 60,
  /** 每多兑换 1 张，价格递增量（第 N 张 = 60 + 20 × (N - 1)） */
  redeemStep: 20,
  /** 首次答对（新题） */
  first: {
    input: 3,
    listen: 3,
    assemble: 2,
    listen_assemble: 2,
  },
  /** 复习答对（间隔重复到期题） */
  review: {
    input: 1,
    listen: 1,
    assemble: 1,
    listen_assemble: 1,
  },
  /** 答错一律 0 分（与 XP 不同，不设置安慰分） */
  wrong: 0,
} as const satisfies Record<string, number | Record<AnswerMode, number>>;

/** 计算某次作答应获得的积分。 */
export function pointsForAnswer(params: { mode: AnswerMode; isCorrect: boolean; isReview: boolean }): number {
  if (!params.isCorrect) {
    return POINTS_RULES.wrong;
  }
  return params.isReview ? POINTS_RULES.review[params.mode] : POINTS_RULES.first[params.mode];
}

/** 第 redeemedCount 张已兑换后的下一张价格（redeemedCount = 0 时为 60）。 */
export function redeemPrice(redeemedCount: number): number {
  const n = Math.max(0, Math.floor(redeemedCount));
  return POINTS_RULES.redeemBasePrice + POINTS_RULES.redeemStep * n;
}

/** 积分事件类型的中文说明，落账本 remark。 */
export const POINTS_EVENT_LABELS: Record<string, string> = {
  answer_correct_first: '首次答对',
  answer_correct_review: '复习答对',
  redeem: '兑换漏签句签',
  manual: '后台手动调整',
};
