/**
 * 页面数据新鲜度标记（按用户隔离）。
 *
 * 小程序 Tab 页 onShow 会频繁触发；如果每次都重新拉接口：
 * - 从详情/刷题返回会闪一下 loading，还容易丢滚动位置；
 * - 同一用户快速切 Tab 会重复打接口。
 *
 * 这里用「用户 id + scope + 时间」判断是否还需要刷新；换账号后 uid 变化，
 * 旧时间戳自动失效，不会把上一个用户的数据当成新用户的缓存。
 */
import { getCachedUser } from './storage';

const stamps = new Map<string, { uid: number; at: number }>();

function currentUid(): number {
  return getCachedUser()?.id ?? 0;
}

/** 当前用户在该 scope 下是否仍在 TTL 内。 */
export function isFresh(scope: string, ttlMs: number): boolean {
  const stamp = stamps.get(scope);
  return Boolean(stamp && stamp.uid === currentUid() && Date.now() - stamp.at < ttlMs);
}

/** 标记一次成功加载。 */
export function markFresh(scope: string): void {
  stamps.set(scope, { uid: currentUid(), at: Date.now() });
}

/** 主动失效（答题/收藏等会改变统计或列表的动作之后调用）。 */
export function invalidateFresh(scope?: string): void {
  if (scope) {
    stamps.delete(scope);
    return;
  }
  stamps.clear();
}
