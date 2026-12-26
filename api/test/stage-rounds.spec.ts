/**
 * 固定选项剧本（6~12 轮，每轮 5 选 1）的纯函数单测。
 *
 * 钉住：数据结构校验（轮数/选项数/去重/正确答案下标/角色 speaker）与
 * 选项展示顺序的确定性打乱（同会话同轮次稳定、不同会话不同）。
 */
import { describe, expect, it } from 'vitest';
import {
  STAGE_MAX_WRONG,
  STAGE_OPTION_COUNT,
  extractJson,
  parseStageRounds,
  shuffledOptionOrder,
  validateStageRounds,
} from '../src/common/stage/stage-rounds.js';
import { parseStageRoundsOutput } from '../src/common/ai/text-chat.provider.js';

function makeRound(overrides: Record<string, unknown> = {}, index = 0) {
  return {
    npc: [{ speaker: 'Maya', contentEn: `Line ${index + 1}`, contentZh: `第 ${index + 1} 句` }],
    options: Array.from({ length: STAGE_OPTION_COUNT }, (_, i) => ({
      en: `Option ${i + 1} for round ${index + 1}`,
      zh: `选项 ${i + 1}`,
    })),
    answer: index % STAGE_OPTION_COUNT,
    ...overrides,
  };
}

function makeRounds(count = 6) {
  return Array.from({ length: count }, (_, index) => makeRound({}, index));
}

describe('validateStageRounds', () => {
  const roles = new Set(['Maya']);

  it('合法的 6~12 轮剧本校验通过并原样返回', () => {
    const result = validateStageRounds({ rounds: makeRounds(8) }, roles);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.rounds).toHaveLength(8);
      expect(result.rounds[0]!.options).toHaveLength(5);
    }
    expect(validateStageRounds(makeRounds(12), roles).ok).toBe(true);
    expect(STAGE_MAX_WRONG).toBe(3);
  });

  it('轮数低于 6 或高于 12 拒绝', () => {
    expect(validateStageRounds(makeRounds(5), roles).ok).toBe(false);
    expect(validateStageRounds(makeRounds(13), roles).ok).toBe(false);
    expect(validateStageRounds([], roles).ok).toBe(false);
    expect(validateStageRounds({ nope: true }, roles).ok).toBe(false);
  });

  it('每轮必须恰好 5 个选项，且选项之间不能重复', () => {
    const short = [makeRound({ options: makeRound().options.slice(0, 4) }), ...makeRounds(5).slice(1)];
    expect(validateStageRounds(short, roles).ok).toBe(false);

    const duplicated = makeRounds(6);
    duplicated[0]!.options[1] = { ...duplicated[0]!.options[0]! };
    expect(validateStageRounds(duplicated, roles).ok).toBe(false);
  });

  it('选项缺英文/中文或纯中文英文都拒绝', () => {
    const noZh = makeRounds(6);
    noZh[0]!.options[0]!.zh = '';
    expect(validateStageRounds(noZh, roles).ok).toBe(false);

    const chineseOnly = makeRounds(6);
    chineseOnly[0]!.options[0]!.en = '只有中文';
    expect(validateStageRounds(chineseOnly, roles).ok).toBe(false);
  });

  it('正确答案下标必须 0~4，speaker 必须落在出场角色里', () => {
    const badAnswer = makeRounds(6);
    badAnswer[0]!.answer = 5;
    expect(validateStageRounds(badAnswer, roles).ok).toBe(false);

    const badSpeaker = makeRounds(6);
    badSpeaker[0]!.npc[0]!.speaker = 'Ghost';
    expect(validateStageRounds(badSpeaker, roles).ok).toBe(false);
  });

  it('parseStageRounds 坏数据回落空数组', () => {
    expect(parseStageRounds(null)).toEqual([]);
    expect(parseStageRounds('broken')).toEqual([]);
    expect(parseStageRounds(makeRounds(6))).toHaveLength(6);
  });
});

describe('shuffledOptionOrder', () => {
  it('同一会话同一轮次顺序稳定，且是 0~4 的排列', () => {
    const first = shuffledOptionOrder(101, 0);
    const again = shuffledOptionOrder(101, 0);
    expect(first).toEqual(again);
    expect([...first].sort()).toEqual([0, 1, 2, 3, 4]);
  });

  it('不同开局 / 不同轮次顺序会变化（避免正确答案总在固定位置）', () => {
    const orders = new Set<string>();
    for (let session = 1; session <= 8; session += 1) {
      orders.add(shuffledOptionOrder(session, 0).join(','));
    }
    expect(orders.size).toBeGreaterThan(1);
    const rounds = new Set<string>();
    for (let round = 0; round < 8; round += 1) {
      rounds.add(shuffledOptionOrder(7, round).join(','));
    }
    expect(rounds.size).toBeGreaterThan(1);
  });
});

describe('extractJson / parseStageRoundsOutput', () => {
  const validOutput = JSON.stringify({ rounds: makeRounds(6) });

  it('容忍 ```json 围栏与前后解释文字', () => {
    expect(extractJson('```json\n{"rounds":[]}\n```')).toEqual({ rounds: [] });
    expect(extractJson(`说明：${validOutput} 完毕`)).toMatchObject({ rounds: expect.any(Array) });
  });

  it('合法剧本输出解析为 6 轮；非法返回 null', () => {
    const parsed = parseStageRoundsOutput(validOutput, new Set(['Maya']));
    expect(parsed).toHaveLength(6);
    expect(parseStageRoundsOutput('not json', new Set(['Maya']))).toBeNull();
    expect(parseStageRoundsOutput(JSON.stringify({ rounds: makeRounds(3) }), new Set(['Maya']))).toBeNull();
  });
});
