/**
 * 文件 URL 批量缓存：题目/收藏/复习列表不再按 imageFileId 逐条 findUnique。
 */
import { describe, expect, it, vi } from 'vitest';
import { FileService } from '../src/common/file/file.service.js';

function buildService() {
  const findMany = vi.fn(async () => [
    { id: 1n, fileUrl: '/static/webp/a.webp' },
    { id: 2n, fileUrl: '/static/webp/b.webp' },
  ]);
  const prisma = { file: { findMany } };
  return { service: new FileService(prisma as never), findMany };
}

describe('FileService.findUrlsByIds', () => {
  it('一次批量查询补齐多个 id，重复 id 只查一次', async () => {
    const { service, findMany } = buildService();
    const urls = await service.findUrlsByIds([1, 2, 1, 0]);

    expect(findMany).toHaveBeenCalledTimes(1);
    expect(urls).toEqual(
      new Map([
        [1, '/static/webp/a.webp'],
        [2, '/static/webp/b.webp'],
      ]),
    );
  });

  it('命中缓存后不再查库', async () => {
    const { service, findMany } = buildService();
    await service.findUrlsByIds([1, 2]);
    await service.findUrlsByIds([1, 2]);

    expect(findMany).toHaveBeenCalledTimes(1);
    await expect(service.findUrlById(1)).resolves.toBe('/static/webp/a.webp');
    expect(findMany).toHaveBeenCalledTimes(1);
  });

  it('不存在的文件不进入 Map', async () => {
    const { service } = buildService();
    const urls = await service.findUrlsByIds([3]);

    expect(urls.has(3)).toBe(false);
    await expect(service.findUrlById(3)).resolves.toBeNull();
  });
});
