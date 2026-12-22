/**
 * 注释规范门禁：把全仓注释的格式约定固化为可执行检查，防止新文件回退。
 *
 * 为什么需要门禁：注释不影响编译，漏写文件头、`//` 后少空格都不会报错，
 * 只会在 code review 时靠肉眼抓——人一多、节奏一快必然漂移。用脚本在 CI 挡住最省事。
 *
 * 规则（与全仓现有风格对齐，2026-12-22 全量规范化时确立）：
 * 1. **文件头职责说明**：每个源码文件的第一条注释必须说明「这个文件负责什么」。
 *    - `.vue` 按惯例写在 `<script>` 内第一行；`.dart` / `.prisma` 用 `///` 写在文件顶部；
 *    - 生成产物（Prisma 客户端、接口文档数据、自动导入声明）豁免。
 * 2. **`//` 后需有空格**：行首 `//` 注释紧跟非空白字符时提示（`///`、`//!`、`//<`、`//#` 指令除外）。
 * 3. **`///` 后需有空格**：Dart / Prisma 文档注释同样要求（`///<` 成员引用除外）。
 * 4. **JSDoc 续行 `*` 后需有空格**：多行 JSDoc 块内，`*` 后紧跟文字时提示；
 *    空 `*` 分隔行（星号后无内容）合法。
 *
 * 用法：node scripts/check-comment-style.mjs（根目录 npm run guard:comments）
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 扫描范围：目录 → 允许的扩展名（根目录用相对路径精确指定文件） */
const SCAN_DIRS = [
  { dir: 'api/src', exts: ['.ts'] },
  { dir: 'api/test', exts: ['.ts'] },
  { dir: 'api/scripts', exts: ['.ts', '.mjs', '.cjs'] },
  { dir: 'api/prisma', exts: ['.ts', '.prisma'] },
  { dir: 'admin/src', exts: ['.ts', '.vue'] },
  { dir: 'client-web/app', exts: ['.ts', '.vue'] },
  { dir: 'client-web/test', exts: ['.ts'] },
  { dir: 'client-miniapp', exts: ['.ts'] },
  { dir: 'client-android/lib', exts: ['.dart'] },
  { dir: 'client-android/test', exts: ['.dart'] },
  { dir: 'client-android/android/app/src/main/kotlin', exts: ['.kt'] },
  { dir: 'scripts', exts: ['.mjs'] },
];

/** 根目录与各端顶层的配置文件（不递归） */
const SCAN_TOP_FILES = [
  'eslint.config.mjs',
  'commitlint.config.cjs',
  'lint-staged.config.cjs',
  'admin/vite.config.ts',
  'admin/vitest.config.ts',
  'client-web/nuxt.config.ts',
  'client-web/vitest.config.ts',
  'api/vitest.config.ts',
  'api/vitest.config.e2e.ts',
  'api/prisma.config.ts',
];

/** 不参与检查的路径片段（构建产物 / 生成文件 / 依赖目录） */
const IGNORED = [
  /(^|\/)node_modules\//,
  /(^|\/)dist\//,
  /(^|\/)build\//,
  /(^|\/)\.nuxt\//,
  /(^|\/)\.output\//,
  /(^|\/)generated\//,
  /\.generated\.ts$/,
  /(^|\/)admin\/auto-imports\.d\.ts$/,
  /(^|\/)admin\/components\.d\.ts$/,
  /(^|\/)client-miniapp\/miniprogram_npm\//,
];

/** 不需要文件头的文件（生成产物以外的个别豁免；保持为空说明规范覆盖完整） */
const NO_HEADER_ALLOW = new Set([]);

/** 目录遍历收集文件 */
function collect(dir, exts, out = []) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    const full = path.join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      collect(full, exts, out);
    } else if (exts.includes(path.extname(name))) {
      out.push(full);
    }
  }
  return out;
}

function isIgnored(rel) {
  return IGNORED.some((pattern) => pattern.test(rel));
}

