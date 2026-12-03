/**
 * 文件服务：上传（含哈希秒传预检）、列表查询、删除。
 * 模块职责：落盘 + 写 sys_file 元信息，并提供秒传与白名单校验。
 */
import { Injectable } from '@nestjs/common';
import { existsSync, mkdirSync } from 'node:fs';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { AppException } from '../exception/app.exception.js';
import { config } from '../config/config.js';
import { UPLOAD_ALLOWED_EXT, UPLOAD_ALLOWED_MIME } from '../config/constants.js';
import { sha256 } from '../utils/utils.js';
import { extensionFolder, resolveStoredPath, storageRelativePath, toPosixPath } from './storage-layout.js';
import { PrismaService } from '../../prisma/prisma.service.js';

/** 文件记录（对外返回，不含内部路径细节）。 */
export interface FileItem {
  id: number;
  originName: string;
  fileName: string;
  fileUrl: string;
  mimeType: string;
  size: number;
  hash: string | null;
  uploaderId: number | null;
  createdAt: Date;
}

/** 上传返回结果。 */
export interface UploadResult {
  /** 本次为「秒传命中」，未重复落盘 */
  duplicated: boolean;
  file: FileItem;
}

/** 校验并归一化上传文件。 */
function validateUpload(originalName: string, mimeType: string): { ext: string; base: string } {
  const ext = path.extname(originalName).toLowerCase();
  if (!UPLOAD_ALLOWED_EXT.includes(ext)) {
    throw AppException.badRequest(`不支持的文件类型: ${ext || '未知'}`);
  }
  if (!UPLOAD_ALLOWED_MIME.includes(mimeType)) {
    throw AppException.badRequest(`不支持的文件 MIME 类型: ${mimeType}`);
  }
  const base = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  return { ext, base };
}

@Injectable()
export class FileService {
  /**
   * fileId → fileUrl 的进程内缓存。
   *
   * 文件 URL 一旦写入不会变化（内容哈希去重、文件名带随机段），而题目/复习/收藏列表
   * 会反复按 imageFileId 取 URL；不缓存时每次列表请求都是一串 findUnique（N+1）。
   * 这里只缓存 URL，不缓存文件元信息，管理端仍走 findById 拿实时记录。
   */
  private readonly urlCache = new Map<number, { url: string | null; at: number }>();
  private static readonly URL_CACHE_TTL = 10 * 60_000;
  private static readonly URL_CACHE_MAX = 2000;

  constructor(private readonly prisma: PrismaService) {}

  /** 确保上传目录存在。 */
  private ensureUploadDir(): void {
    if (!existsSync(config.upload.dir)) {
      mkdirSync(config.upload.dir, { recursive: true });
    }
  }

  /**
   * 按内容哈希查询已存在文件（秒传预检）。
   *
   * 前端可在真正上传前先算 SHA-256 询问是否已存在，避免重复流量与存储。
   */
  async findByHash(hash: string): Promise<FileItem | null> {
    const record = await this.prisma.file.findFirst({
      where: { hash },
      orderBy: { id: 'desc' },
    });
    return record ? this.toFileItem(record) : null;
  }

  /**
   * 保存一个上传文件。
   *
   * @param originalName 原始文件名
   * @param mimeType MIME 类型（如 image/png）
   * @param buffer 文件内容
   * @param uploaderId 上传人 id（可为空，如种子数据）
   */
  async save(
    originalName: string,
    mimeType: string,
    buffer: Buffer,
    uploaderId: number | null = null,
  ): Promise<UploadResult> {
    const { ext, base } = validateUpload(originalName, mimeType);

    // 内容哈希 → 秒传：已存在相同内容则直接复用记录
    const hash = sha256(buffer);
    const existing = await this.prisma.file.findFirst({ where: { hash }, orderBy: { id: 'desc' } });
    if (existing) {
      return { duplicated: true, file: this.toFileItem(existing) };
    }

    this.ensureUploadDir();
    const fileName = `${base}${ext}`;
    // 按扩展名分组落盘（与 multer 存储布局一致）：uploads/<ext>/<fileName>
    const relativePath = storageRelativePath(ext, fileName);
    const targetDir = path.join(config.upload.dir, extensionFolder(ext));
    mkdirSync(targetDir, { recursive: true });
    await fsp.writeFile(path.join(targetDir, fileName), buffer);

    const fileUrl = `/${config.upload.route}/${relativePath}`;
    const record = await this.prisma.file.create({
      data: {
        originName: originalName.slice(0, 255),
        fileName: relativePath,
        filePath: toPosixPath(path.join(config.upload.dirName, relativePath)),
        fileUrl,
        mimeType: mimeType.slice(0, 100),
        size: buffer.length,
        hash,
        uploaderId: uploaderId === null ? null : BigInt(uploaderId),
      },
    });
    return { duplicated: false, file: this.toFileItem(record) };
  }

