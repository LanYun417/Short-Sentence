/**
 * parseRetryAfter 单测：Retry-After 秒数解析与非法值兜底。
 */
import { describe, expect, it } from 'vitest';
import { parseRetryAfter } from '../app/utils/retry-after';

describe('parseRetryAfter', () => {
  it('解析秒数', () => {
    expect(parseRetryAfter('12')).toBe(12);
  });

  it('空值 / 非法值返回 null', () => {
    expect(parseRetryAfter(null)).toBeNull();
    expect(parseRetryAfter('')).toBeNull();
    expect(parseRetryAfter('abc')).toBeNull();
    expect(parseRetryAfter('-1')).toBeNull();
  });
});
