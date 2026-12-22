/**
 * AiQuotaService 额度优先级单测：单用户专属额度与全局额度的覆盖关系。
 */
import { describe, expect, it, vi } from 'vitest';
import { AiQuotaService } from '../src/common/ai/ai-quota.service.js';

/**
 * 客户端 AI 额度：全局 + 单用户专属的优先级。
 *
 * 不连数据库，用最小 mock 钉死行为：
 * ① 专属额度（含 0 = 禁用）优先于全局；
 * ② null / 用户不存在 / 查库失败都回落全局（fail-open，不让额度服务拖垮 AI）；
 * ③ 后台改了全局快照后，下一次调用即读新值（无需重启）。
 */
function makeService(opts: { global: number; quota?: number | null; findThrows?: boolean; used?: number }): {
  service: AiQuotaService;
  setGlobal: (n: number) => void;
} {
  let global = opts.global;
  const redis = {
    get: vi.fn().mockResolvedValue(String(opts.used ?? 0)),
    incrWithTtl: vi.fn().mockResolvedValue(true),
    decr: vi.fn().mockResolvedValue(0),
  };
  const prisma = {
    clientUser: {
      findUnique: opts.findThrows
        ? vi.fn().mockRejectedValue(new Error('db down'))
        : vi.fn().mockResolvedValue({ dailyAiQuota: opts.quota ?? null }),
    },
  };
  const aiSettings = {
    get current() {
      return { dailyQuota: global };
    },
  };
  const service = new AiQuotaService(redis as never, prisma as never, aiSettings as never);
  return { service, setGlobal: (n: number) => (global = n) };
}

describe('AiQuotaService 额度优先级', () => {
  it('专属额度优先于全局', async () => {
    const { service } = makeService({ global: 10, quota: 3 });
    expect((await service.usage(1)).limit).toBe(3);
  });

  it('专属额度为 0 时禁用该用户（不是回落全局）', async () => {
    const { service } = makeService({ global: 10, quota: 0 });
    expect((await service.usage(1)).limit).toBe(0);
    await expect(service.consume(1, 'expand')).rejects.toThrow('每天 0 次');
  });

  it('专属为 null 时跟随全局', async () => {
    const { service } = makeService({ global: 10, quota: null });
    expect((await service.usage(1)).limit).toBe(10);
  });

  it('查库失败时回落全局（fail-open）', async () => {
    const { service } = makeService({ global: 7, findThrows: true });
    expect((await service.usage(1)).limit).toBe(7);
  });

  it('全局快照改了以后立即生效', async () => {
    const { service, setGlobal } = makeService({ global: 10, quota: null });
    expect((await service.usage(1)).limit).toBe(10);
    setGlobal(25);
    expect((await service.usage(1)).limit).toBe(25);
  });

  it('已用次数按东八区自然日键读取，remaining 不为负', async () => {
    const { service } = makeService({ global: 10, used: 99 });
    const result = await service.usage(1);
    expect(result.used).toBe(99);
    expect(result.remaining).toBe(0);
    expect(result.resetAt).toMatch(/^\d{4}-\d\d-\d\dT/);
  });
});
