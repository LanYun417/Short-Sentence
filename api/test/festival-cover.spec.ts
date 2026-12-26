/**
 * 节日题库封面单测：为每个节日取该节日自己的就绪题配图。
 */
import { describe, expect, it } from 'vitest';
import { QuestionsService } from '../src/modules/client/questions/questions.service.js';

/**
 * 节日题库封面选取。
 *
 * 用户端题库页的节日卡片要显示「好看的封面」，实现上复用该节日题库里
 * 已生成的一张插画（`coverUrl`）。这里要守住三条：
 * 1. **封面必须来自该节日自己的题**——串到别的节日的图就穿帮了；
 * 2. **必须是就绪且未退场、且磁盘文件真实存在的题**——已下架 / 已退场 /
 *    文件丢失的题图不该再当封面；
 * 3. **选取是确定的**——同一节日每次都取同一张（取 imageFileId 最小的就绪题），
 *    否则用户刷新一次换一张封面，页面看起来在乱跳。
 * 另外：没有可用配图时 `coverUrl` 为 null（前端回退到渐变底色，不能是空串）。
 *
 * `listFestivals()` 用一条 `$queryRaw`（JOIN sys_file）拿全部节日候选题，
 * 再用 `existsSync(resolve(config.rootDir, filePath))` 内存过滤掉磁盘缺图题。
 * 测试里用真实存在的 `uploads/.gitkeep` 代表「文件在磁盘上」，用不存在的
 * 路径代表「sys_file 记录还在、webp 已被清掉」，从而无需 mock node:fs。
 */

/** 磁盘上真实存在的相对路径（代表配图文件未丢失）。 */
const ON_DISK = 'uploads/.gitkeep';
/** 磁盘上不存在的相对路径（代表 sys_file 记录残留、webp 已丢失）。 */
const MISSING = 'uploads/webp/definitely-missing.webp';

interface RawFestivalRow {
  festivalName: string | null;
  festivalDate: string | null;
  imageFileId: bigint;
  filePath: string | null;
}

interface CoverRow {
  imageFileId: bigint;
  filePath?: string;
  date?: string;
}

/**
 * 假 prisma：
 * - `$queryRaw` 返回给定的候选题行（模拟 JOIN sys_file）；
 * - `sentenceCategory.findMany` 返回各节日的专属封面文件 id（0 = 无专属封面）。
 */
function fakePrisma(rows: RawFestivalRow[], categoryCovers: Record<string, number> = {}) {
  const q = vi.fn(async () => rows);
  return {
    $queryRaw: q,
    rawCalls: q,
    client: {
      $queryRaw: q,
      sentenceCategory: {
        findMany: async (args: { where: { name: { in: string[] } } }) =>
          args.where.name.in
            .filter((name) => categoryCovers[name] !== undefined)
            .map((name) => ({ name, coverFileId: BigInt(categoryCovers[name]) })),
      },
    },
  };
}

/** 由「节日 → 候选题」构造 `$queryRaw` 行，缺省视为磁盘文件存在。 */
function rowsOf(covers: Record<string, CoverRow[]>, dates: Record<string, string> = {}): RawFestivalRow[] {
  return Object.entries(covers).flatMap(([name, list]) =>
    list.map((row) => ({
      festivalName: name,
      festivalDate: row.date ?? dates[name] ?? null,
      imageFileId: row.imageFileId,
      filePath: row.filePath ?? ON_DISK,
    })),
  );
}

/** 假 fileService：existsOnDisk 判定专属封面、findById 返回 fileUrl。 */
function fakeFileService(files: Record<number, string>, onDisk: number[] = []) {
  return {
    existsOnDisk: async (id: number) => onDisk.includes(id),
    findById: async (id: number) => {
      const url = files[id];
      return url === undefined ? null : { id, fileUrl: url };
    },
  };
}

/** 装配被测服务（checkin / gamify 与封面逻辑无关，传空对象即可）。 */
function buildService(prisma: unknown, fileService: unknown): QuestionsService {
  return new QuestionsService(prisma as never, fileService as never, {} as never, {} as never, {} as never);
}

import { vi } from 'vitest';

type Bank = { name: string; count: number; date: string | null; coverUrl: string | null };

/** 按名称取节日条目：列表现在恒含全部节日，不能按下标取（下标随本年日期排序变化）。 */
function bankOf(banks: Bank[], name: string): Bank {
  const hit = banks.find((item) => item.name === name);
  if (!hit) {
    throw new Error(`节日列表中缺少：${name}`);
  }
  return hit;
}