/** 取文件头所在的第一条有效内容（跳过 shebang、`// use` 指令与 eslint-disable 等 pragma 行） */
function headerLineIndex(rel, lines) {
  let index = 0;
  if (rel.endsWith('.vue')) {
    while (index < lines.length && !/^\s*<script\b/.test(lines[index])) index += 1;
    if (index >= lines.length) return -1;
    index += 1;
  }
  while (index < lines.length) {
    const trimmed = lines[index].trim();
    if (
      trimmed === '' ||
      trimmed.startsWith('#!') ||
      /^\/\/\s*(use |@)/.test(trimmed) ||
      /^\/\*\s*(eslint|prettier|oxlint|biome)/.test(trimmed)
    ) {
      index += 1;
    } else {
      break;
    }
  }
  return index;
}

function checkFile(full) {
  const rel = path.relative(ROOT, full).replace(/\\/g, '/');
  if (isIgnored(rel)) return [];
  const problems = [];
  const lines = readFileSync(full, 'utf8').split(/\r?\n/);

  // 规则 1：文件头职责说明
  const headIndex = headerLineIndex(rel, lines);
  const headLine = headIndex >= 0 ? lines[headIndex].trim() : '';
  const hasHeader = /^(\/\*\*|\/\*|\/\/|<!--)/.test(headLine);
  if (!hasHeader && !NO_HEADER_ALLOW.has(rel)) {
    problems.push({
      file: rel,
      line: headIndex >= 0 ? headIndex + 1 : 1,
      rule: '缺少文件头职责说明',
      code: headLine,
      hint: '在文件顶部补一条说明「这个文件负责什么」的注释（.vue 写在 <script> 内第一行，.dart / .prisma 用 ///）',
    });
  }

  let inBlock = false;
  for (const [i, raw] of lines.entries()) {
    const line = raw.trim();
    // 规则 2：行首 // 注释后需有空格（排除 ///、//!、//<、//# 等指令形态）
    if (/^\/\/[^/!<#\s]/.test(line)) {
      problems.push({
        file: rel,
        line: i + 1,
        rule: '// 后缺少空格',
        code: line.slice(0, 100),
        hint: '改为 `// 说明`，与全仓注释风格保持一致',
      });
    }
    // 规则 3：/// 文档注释后需有空格（排除 ///< 成员引用与空 ///）
    if (/^\/\/\/[^/<\s]/.test(line)) {
      problems.push({
        file: rel,
        line: i + 1,
        rule: '/// 后缺少空格',
        code: line.slice(0, 100),
        hint: '改为 `/// 说明`，与全仓文档注释风格保持一致',
      });
    }
    // 规则 4：JSDoc 续行星号后需有空格
    if (inBlock && /^\*[^\s/*]/.test(line)) {
      problems.push({
        file: rel,
        line: i + 1,
        rule: 'JSDoc 续行 * 后缺少空格',
        code: line.slice(0, 100),
        hint: '续行写成 `* 说明`；空分隔行写成 `*` 即可',
      });
    }
    // 维护 /** ... */ 块状态（单行块不进入）
    if (/\/\*\*/.test(line) && !/\*\//.test(line.slice(line.indexOf('/**') + 3))) {
      inBlock = true;
    }
    if (inBlock && /\*\//.test(line)) {
      inBlock = false;
    }
  }
  return problems;
}

const files = [];
for (const { dir, exts } of SCAN_DIRS) {
  collect(path.join(ROOT, dir), exts, files);
}
for (const rel of SCAN_TOP_FILES) {
  const full = path.join(ROOT, rel);
  try {
    if (statSync(full).isFile()) files.push(full);
  } catch {
    // 文件不存在则跳过（各端配置允许缺省）
  }
}

const problems = [];
for (const file of files) {
  problems.push(...checkFile(file));
}

const checked = files.filter((file) => !isIgnored(path.relative(ROOT, file).replace(/\\/g, '/'))).length;

if (problems.length > 0) {
  console.error(`[CommentGuard] ❌ 发现 ${problems.length} 处注释规范问题（共检查 ${checked} 个源码文件）：\n`);
  for (const p of problems) {
    console.error(`  ${p.file}:${p.line}`);
    if (p.code) console.error(`    ${p.code}`);
    console.error(`    → ${p.rule}：${p.hint}\n`);
  }
  console.error('约定见 scripts/check-comment-style.mjs 文件头说明。');
  process.exit(1);
}

console.log(`[CommentGuard] ✅ 已检查 ${checked} 个源码文件：文件头职责说明齐全，注释格式统一。`);
