/**
 * Retry-After 解析：目前只支持秒数形式（后端限流中间件就是这样下发的）。
 * HTTP-date 形式本项目用不到，不引额外解析复杂度。
 */
export function parseRetryAfter(value: string | null | undefined): number | null {
  if (!value) {
    return null;
  }
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds < 0) {
    return null;
  }
  return Math.max(0, Math.round(seconds));
}
