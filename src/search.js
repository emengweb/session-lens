/** 全文搜索：多 pattern、上下文窗口与有界来源加载。 */
import { byUpdatedDesc, findSessions, idsForSource, loadAdapter, SOURCES, identityOf, sessionIdMatches } from './core.js';
import fs from 'node:fs';

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function execMatch(re, text) {
  re.lastIndex = 0; // g/y 每条消息都从头匹配；保留 y 的起点语义
  const m = re.exec(text);
  return m ? { matched: m[0], index: m.index } : null;
}

/** 纯文本、通配符（可用 \* / \? 转义）及 re:/.../flags。 */
export function compilePatterns(patterns) {
  if (!Array.isArray(patterns) || !patterns.length) throw new Error('至少一个查询 pattern（--search）');
  return patterns.map((p) => {
    if (typeof p !== 'string' || !p.trim()) throw new Error('搜索 pattern 不能为空');
    if (p.startsWith('re:')) {
      const m = p.match(/^re:\/(.*)\/([a-z]*)$/s);
      if (!m) throw new Error(`无效正则 ${p}（使用 re:/表达式/flags）`);
      let re;
      try { re = new RegExp(m[1], m[2]); }
      catch { throw new Error(`无效正则 ${p}`); }
      return { kind: 'regex', raw: p, test: (text) => execMatch(re, text) };
    }

    const tokens = p.match(/\\[?*]|[?*]|[^]/gu);
    if (tokens.some((c) => c === '*' || c === '?')) return compileGlob(p, tokens);

    const literal = tokens.map((c) => c.length === 2 && c[0] === '\\' ? c[1] : c).join('');
    const re = new RegExp(escapeRegExp(literal), 'iu');
    const folded = foldCase(literal);
    return {
      kind: 'substring', raw: p, literal,
      test: (text) => execMatch(re, text) || (folded ? foldedMatch(text, folded) : null),
    };
  });
}

/** 将 * 隔开的固定宽度片段依序查找，避免在长消息上回溯。 */
function compileGlob(raw, tokens) {
  const segments = [];
  let chunk = '';
  for (const token of [...tokens, '*']) {
    if (token === '*') {
      if (chunk) segments.push(new RegExp(chunk, 'gsui'));
      chunk = '';
    } else chunk += token === '?' ? '.' : escapeRegExp(token.length === 2 && token[0] === '\\' ? token[1] : token);
  }
  return {
    kind: 'glob', raw,
    test(text) {
      let index;
      let end = 0;
      for (const re of segments) {
        re.lastIndex = end;
        const m = re.exec(text);
        if (!m) return null;
        index ??= m.index;
        end = re.lastIndex;
      }
      // 前导 * 不拉长片段；尾部 * 可消费到消息末尾。保留首个固定片段作为截取锚点。
      index ??= 0;
      const anchor = segments[0] ? segments[0].lastIndex - index : 0;
      if (tokens.at(-1) === '*') end = text.length;
      return { matched: text.slice(index, end), index, anchor };
    },
  };
}

function foldCase(s) {
  return s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/ς/g, 'σ');
}

/** 归一化命中也返回原文位置，不把归一化字符串当作原文。 */
function foldedMatch(text, needle) {
  const folded = foldCase(text);
  const start = folded.indexOf(needle);
  if (start === -1) return null;
  if (folded === text) return { matched: text.slice(start, start + needle.length), index: start };
  const end = start + needle.length;
  let orig = 0;
  let target = 0;
  let index;
  let stop;
  for (const c of text) {
    const next = target + foldCase(c).length;
    if (index == null && next > start) index = orig;
    if (index != null && target < end) stop = orig + c.length;
    if (target >= end && next > target) break;
    if (stop === orig && target === end && next === target) stop += c.length;
    target = next;
    orig += c.length;
  }
  return index == null ? null : { matched: text.slice(index, stop), index };
}

/** 按来源限制同时进行的加载任务，保持输入顺序。 */
export async function mapSources(sources, jobs, visit) {
  const result = [];
  let cursor = 0;
  const worker = async () => {
    while (cursor < sources.length) {
      const i = cursor++;
      result[i] = await visit(sources[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(jobs, sources.length)) }, worker));
  return result;
}

