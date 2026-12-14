/**
 * session-lens 核心数据模型与查询管线。
 *
 * 设计原则：
 * - 只读：绝不写入任何会话文件。
 * - Provider 无关：每种工具实现一个 adapter，输出统一的 SessionData。
 * - 纯函数优先：adapter 与查询逻辑全部可独立单测。
 */

import { posix, win32 } from 'node:path';

/** @typedef {{role:string, ts:string, text:string}} Message */

/**
 * @typedef {Object} SessionData
 * @property {string} id
 * @property {string} source          adapter 名
 * @property {string} title
 * @property {string} cwd
 * @property {string[]} [cwds]        会话记录的其他工作目录
 * @property {string} model
 * @property {string} updated         ISO 时间
 * @property {string} file            会话文件路径
 * @property {Message[]} messages     已按时间排序、已提取纯文本
 * @property {Record<string,string>} meta
 */

/**
 * 从 JSONL 文本流中解析 JSON 行，容忍损坏行。
 * @param {string} content
 * @returns {object[]}
 */
export function parseJsonl(content) {
  const out = [];
  for (const line of content.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      const row = JSON.parse(t);
      if (row && typeof row === 'object' && !Array.isArray(row)) out.push(row);
    } catch { /* 跳过损坏行 */ }
  }
  return out;
}

const TEXT_PARTS = new Set(['text', 'input_text', 'output_text']);

/** 只提取可见文本；有类型标记的工具、思考等内容不进入正文。 */
export function flattenContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(flattenContent).filter(Boolean).join('\n');
  if (!content || typeof content !== 'object') return '';
  if (content.type != null && !TEXT_PARTS.has(content.type)) return '';
  if (typeof content.text === 'string') return content.text;
  if (typeof content.content === 'string') return content.content;
  return '';
}

/**
 * 剥离 AionUi 团队治理样板（## Team Governance ...），保留身份/新消息/任务板等有效部分。
 * 纯样板文本返回 ''。codex（aionui-session 来源）与 aionui adapter 共用。
 */