  /** 按 id 查文件（供「封面图/头像」等按 id 取 URL 的业务使用）。 */
  async findById(id: number): Promise<FileItem | null> {
    const record = await this.prisma.file.findUnique({ where: { id: BigInt(id) } });
    return record ? this.toFileItem(record) : null;
  }

  /** 按 id 取 fileUrl（带缓存；批量场景优先用 findUrlsByIds）。 */
  async findUrlById(id: number): Promise<string | null> {
    const urls = await this.findUrlsByIds([id]);
    return urls.get(id) ?? null;
  }

  /**
   * 批量按 id 取 fileUrl：一次 findMany 补齐未命中的 id，避免列表逐条 findUnique。
   * 返回 Map 只包含真实存在的文件；不存在/已删除的 id 不会出现在 Map 里。
   */
  async findUrlsByIds(ids: number[]): Promise<Map<number, string>> {
    const unique = [...new Set(ids.filter((id) => Number.isFinite(id) && id > 0))];
    const result = new Map<number, string>();
    if (unique.length === 0) {
      return result;
    }

    const now = Date.now();
    const missing: number[] = [];
    for (const id of unique) {
      const cached = this.urlCache.get(id);
      if (cached && now - cached.at < FileService.URL_CACHE_TTL) {
        if (cached.url) {
          result.set(id, cached.url);
        }
        continue;
      }
      missing.push(id);
    }

    if (missing.length > 0) {
      const rows = await this.prisma.file.findMany({
        where: { id: { in: missing.map((id) => BigInt(id)) } },
        select: { id: true, fileUrl: true },
      });
      const found = new Map(rows.map((row) => [Number(row.id), row.fileUrl]));
      for (const id of missing) {
        const url = found.get(id) ?? null;
        this.urlCache.set(id, { url, at: now });
        if (url) {
          result.set(id, url);
        }
      }
      // 简单容量控制：Map 保持插入顺序，超限时丢最老的条目
      while (this.urlCache.size > FileService.URL_CACHE_MAX) {
        const oldest = this.urlCache.keys().next().value;
        if (oldest === undefined) {
          break;
        }
        this.urlCache.delete(oldest);
      }
    }

    return result;
  }

  /**
   * 文件记录在库、但物理文件是否还在磁盘上。
   *
   * 为什么需要：sys_file 记录可能被 git clean / 卷重置清掉而残留（磁盘图没了、记录还在），
   * 这时按 id 取 URL 仍返回正常地址，用户端却是破图。抽题前用它把这类题排除掉。
   * fileName 是相对 uploads 根的路径（如 `webp/xxx.webp`），经 resolveStoredPath 防越界。
   */
  async existsOnDisk(id: number): Promise<boolean> {
    const record = await this.prisma.file.findUnique({
      where: { id: BigInt(id) },
      select: { fileName: true },
    });
    if (!record) {
      return false;
    }
    const absolute = resolveStoredPath(record.fileName);
    return absolute !== null && existsSync(absolute);
  }

  /** 分页查询文件列表。 */
  async list(query: {
    skip: number;
    take: number;
    originName?: string;
    mimeType?: string;
    uploaderId?: number;
  }): Promise<{ list: FileItem[]; total: number }> {
    const where = {
      ...(query.originName ? { originName: { contains: query.originName } } : {}),
      ...(query.mimeType ? { mimeType: { contains: query.mimeType } } : {}),
      ...(query.uploaderId !== undefined ? { uploaderId: BigInt(query.uploaderId) } : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.file.findMany({ where, orderBy: { id: 'desc' }, skip: query.skip, take: query.take }),
      this.prisma.file.count({ where }),
    ]);
    return { list: rows.map((row) => this.toFileItem(row)), total };
  }

  /** 按 id 删除文件（同时删除磁盘文件）。 */
  async remove(id: number): Promise<void> {
    const record = await this.prisma.file.findUnique({ where: { id: BigInt(id) } });
    if (!record) {
      throw AppException.notFound('文件不存在');
    }
    // 删除磁盘文件（失败不阻断：记录已删即可）
    const diskPath = resolveStoredPath(record.fileName);
    if (diskPath !== null) {
      await fsp.unlink(diskPath).catch(() => undefined);
    }
    await this.prisma.file.delete({ where: { id: BigInt(id) } });
    this.urlCache.delete(id);
  }

  /** 数据库记录 → 对外 DTO。 */
  private toFileItem(row: {
    id: bigint;
    originName: string;
    fileName: string;
    fileUrl: string;
    mimeType: string;
    size: number;
    hash: string | null;
    uploaderId: bigint | null;
    createdAt: Date;
  }): FileItem {
    return {
      id: Number(row.id),
      originName: row.originName,
      fileName: row.fileName,
      fileUrl: row.fileUrl,
      mimeType: row.mimeType,
      size: row.size,
      hash: row.hash,
      uploaderId: row.uploaderId === null ? null : Number(row.uploaderId),
      createdAt: row.createdAt,
    };
  }
}
