/**
 * 日志文件分片存储：按 UTF-8 字节滚动切分、按总容量淘汰最旧文件。
 *
 * 只管理本服务命名的源文件（app/error/access/db-日期[.分片].log）与
 * archive/日期/日期.tar.gz；每批 appendFile 完成即关文件，跨天及归档不会遗留打开句柄。
 * 所有变更由 FileLoggerService 串行提交，压缩子进程运行期间仅固定归档源文件。
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { config } from '../config/config.js';

export type LogKind = 'app' | 'error' | 'access' | 'db';
type Limits = Pick<typeof config.log, 'dir' | 'archiveDir' | 'fileMaxBytes' | 'totalMaxBytes'>;
type LogFile = { file: string; day: string; bytes: number; modified: number; part: number; kind?: LogKind };
export type LogLine = { kind: LogKind; day: string; text: string; bytes: number };

const SOURCE = /^(app|error|access|db)-(\d{4}-\d{2}-\d{2})(?:\.(\d+))?\.log$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * 只管理本服务命名的源文件和 archive/日期/日期.tar.gz。按实际 UTF-8 字节轮转，
 * 每批 appendFile 完成即关文件，跨天及归档时不会遗留已删除文件的打开句柄。
 * 所有变更由 FileLoggerService 串行提交，压缩子进程运行期间仅固定归档源文件。
 */
export class LogFileStore {
  private readonly files = new Map<string, LogFile>();
  /** 每种类型缓存当前分片，避免写入时遍历全部历史归档。 */
  private readonly latest = new Map<LogKind, LogFile>();
  private readonly pinned = new Set<string>();
  private total = 0;
  private initialized = false;

  constructor(private limits: Limits) {}

  get fileMaxBytes(): number {
    return this.limits.fileMaxBytes;
  }

  /** 与 append、归档在同一队列执行。首次扫描前先装入平台配置，避免用环境初始值误删文件。 */
  async applyLimits(limits: Pick<Limits, 'fileMaxBytes' | 'totalMaxBytes'>): Promise<void> {
    this.limits = { ...this.limits, ...limits };
    if (!this.initialized) return this.init();
    await this.prune();
  }

  private async register(file: string, day: string, part: number, kind?: LogKind): Promise<void> {
    const stat = await fs.lstat(file);
    if (!stat.isFile()) return;
    this.total += stat.size - (this.files.get(file)?.bytes ?? 0);
    this.files.set(file, { file, day, part, kind, bytes: stat.size, modified: stat.mtimeMs });
  }

  /** 启动时恢复已有分片和归档的大小。跳过无关文件、目录和符号链接。 */
  async init(): Promise<void> {
    if (this.initialized) return;
    const { dir, archiveDir } = this.limits;
    await fs.mkdir(dir, { recursive: true });
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const match = SOURCE.exec(entry.name);
      if (entry.isFile() && match) {
        await this.register(path.join(dir, entry.name), match[2], Number(match[3] ?? 0), match[1] as LogKind);
      }
    }
    const archives = await fs.readdir(archiveDir, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return [];
      throw err;
    });
    for (const entry of archives) {
      if (!entry.isDirectory() || !DATE.test(entry.name)) continue;
      const file = path.join(archiveDir, entry.name, `${entry.name}.tar.gz`);
      await this.register(file, entry.name, 0).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT') throw err;
      });
    }
    this.initialized = true;
    await this.prune();
  }

  parts(day: string, kind?: LogKind): LogFile[] {
    return [...this.files.values()]
      .filter((item) => item.day === day && item.kind && (!kind || item.kind === kind))
      .sort((a, b) => a.part - b.part);
  }

  async append(lines: LogLine[]): Promise<void> {
    await this.init();
    const groups = new Map<string, LogLine[]>();
    for (const line of lines) {
      const key = `${line.kind}-${line.day}`;
      const group = groups.get(key);
      if (group) group.push(line);
      else groups.set(key, [line]);
    }
    for (const [base, group] of groups) {
      const { kind, day } = group[0];
      let current = this.latest.get(kind);
      if (current?.day !== day) current = this.parts(day, kind).at(-1);
      let index = 0;
      while (index < group.length) {
        if (!current || current.bytes + group[index].bytes > this.limits.fileMaxBytes) {
          const part = current ? current.part + 1 : 0;
          const name = `${base}${part ? `.${part}` : ''}.log`;
          current = { file: path.join(this.limits.dir, name), kind, day, part, bytes: 0, modified: 0 };
        }
        const chunks: string[] = [];
        let bytes = 0;
        while (index < group.length && current.bytes + bytes + group[index].bytes <= this.limits.fileMaxBytes) {
          bytes += group[index].bytes;
          chunks.push(group[index++].text);
        }
        if (!bytes) throw new Error('单条日志超过文件大小上限');
        await fs.appendFile(current.file, chunks.join(''), { flag: this.files.has(current.file) ? 'a' : 'ax' });
        current.bytes += bytes;
        current.modified = Date.now();
        this.files.set(current.file, current);
        this.latest.set(kind, current);
        this.total += bytes;
        await this.prune();
      }
    }
  }

  private async remove(item: LogFile): Promise<void> {
    await fs.unlink(item.file).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err;
    });
    this.files.delete(item.file);
    if (item.kind && this.latest.get(item.kind) === item) this.latest.delete(item.kind);
    this.total -= item.bytes;
    if (!item.kind) {
      // 仅尝试删除刚清空的日期目录，绝不递归删除自定义目录中的其他内容。
      await fs.rmdir(path.dirname(item.file)).catch(() => undefined);
    }
  }

  private async prune(): Promise<void> {
    if (this.total <= this.limits.totalMaxBytes) return;
    const oldest = [...this.files.values()].sort(
      (a, b) => a.day.localeCompare(b.day) || a.modified - b.modified || a.part - b.part,
    );
    for (const item of oldest) {
      if (this.total <= this.limits.totalMaxBytes) break;
      // 不能越过正在归档的旧文件淘汰新日志，归档结束后再次检查。
      if (this.pinned.has(item.file)) break;
      await this.remove(item);
    }
  }

  async beginArchive(day: string): Promise<string[]> {
    await this.init();
    const sources = this.parts(day).map((item) => item.file);
    for (const file of sources) this.pinned.add(file);
    return sources;
  }

  async finishArchive(day: string, sources: string[], archive?: string, keepSource = false): Promise<void> {
    for (const file of sources) this.pinned.delete(file);
    if (archive) {
      await this.register(archive, day, 0);
      if (!keepSource) {
        for (const file of sources) {
          const item = this.files.get(file);
          if (item) await this.remove(item);
        }
      }
    }
    await this.prune();
  }
}