/** 会话级搜索：每条消息只记录首个命中的 pattern。 */
export async function searchSessions(opts) {
  const {
    sources = [...SOURCES], patterns, ids = [], team = '', role = 'any', cwd = '',
    context = 2, ctxChars = 300, jobs = 3, limit = 20, chars, required = opts.sources != null,
  } = opts;
  const t0 = Date.now();
  const jobsBySource = await mapSources([...new Set(sources)], jobs, async (source) => {
    const out = { matches: [], indexedMatches: [], exactIds: [], sessions: 0, errors: [], warnings: [] };
    const localIds = idsForSource(ids, source);
    if (ids.length && !localIds.length) return out;
    const warn = (msg) => out.warnings.push(`${source}: ${msg}`);
    const fail = (e) => out.errors.push(`${source}: ${e.message || e}`);
    try {
      const sessions = await findSessions({ source, ids, team, role, cwd, warn, required });
      out.sessions = sessions.length;
      for (const sess of sessions) {
        for (const id of ids) if (sessionIdMatches(sess.id, id, source, true)) out.exactIds.push(id);
        try {
          const m = searchOneSession(sess, patterns, { context, ctxChars, limit, chars });
          if (m) out.matches.push(m);
        } catch (e) { fail(e); }
      }
    } catch (e) { fail(e); }

    // Orca 索引采用原生相关性语义，不把候选片段当作精确命中或完整会话。
    if (source === 'orca') {
      const queries = [...new Set(patterns.filter((p) => p.kind === 'substring').map((p) => p.literal ?? p.raw))];
      if (queries.length && !team && role === 'any') {
        try {
          const { searchIndex } = await loadAdapter(source);
          out.indexedMatches = await searchIndex({ queries, ids: localIds, cwd, warn, required });
        } catch (e) { fail(e); }
      } else if (required) {
        warn('Orca 历史索引只支持纯文本查询，不能按团队或角色筛选；其余条件仅检索可读会话');
      }
    }
    return out;
  });
  const exactIds = new Set(jobsBySource.flatMap((o) => o.exactIds));
  const allowed = (row) => !ids.length || ids.some((id) => (
    sessionIdMatches(row.sessionId, id, row.source, exactIds.has(id))
  ));
  const matches = jobsBySource.flatMap((o) => o.matches).filter(allowed).sort(byUpdatedDesc);
  // 索引只返回当前查询的候选，不能用它判定某个完整 ID 是否存在。
  const indexedMatches = jobsBySource.flatMap((o) => o.indexedMatches).filter(allowed).sort(byUpdatedDesc);
  const errorDetails = jobsBySource.flatMap((o) => o.errors);
  const warnings = jobsBySource.flatMap((o) => o.warnings);
  const scanned = {
    sessions: jobsBySource.reduce((n, o) => n + o.sessions, 0), durationMs: Date.now() - t0,
    errors: errorDetails.length, errorDetails, warnings: [...new Set(warnings)],
  };
  return { matches, indexedMatches, scanned };
}

/** 单会话搜索。无命中返回 null。 */
function searchOneSession(sess, patterns, { context, ctxChars, limit, chars }) {
  const hits = [];
  let totalHits = 0;
  const asContext = (m) => ({ role: m.role, ts: m.ts, text: clipAround(m.text, ctxChars) });
  sess.messages.forEach((msg, idx) => {
    for (const p of patterns) {
      const r = p.test(msg.text);
      if (!r) continue;
      totalHits++;
      if (hits.length < limit) {
        hits.push({
          msgIndex: idx,
          role: msg.role,
          ts: msg.ts,
          text: clipAround(msg.text, chars, r.index, r.anchor ?? r.matched?.length),
          matched: clipAround(typeof r.matched === 'string' ? r.matched : p.raw, chars),
          pattern: p.raw,
          patternKind: p.kind,
          before: sess.messages.slice(Math.max(0, idx - context), idx).map(asContext),
          after: sess.messages.slice(idx + 1, idx + 1 + context).map(asContext),
        });
      }
      break;
    }
  });
  if (!totalHits) return null;
  const id = identityOf(sess);
  return {
    source: sess.source,
    sessionId: sess.id,
    title: id.name || sess.title || '',
    role: id.role || '',
    team: id.team || '',
    cwd: sess.cwd,
    model: sess.model,
    updated: sess.updated,
    messageCount: sess.messages.length,
    totalHits,
    hits,
    file: sess.file,
    fileInfo: fileInfo(sess.file),
  };
}

/** 截断时保留命中位置，即使它在长消息末尾。 */
function clipAround(text, max = Infinity, index = 0, length = 0) {
  if (text.length <= max) return text;
  const lead = Math.min(Math.floor(max / 4), Math.max(0, max - length));
  const start = index + length <= max ? 0 : Math.max(0, Math.min(index - lead, text.length - max));
  return (start ? '…' : '') + text.slice(start, start + max) + (start + max < text.length ? '…' : '');
}

/** 文件信息：大小/日期。 */
export function fileInfo(file) {
  const out = { sizeBytes: 0, size: '0 B', modified: '', created: '' };
  try {
    const st = fs.statSync(file);
    out.sizeBytes = st.size;
    out.size = formatBytes(st.size);
    out.modified = st.mtime.toISOString();
    out.created = st.birthtime && !Number.isNaN(st.birthtime.getTime()) ? st.birthtime.toISOString() : out.modified;
  } catch { /* DB 源用固定路径，同样报告 */ }
  return out;
}

/** 人类可读字节。 */
export function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n;
  let u = -1;
  do { v /= 1024; u++; } while (v >= 1024 && u < units.length - 1);
  return `${v.toFixed(v >= 100 ? 0 : 1)} ${units[u]}`;
}