describe('QuestionsService.listFestivals（节日题库清单与封面）', () => {
  it('返回全部节日：库里没有题/全部缺图的节日也保留入口且 count=0', async () => {
    const prisma = fakePrisma(rowsOf({ 元旦: [{ imageFileId: 101n }] }));
    const service = buildService(prisma.client, fakeFileService({ 101: '/uploads/webp/a.webp' }));

    const banks = await service.listFestivals();
    expect(banks.length).toBeGreaterThanOrEqual(21);
    expect(bankOf(banks, '元旦')).toMatchObject({ count: 1 });
    expect(bankOf(banks, '中秋节')).toMatchObject({ count: 0, coverUrl: null });
  });

  it('为每个节日取该节日自己的一张就绪题配图当封面', async () => {
    const prisma = fakePrisma(rowsOf({ 元旦: [{ imageFileId: 101n }], 春节: [{ imageFileId: 202n }] }));
    const service = buildService(
      prisma.client,
      fakeFileService({ 101: '/uploads/webp/a.webp', 202: '/uploads/webp/b.webp' }),
    );

    const banks = await service.listFestivals();
    expect(bankOf(banks, '元旦').coverUrl).toBe('/uploads/webp/a.webp');
    expect(bankOf(banks, '春节').coverUrl).toBe('/uploads/webp/b.webp');
  });

  it('封面选取是确定的：同一个节日每次都取 imageFileId 最小的可用就绪题', async () => {
    const prisma = fakePrisma(
      rowsOf({
        情人节: [{ imageFileId: 300n, filePath: MISSING }, { imageFileId: 120n }, { imageFileId: 200n }],
      }),
    );
    const service = buildService(prisma.client, fakeFileService({ 120: '/uploads/webp/min.webp' }));

    const banks = await service.listFestivals();
    expect(bankOf(banks, '情人节').coverUrl).toBe('/uploads/webp/min.webp');
  });

  it('磁盘缺图题不计入节日题数，也不参与封面选取', async () => {
    const prisma = fakePrisma(
      rowsOf({
        元旦: [{ imageFileId: 101n, filePath: MISSING }, { imageFileId: 102n }, { imageFileId: 103n }],
      }),
    );
    const service = buildService(prisma.client, fakeFileService({ 102: '/uploads/webp/ok.webp' }));

    const banks = await service.listFestivals();
    expect(bankOf(banks, '元旦')).toMatchObject({ name: '元旦', count: 2 });
    expect(bankOf(banks, '元旦').coverUrl).toBe('/uploads/webp/ok.webp');
  });

  it('整节全部缺图时仍保留节日入口，但题数为 0 且无封面（不展示破图）', async () => {
    const prisma = fakePrisma(rowsOf({ 元旦: [{ imageFileId: 101n, filePath: MISSING }] }));
    const service = buildService(prisma.client, fakeFileService({ 101: '/uploads/webp/a.webp' }));

    const banks = await service.listFestivals();
    expect(bankOf(banks, '元旦')).toMatchObject({ count: 0, coverUrl: null });
    expect(banks.length).toBeGreaterThanOrEqual(21);
  });

  it('文件记录缺失时 coverUrl 为 null（不是空串，前端要据此回退到底色）', async () => {
    const prisma = fakePrisma(rowsOf({ 元旦: [{ imageFileId: 101n }] }));
    const service = buildService(prisma.client, fakeFileService({}));

    const banks = await service.listFestivals();
    expect(bankOf(banks, '元旦').coverUrl).toBeNull();
  });

  it('有专属封面时优先用它，而不是从题库里挑一张', async () => {
    const prisma = fakePrisma(rowsOf({ 元旦: [{ imageFileId: 101n }] }), { 元旦: 900 });
    const service = buildService(
      prisma.client,
      fakeFileService({ 101: '/static/webp/from-sentence.webp', 900: '/static/webp/dedicated-cover.webp' }, [900]),
    );

    const banks = await service.listFestivals();
    expect(bankOf(banks, '元旦').coverUrl).toBe('/static/webp/dedicated-cover.webp');
  });

  it('专属封面文件缺失时回退到题库配图（不返回空封面）', async () => {
    const prisma = fakePrisma(rowsOf({ 元旦: [{ imageFileId: 101n }] }), { 元旦: 900 });
    // 文件表里没有 900 的磁盘文件 → 回退
    const service = buildService(prisma.client, fakeFileService({ 101: '/static/webp/from-sentence.webp' }));

    const banks = await service.listFestivals();
    expect(bankOf(banks, '元旦').coverUrl).toBe('/static/webp/from-sentence.webp');
  });

  it('按本年公历日期升序（元旦最前、跨年夜最后），未补录农历日期的节日排最后', async () => {
    const prisma = fakePrisma(rowsOf({ 元旦: [{ imageFileId: 10n }], 跨年夜: [{ imageFileId: 20n }] }));
    const service = buildService(prisma.client, fakeFileService({ 10: '/u/a.webp', 20: '/u/b.webp' }));

    const banks = await service.listFestivals();
    const dated = banks.filter((item) => item.date !== null);
    expect(dated.length).toBeGreaterThanOrEqual(2);
    // 有日期的部分严格升序
    const dates = dated.map((item) => item.date as string);
    expect([...dates].sort()).toEqual(dates);
    expect(dated[0].name).toBe('元旦');
    expect(dated[dated.length - 1].name).toBe('跨年夜');
    // 无日期的（当年农历未补录）只能排在最后
    const firstUndated = banks.findIndex((item) => item.date === null);
    if (firstUndated >= 0) {
      expect(banks.slice(firstUndated).every((item) => item.date === null)).toBe(true);
    }
  });
});
