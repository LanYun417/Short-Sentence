/**
 * 每日自动生成题数单测：后台「参数管理」可改，DB 优先于环境变量。
 */
import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { config } from '../src/common/config/config.js';
import { SENTENCE_CONFIG_KEYS } from '../src/modules/sentence/sentence.dto.js';
import { SentenceGenService } from '../src/modules/sentence/sentence-gen.service.js';

/** 装配一个只带 ConfigService 的最小 service，直接测 dailyTarget 取值。 */
function buildService(value: string | null): SentenceGenService {
  const configService = {
    getConfigData: vi
      .fn()
      .mockResolvedValue(value === null ? null : { configKey: SENTENCE_CONFIG_KEYS.dailyTarget, configValue: value }),
  };
  return new SentenceGenService(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    configService as never,
  );
}

/** 读取私有方法 dailyTarget（仅单测访问）。 */
const readDailyTarget = (service: SentenceGenService): Promise<number> =>
  (service as unknown as { dailyTarget: () => Promise<number> }).dailyTarget();

describe('SentenceGenService.dailyTarget（每日自动生成题数）', () => {
  it('参数存在且为合法正整数时，以数据库值为准（覆盖环境变量）', async () => {
    expect(await readDailyTarget(buildService('50'))).toBe(50);
    expect(await readDailyTarget(buildService('1'))).toBe(1);
  });

  it('参数缺失 / 留空 / 非法（0、负数、小数、超上限、非数字）时回落环境变量默认值', async () => {
    for (const value of [null, '', '   ', '0', '-5', '3.5', '10001', 'abc']) {
      expect(await readDailyTarget(buildService(value))).toBe(config.sentence.dailyTarget);
    }
  });
});
