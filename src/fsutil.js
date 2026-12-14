import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 隔离目录允许自选主目录，但不随其中的链接读取外部会话。 */
export function inIsolatedHome(file) {
  const root = process.env.SESSION_LENS_HOME;
  if (!root) return true;
  try {
    const rel = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(file));
    return !path.isAbsolute(rel) && rel.split(path.sep)[0] !== '..';
  } catch { return false; }
}

/** 递归列出目录下的文件（有深度上限），目录不可读时返回空。 */
export function walkFiles(root, { maxDepth = 4 } = {}) {
  const out = [];
  if (!inIsolatedHome(root)) return out;
  const visit = (dir, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (depth < maxDepth) visit(p, depth + 1);
      } else if (e.isFile()) {
        out.push(p);
      }
    }
  };
  visit(root, 0);
  return out;
}

/** 列出目录的一级子目录名。 */
export function listDirs(root) {
  if (!inIsolatedHome(root)) return [];
  try {
    return fs.readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch { return []; }
}

/** 安全读文本文件，失败返回 null。 */
export function readFileSafe(file) {
  if (!inIsolatedHome(file)) return null;
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

/** 毫秒时间戳 → ISO；已是 ISO/undefined 原样（规整）返回。 */
export function toIso(ts) {
  if (ts == null || ts === '') return '';
  if (typeof ts === 'number') {
    try { return new Date(ts).toISOString(); } catch { return ''; }
  }
  return String(ts);
}

/** 用户主目录（正斜杠风格）。SESSION_LENS_HOME 可覆盖（测试/便携场景）。 */
export function home() {
  return (process.env.SESSION_LENS_HOME || os.homedir()).replace(/\\/g, '/');
}

/** 常规缺失与无权限需区分，不能把错误路径当成空来源。 */
export function fileExists(file) {
  try { return fs.statSync(file).isFile(); }
  catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return false;
    throw e;
  }
}
