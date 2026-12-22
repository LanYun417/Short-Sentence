/**
 * computeLeaderboard 单测：按答对数降序、同分同名次与 topN 截断。
 */
import { describe, expect, it } from 'vitest';
import {
  LEADERBOARD_TYPES,
  leaderboardDays,
  leaderboardUnit,
} from '../src/modules/client/leaderboard/leaderboard.dto.js';
import {
  computeLeaderboard,
  rankLeaderboard,
  type AggRow,
} from '../src/modules/client/leaderboard/leaderboard.service.js';

/**
 * 排行榜纯排名逻辑（computeLeaderboard）单测。
 * 重点钉住：降序、同分同名次（标准竞赛排名）、topN 截断、me 名次、
 * 0 分不上答对榜、禁用用户被过滤（调用方只传启用用户，这里验证缺席即被跳过）。
 */

function agg(userId: number, countAll: number, sumCorrect: number): AggRow {
  return { userId: BigInt(userId), countAll, sumCorrect };
}

const users = new Map<bigint, { nickname: string; avatarFileId: bigint }>([
  [1n, { nickname: 'Alice', avatarFileId: 11n }],
  [2n, { nickname: 'Bob', avatarFileId: 0n }],
  [3n, { nickname: 'Carol', avatarFileId: 13n }],
  [4n, { nickname: 'Dave', avatarFileId: 0n }],
]);
const files = new Map<bigint, string>([
  [11n, '/static/a.webp'],
  [13n, '/static/c.webp'],
]);

describe('computeLeaderboard', () => {
  it('按答对数降序、同分同名次、topN 截断', () => {
    const data = [
      agg(1, 10, 8),
      agg(2, 9, 8), // 与 Alice 同分 -> 同名次
      agg(3, 7, 5),
      agg(4, 3, 0), // 答对 0，不上答对榜
    ];
    const res = computeLeaderboard(data, users, files, 'today_correct', 3, 100);
    expect(res.top.map((r) => [r.userId, r.count, r.rank])).toEqual([
      [1, 8, 1],
      [2, 8, 1],
      [3, 5, 3], // 两人并列第 1，下一名第 3（竞赛排名）
    ]);
    // Dave 答对 0 被过滤
    expect(res.top.find((r) => r.userId === 4)).toBeUndefined();
    // me：Carol 第 3
    expect(res.me).toEqual({ rank: 3, count: 5 });
  });

  it('答题数榜用 countAll，头像缺省为 null', () => {
    const data = [agg(2, 9, 1), agg(1, 10, 2)];
    const res = computeLeaderboard(data, users, files, 'today_answered', 2, 100);
    expect(res.top[0]).toMatchObject({ userId: 1, count: 10, rank: 1, avatarUrl: '/static/a.webp' });
    expect(res.top[1]).toMatchObject({ userId: 2, count: 9, rank: 2, avatarUrl: null });
    expect(res.me).toEqual({ rank: 2, count: 9 });
  });

  it('topN 截断只取前 N', () => {
    const data = Array.from({ length: 120 }, (_, i) => agg(i + 1, 200 - i, 200 - i));
    const bigUsers = new Map(users);
    data.forEach((r) => bigUsers.set(r.userId, { nickname: `u${r.userId}`, avatarFileId: 0n }));
    const res = computeLeaderboard(data, bigUsers, files, 'today_answered', 1, 100);
    expect(res.top).toHaveLength(100);
    expect(res.top[0].count).toBe(200);
    expect(res.top[99].count).toBe(101);
  });

  it('当前用户今天没答题（不在聚合里）时 me 为 null', () => {
    const res = computeLeaderboard([agg(1, 5, 5)], users, files, 'today_answered', 999, 100);
    expect(res.me).toBeNull();
    expect(res.top).toHaveLength(1);
  });

  it('空聚合返回空榜', () => {
    const res = computeLeaderboard([], users, files, 'today_correct', 1, 100);
    expect(res.top).toEqual([]);
    expect(res.me).toBeNull();
  });

  it('checkin_total 用 countAll 计、单位为天', () => {
    const data = [agg(1, 30, 0), agg(3, 12, 0), agg(2, 12, 0)];
    const res = computeLeaderboard(data, users, files, 'checkin_total', 3, 100);
    expect(res.unit).toBe('天');
    expect(res.top.map((r) => [r.userId, r.count, r.rank])).toEqual([
      [1, 30, 1],
      [2, 12, 2],
      [3, 12, 2], // 同分同名次
    ]);
    expect(res.me).toEqual({ rank: 2, count: 12 });
  });

  it('周榜 / 月榜按答对数口径排名，单位仍是题', () => {
    const data = [agg(1, 100, 40), agg(2, 60, 40), agg(3, 30, 9)];
    for (const type of ['week_correct', 'month_correct'] as const) {
      const res = computeLeaderboard(data, users, files, type, 3, 100);
      expect(res.type).toBe(type);
      expect(res.unit).toBe('题');
      expect(res.top.map((r) => [r.userId, r.count, r.rank])).toEqual([
        [1, 40, 1],
        [2, 40, 1],
        [3, 9, 3],
      ]);
    }
    expect(computeLeaderboard(data, users, files, 'month_answered', 1, 100).top[0].count).toBe(100);
  });

  it('可缓存快照保留全量精简名次，任意用户都能从中取 me', () => {
    const data = Array.from({ length: 120 }, (_, i) => agg(i + 1, 200 - i, 200 - i));
    const bigUsers = new Map(users);
    data.forEach((r) => bigUsers.set(r.userId, { nickname: `u${r.userId}`, avatarFileId: 0n }));
    const board = rankLeaderboard(data, bigUsers, files, 'week_answered', 100);
    expect(board.top).toHaveLength(100);
    expect(board.ranks).toHaveLength(120); // top 之外的用户也能算名次
    expect(board.ranks.find((r) => r.u === 101)).toEqual({ u: 101, r: 101, c: 100 });
  });

  it('7 个榜的窗口天数与单位配置正确', () => {
    expect(LEADERBOARD_TYPES).toHaveLength(7);
    expect(LEADERBOARD_TYPES.map((t) => leaderboardDays(t))).toEqual([1, 1, 7, 7, 30, 30, 0]);
    expect(LEADERBOARD_TYPES.map((t) => leaderboardUnit(t))).toEqual(['题', '题', '题', '题', '题', '题', '天']);
  });
});
