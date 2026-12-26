/**
 * 积分规则单测（服务端权威数值）。
 * 钉死「难度不要太简单」的兑现：答错 0 分、首次高于复习、默写高于拼词、
 * 每日上限 30、兑换价 60/80/100 递增。
 */
import { describe, expect, it } from 'vitest';
import { POINTS_RULES, pointsForAnswer, redeemPrice } from '../src/common/points/points.rules.js';

/**
 * 积分规则（服务端权威）。
 *
 * 「难度不要太简单」的具体落地，钉死边界：
 * ① 答错 0 分；② 首次 >> 复习；③ 默写 > 拼词/盲听选词；
 * ④ 每日上限 30；⑤ 兑换价 60 / 80 / 100 递增。
 */
describe('积分规则', () => {
  it('答错一律 0 分，与模式无关', () => {
    for (const mode of ['input', 'assemble', 'listen', 'listen_assemble'] as const) {
      expect(pointsForAnswer({ mode, isCorrect: false, isReview: false })).toBe(0);
    }
  });

  it('首次答对：默写与盲听 3 分，拼词与盲听选词 2 分', () => {
    expect(pointsForAnswer({ mode: 'input', isCorrect: true, isReview: false })).toBe(3);
    expect(pointsForAnswer({ mode: 'listen', isCorrect: true, isReview: false })).toBe(3);
    expect(pointsForAnswer({ mode: 'assemble', isCorrect: true, isReview: false })).toBe(2);
    expect(pointsForAnswer({ mode: 'listen_assemble', isCorrect: true, isReview: false })).toBe(2);
  });

  it('复习答对统一 1 分，远低于首次答对', () => {
    for (const mode of ['input', 'assemble', 'listen', 'listen_assemble'] as const) {
      expect(pointsForAnswer({ mode, isCorrect: true, isReview: true })).toBe(1);
    }
    expect(POINTS_RULES.review.input).toBeLessThan(POINTS_RULES.first.input);
  });

  it('每日上限 30 分：至少 10 题全对默写才能挣满，第一张漏签卡需 60 分（至少两天）', () => {
    expect(POINTS_RULES.dailyEarnCap).toBe(30);
    expect(POINTS_RULES.dailyEarnCap * 2).toBe(redeemPrice(0));
  });

  it('兑换价按已兑换张数递增 20 分', () => {
    expect([0, 1, 2, 3].map(redeemPrice)).toEqual([60, 80, 100, 120]);
  });
});
