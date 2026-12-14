/** OpenCode — SQLite: $XDG_DATA_HOME/opencode/opencode.db（session/message/part） */
import path from 'node:path';
import { cwdMatches, sessionIdMatches } from '../core.js';
import { fileExists, toIso, home } from '../fsutil.js';
import { openReadOnly } from '../sqlite.js';

function dbPath() {
  if (process.env.SESSION_LENS_HOME) return path.join(home(), '.local/share/opencode/opencode.db');
  const data = process.env.XDG_DATA_HOME || path.join(home(), '.local/share');
  return process.env.SESSION_LENS_OPENCODE_DB || path.join(data, 'opencode/opencode.db');
}

/** 从 message/part 行组装消息（导出以便单测）。 */
export function rowsToMessages(messageRows, partRows) {
  const byMsg = new Map();
  for (const p of partRows) {
    const d = safeJson(p.data);
    if (d?.type !== 'text' || d.ignored || d.synthetic || typeof d.text !== 'string' || !d.text) continue;
    const arr = byMsg.get(p.message_id) || [];
    arr.push({ text: d.text, time: p.time_created || 0 });
    byMsg.set(p.message_id, arr);
  }
  const out = [];
  for (const m of messageRows) {
    const d = safeJson(m.data);
    if (!d || (d.role !== 'user' && d.role !== 'assistant') || d.summary === true) continue;
    const parts = (byMsg.get(m.id) || []).sort((a, b) => a.time - b.time);
    const text = parts.map((x) => x.text).join('\n').trim();
    if (text) out.push({ role: d.role, ts: toIso(d.time?.created || m.time_created || parts[0]?.time), text });
  }
  return out.sort((a, b) => a.ts.localeCompare(b.ts));
}

function safeJson(s) {
  try { return JSON.parse(s); } catch { return null; }
}

function modelOf(value) {
  if (typeof value === 'string') return value;
  return value?.id || value?.modelID || '';
}

/** 从 DB 行组装会话（导出以便单测）。 */
export function rowToSession(row, messages, file = dbPath(), messageRows = []) {
  const stored = typeof row.model === 'string' ? safeJson(row.model) ?? row.model : row.model;
  const candidates = messageRows.map((r) => safeJson(r.data)).reverse();
  const lastModel = candidates.find((m) => m?.role === 'assistant' && m.modelID)?.modelID
    || modelOf(candidates.find((m) => m?.role === 'user' && m.model)?.model);
  return {
    id: row.id,
    source: 'opencode',
    title: row.title || '',
    cwd: row.directory || '',
    model: modelOf(stored) || lastModel || '',
    updated: toIso(row.time_updated) || messages.at(-1)?.ts || toIso(row.time_created),
    file,
    messages,
    meta: { projectId: row.project_id || '', tokens: row.tokens_input || 0 },
  };
}

export async function list({ ids = [], cwd, metadataOnly = false, required = true } = {}) {
  const file = dbPath();
  if (!fileExists(file)) {
    if (required || (!process.env.SESSION_LENS_HOME && process.env.SESSION_LENS_OPENCODE_DB)) {
      throw new Error(`未找到 OpenCode 数据库: ${file}`);
    }
    return [];
  }
  let db;
  try {
    db = await openReadOnly(file);
    const sessions = db.prepare('select * from session order by time_updated desc').all().filter((s) => (
      (!ids.length || ids.some((id) => sessionIdMatches(s.id, id, 'opencode'))) && cwdMatches(s.directory, cwd)
    ));
    if (metadataOnly) return sessions.map((s) => rowToSession(s, [], file));
    const msgStmt = db.prepare('select id, data, time_created from message where session_id = ? order by time_created, id');
    const partStmt = db.prepare('select id, message_id, data, time_created from part where session_id = ? order by time_created, id');
    return sessions.map((s) => {
      const messages = msgStmt.all(s.id);
      const parts = partStmt.all(s.id);
      // OpenCode 的撤销点之后的消息仍在库里，界面不再把它们作为正文展示。
      const revert = safeJson(s.revert);
      const cutoff = messages.findIndex((m) => m.id === revert?.messageID);
      let visible = messages;
      let visibleParts = parts;
      if (cutoff >= 0) {
        const partial = revert.partID && parts.findIndex((p) => p.id === revert.partID && p.message_id === revert.messageID);
        if (Number.isInteger(partial) && partial >= 0) {
          visible = messages.slice(0, cutoff + 1);
          const keep = new Set(parts.slice(0, partial).filter((p) => p.message_id === revert.messageID).map((p) => p.id));
          visibleParts = parts.filter((p) => p.message_id !== revert.messageID || keep.has(p.id));
        } else visible = messages.slice(0, cutoff);
      }
      return rowToSession(s, rowsToMessages(visible, visibleParts), file, visible);
    });
  } catch (e) {
    throw new Error(`无法读取 OpenCode 数据库 ${file}: ${e.message}`);
  } finally { db?.close(); }
}
