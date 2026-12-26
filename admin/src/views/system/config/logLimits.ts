/** 与服务端内置日志上限参数对应（键名见 api/src/common/log/log-limits.ts）。 */

/** 文件容量参数类型：单文件上限 / 总容量上限。 */
export function fileLimitKind(key?: string): 'file' | 'total' | undefined {
  if (key === 'sys.log.file.maxSizeMiB') return 'file';
  if (key === 'sys.log.file.totalMaxSizeMiB') return 'total';
  return undefined;
}

/** 日志上限参数的输入单位（条 / MiB）；非日志上限参数返回空串。 */
export function logLimitUnit(key?: string): string {
  if (fileLimitKind(key)) return 'MiB';
  return /^sys\.log\.(http|operation|login|task)\.maxRows$/i.test(key ?? '') ? '条' : '';
}