export function stripGovernanceBoilerplate(text) {
  if (!/^\s*## Team Governance\s*(?:\r?\n|$)/.test(text)) return text;
  const keepFrom = text.search(/^## (?:Your Identity|New Messages|Current Task Board Summary)\s*$/m);
  return keepFrom === -1 ? '' : text.slice(keepFrom);
}

/** 按更新时间倒序。 */
export function byUpdatedDesc(a, b) {
  const time = (s) => {
    const ms = Date.parse(s.updated);
    return Number.isFinite(ms) ? ms : -Infinity;
  };
  return time(b) - time(a) || 0;
}

/** 在消息文本中匹配子串（大小写不敏感）。 */
export function textIncludes(msg, needle) {
  return msg.text.toLowerCase().includes(String(needle).toLowerCase());
}

/**
 * 提取“任务板”风格的摘要块（## Current Task Board Summary ... 直到空双换行后的 You are）。
 * 用于 AionUi 团队会话等。
 * @param {string} text
 */
export function extractBoard(text) {
  const m = text.match(/## Current Task Board Summary[\s\S]*?(?=\n\nYou are |\n## |$)/);
  return m ? m[0].trim() : '';
}

/**
 * 从第一条消息中提取会话身份（Name / Role / Team），用于团队类会话。
 */
export function identityOf(session) {
  const first = session.messages[0]?.text || '';
  const meta = session.source === 'aionui' ? session.meta : undefined;
  const identity = first.match(/^## (?:Your )?Identity[^\S\r\n]*\r?\n([\s\S]*?)(?=^## |(?![\s\S]))/m)?.[1] || '';
  const name = meta?.name || identity.match(/^Name: ([^\r\n]+)/m)?.[1]
    || first.match(/^You are \*\*([^*\r\n]+)\*\*[^\r\n]*\(role: (?:lead|teammate)\)/m)?.[1] || '';
  const role = meta?.role || identity.match(/^Role: (lead|teammate)[^\S\r\n]*$/mi)?.[1]
    || first.match(/^You are \*\*[^*\r\n]+\*\*[^\r\n]*\(role: (lead|teammate)\)/mi)?.[1] || '';
  const team = meta?.team || session.messages.find((m) => /^## Your Team\s*$/m.test(m.text))
    ?.text.match(/^## Your Team\r?\nTeam: ([^\r\n]+)/m)?.[1] || '';
  return { name: name.trim(), role: role.trim().toLowerCase(), team: team.trim() };
}

/** 截断文本并标注总长。 */
export function clip(text, max) {
  if (text.length <= max) return text;
  return text.slice(0, max) + ` …[截断，共 ${text.length} 字符]`;
}

/** 绝对路径按目录边界过滤；相对关键词保留包含匹配。 */
export function cwdMatches(directory, filter) {
  if (!filter) return true;
  if (typeof directory !== 'string' || !directory) return false;
  const slashes = (s) => s.replace(/\\/g, '/');
  const wanted = slashes(filter);
  if (!/^(?:[a-z]:)?\//i.test(wanted)) {
    return slashes(directory).toLowerCase().includes(wanted.toLowerCase());
  }
  const windows = /^[a-z]:\/|^\/\//i.test(wanted);
  const normalize = (s) => (windows ? slashes(win32.normalize(s)).toLowerCase() : posix.normalize(slashes(s)))
    .replace(/\/$/, '') || '/';
  const key = normalize(wanted);
  const actual = normalize(directory);
  return actual === key || actual.startsWith(key.endsWith('/') ? key : key + '/');
}

function idParts(filter) {
  const query = String(filter).toLowerCase();
  const split = query.indexOf(':');
  return split !== -1 && SOURCES.includes(query.slice(0, split))
    ? [query.slice(0, split), query.slice(split + 1)] : ['', query];
}

export function sessionIdMatches(id, filter, source, exact = false) {
  const [qualified, query] = idParts(filter);
  if (!query || (qualified && qualified !== source)) return false;
  const actual = String(id).toLowerCase();
  return exact ? actual === query : actual.startsWith(query);
}

export function idsForSource(ids, source) {
  return ids.map(idParts).filter(([src]) => !src || src === source).map(([, id]) => id);
}

/** 统一查询入口，返回按会话更新时间倒序的结果。 */
export async function findSessions(opts) {
  const { source, warn, required = true } = opts;
  const mod = await loadAdapter(source);
  const ids = opts.ids?.length ? opts.ids : opts.id ? [opts.id] : [];
  // 带来源的 ID 不必去其他 adapter 查找。
  const localIds = idsForSource(ids, source);
  if (ids.length && !localIds.length) return [];
  let list = await mod.list({ ids: localIds, cwd: opts.cwd, warn, required, metadataOnly: opts.metadataOnly });
  if (localIds.length) list = list.filter((s) => localIds.some((id) => sessionIdMatches(s.id, id, source)));
  if (opts.cwd) list = list.filter((s) => [s.cwd, ...(s.cwds || [])].some((cwd) => cwdMatches(cwd, opts.cwd)));
  if (opts.team) {
    const needle = String(opts.team).toLowerCase();
    list = list.filter((s) => {
      const id = identityOf(s);
      return (s.title || '').toLowerCase().includes(needle)
        || id.team.toLowerCase().includes(needle)
        || s.messages.some((m) => textIncludes(m, opts.team));
    });
  }
  if (opts.role && opts.role !== 'any') list = list.filter((s) => identityOf(s).role === opts.role);
  list.sort(byUpdatedDesc);
  return opts.limit ? list.slice(0, opts.limit) : list;
}

/** 已注册的 adapter。 */
export const SOURCES = Object.freeze(['codex', 'pi', 'zcode', 'opencode', 'aionui', 'antigravity', 't3code', 'orca']);

export async function loadAdapter(source) {
  if (!SOURCES.includes(source)) {
    throw new Error(`未知来源: ${source}（可用: ${SOURCES.join(', ')}）`);
  }
  return import(`./adapters/${source}.js`);
}
