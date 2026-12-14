/** ZCode CLI — SQLite 主会话及 agents/<session>/<agent>/transcript.jsonl。 */
import fs from 'node:fs';
import path from 'node:path';
import { cwdMatches, parseJsonl, sessionIdMatches } from '../core.js';
import { home, listDirs, readFileSafe, toIso } from '../fsutil.js';
import { openReadOnly } from '../sqlite.js';

const string = (value) => typeof value === 'string' ? value : '';
function timestamp(value) {
  if (typeof value === 'number') return toIso(value);
  const raw = string(value).trim();
  if (!raw) return '';
  return toIso(/^-?\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : Date.parse(raw));
}

const timeValue = (iso) => iso ? Date.parse(iso) : -Infinity;
const latest = (a, b) => timeValue(a) >= timeValue(b) ? a : b;

function visibleText(value) {
  const text = string(value);
  const open = [];
  let output = '', from = 0;
  // 去掉平台包装（含嵌套/未闭合块），不是丢掉整条含回复的消息。
  for (const tag of text.matchAll(/<(\/?)(system-reminder|subagent-message|task-notification|thinking)(?=[\s/>]|$)[^>]*(?:>|$)/gi)) {
    const name = tag[2].toLowerCase();
    if (!open.length) output += text.slice(from, tag.index);
    if (tag[1]) {
      if (open.at(-1) === name) open.pop();
    } else if (!tag[0].endsWith('/>')) open.push(name);
    from = tag.index + tag[0].length;
  }
  if (!from) return text.trim() ? text : '';
  return (output + (open.length ? '' : text.slice(from))).trim();
}

const hidden = (item) => item?.synthetic || item?.ignored || item?.metadata?.runtimeMessage
  || ['hidden', 'model-only'].includes(item?.semantics?.uiVisibility)
  || ['hidden', 'model-only'].includes(item?.metadata?.visibility);

function flatten(content) {
  if (typeof content === 'string') return visibleText(content);
  const parts = Array.isArray(content) ? content : [content];
  return parts.map((part) => typeof part === 'string' ? visibleText(part)
    : !hidden(part) && (!part?.type || ['text', 'input_text', 'output_text'].includes(part.type)) ? visibleText(part?.text) : '')
    .filter(Boolean).join('\n');
}

// 旧日志只保存请求快照；比较有序的历史重叠，不把文本本身当唯一 ID。
function replayedPrefix(previous, current) {
  const equal = (a, b) => a.id && b.id ? a.id === b.id : a.text === b.text;
  const max = Math.min(previous.length, current.length);
  let sharedPrefix = 0;
  while (sharedPrefix < max && equal(previous[sharedPrefix], current[sharedPrefix])) sharedPrefix++;
  for (let size = max; size > sharedPrefix; size--) {
    if (current.slice(0, size).every((m, i) => equal(m, previous[previous.length - size + i]))) return size;
  }
  return sharedPrefix;
}

/** 从 transcript 事件提取可见 user/assistant 文本。导出以便单测。 */
export function fromTranscriptRows(lines) {
  const messages = [];
  const explicitTurns = new Set();
  const seenUserIds = new Set();
  let lastRequestTurn = '', previousUsers = [], activeTurn = '', hasTurnInput = false, updated = '';
  for (const row of lines) {
    const ts = timestamp(row?.timestamp);
    const payload = row?.payload;
    const turnId = string(row?.turnId) || string(payload?.turnId);
    updated = latest(updated, ts);
    if (row?.type === 'turn_started') {
      const input = payload?.input;
      activeTurn = turnId;
      hasTurnInput = typeof input === 'string' || Array.isArray(input) || typeof input?.text === 'string';
      const text = flatten(input);
      if (text && !explicitTurns.has(turnId)) messages.push({ role: 'user', ts, text });
      if (turnId && hasTurnInput) explicitTurns.add(turnId);
    } else if (row?.type === 'model_request' && Array.isArray(payload?.messages)) {
      const users = payload.messages.filter((m) => m?.role === 'user' && !hidden(m)).map((m) => ({
        id: string(m.id) || string(m.messageId), text: flatten(m.content),
      })).filter((m) => m.text);
      if (!users.length) continue;
      const hasExplicitInput = explicitTurns.has(turnId) || (hasTurnInput && (!activeTurn || !turnId));
      if (!hasExplicitInput) {
        let replayed = replayedPrefix(previousUsers, users);
        // 窗口截断后可能只留下同文输入；可确认新轮时保留它，没有证据时视作重发。
        const newTurn = turnId && lastRequestTurn && turnId !== lastRequestTurn;
        if (newTurn && replayed === users.length) replayed--;
        for (const m of users.slice(replayed)) {
          if (!seenUserIds.has(m.id)) messages.push({ role: 'user', ts, text: m.text });
        }
      }
      for (const { id } of users) if (id) seenUserIds.add(id);
      lastRequestTurn = turnId;
      previousUsers = users;
    } else if (row?.type === 'model_complete' && !hidden(payload)) {
      // 旧日志的 tool-calls 也可能带可见的回复/进度文字（保持兼容）。
      const text = flatten(payload?.content);
      if (text) messages.push({ role: 'assistant', ts, text });
    }
  }
  messages.sort((a, b) => timeValue(a.ts) - timeValue(b.ts));
  return { messages, updated };
}

const agentUpdated = (meta) => timestamp(meta?.updatedAt) || timestamp(meta?.completedAt);

function transcriptHeader(meta, file) {
  const profileId = string(meta?.profileId);
  const name = path.basename(file, '.jsonl');
  return {
    id: string(meta?.agentId) || (name === 'transcript' ? path.basename(path.dirname(file)) : name),
    source: 'zcode',
    title: string(meta?.description),
    cwd: string(meta?.cwd),
    model: profileId,
    updated: agentUpdated(meta) || timestamp(meta?.createdAt),
    file,
    messages: [],
    meta: { parentSessionId: string(meta?.parentSessionId), profileId },
  };
}

function withTranscript(session, lines) {
  const { messages, updated } = fromTranscriptRows(lines);
  return { ...session, messages, updated: latest(session.updated, updated) };
}

/** 从 metadata 对象 + transcript 事件行组装会话。导出以便单测。 */
export function parseSession(meta, lines, transcriptFile = '') {
  return withTranscript(transcriptHeader(meta, transcriptFile), lines);
}

const DB_COLUMNS = {
  session: ['id', 'title', 'directory', 'parent_id', 'time_created', 'time_updated'],
  message: ['id', 'session_id', 'data'],
  part: ['id', 'message_id', 'session_id', 'time_created', 'data'],
};

// 先按 session_id 筛消息，再按同一会话及消息 ID 关联片段，避免扫描工具消息的片段。
// 只投影经过可见性检查的文本/元数据，不读取 contextSnapshot、推理或工具正文到 JS。
const VISIBLE_PARTS_SQL = `
  SELECT cast(p.id AS TEXT) AS part_id, cast(p.message_id AS TEXT) AS message_id, cast(p.time_created AS TEXT) AS time_created,
    json_extract(p.data,'$.text') AS text, json_extract(m.data,'$.role') AS role,
    cast(json_extract(m.data,'$.time.created') AS TEXT) AS message_time,
    coalesce(json_extract(m.data,'$.modelID'),json_extract(m.data,'$.modelId'),
      json_extract(m.data,'$.model.modelID'),json_extract(m.data,'$.model.id')) AS model
  FROM message m CROSS JOIN part p ON p.session_id = m.session_id AND p.message_id = m.id
  WHERE m.session_id = ?
    AND CASE WHEN json_valid(p.data) THEN
      json_extract(p.data,'$.type') = 'text' AND json_type(p.data,'$.text') = 'text'
      AND coalesce(json_extract(p.data,'$.synthetic'),0) = 0
      AND coalesce(json_extract(p.data,'$.ignored'),0) = 0
      AND coalesce(json_type(p.data,'$.metadata'),'null') IN ('object','null')
      AND coalesce(json_extract(p.data,'$.metadata.visibility'),'') NOT IN ('hidden','model-only')
      AND coalesce(json_extract(p.data,'$.metadata.runtimeMessage'),0) = 0 END
    AND CASE WHEN json_valid(m.data) THEN
      coalesce(json_type(m.data,'$.semantics'),'null') IN ('object','null')
      AND coalesce(json_extract(m.data,'$.semantics.uiVisibility'),'') NOT IN ('hidden','model-only')
      AND (json_extract(m.data,'$.role') = 'user' OR (json_extract(m.data,'$.role') = 'assistant'
        AND json_extract(m.data,'$.finish') IN ('stop','end_turn'))) END`;

function databaseSession(row, file, parts) {
  const visible = [];
  for (const part of parts?.iterate(row.id) || []) {
    const text = visibleText(part.text);
    if (!text || !part.part_id) continue;
    visible.push({ role: part.role, text, ts: timestamp(part.time_created) || timestamp(part.message_time),
      messageId: part.message_id, partId: part.part_id, model: string(part.model) });
  }
  visible.sort((a, b) => timeValue(a.ts) - timeValue(b.ts)
    || (a.partId < b.partId ? -1 : a.partId > b.partId ? 1 : 0));
  return {
    id: row.id,
    source: 'zcode',
    title: string(row.title),
    cwd: string(row.directory),
    model: visible.findLast((m) => m.model)?.model || '',
    updated: latest(timestamp(row.time_updated) || timestamp(row.time_created), visible.at(-1)?.ts || ''),
    file,
    messages: visible.map(({ model, ...message }) => message),
    meta: { parentSessionId: '' },
  };
}

async function listDatabase(file, matches, metadataOnly) {
  const db = await openReadOnly(file);
  try {
    db.exec('PRAGMA trusted_schema = OFF; BEGIN');
    let deleted = '';
    for (const [table, names] of Object.entries(DB_COLUMNS)) {
      const columns = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
      if (!names.every((name) => columns.has(name))) throw new Error(`不兼容的 ${table} 表结构`);
      if (table === 'session' && columns.has('time_deleted')) deleted = 'AND time_deleted IS NULL';
    }
    const rows = db.prepare(`SELECT cast(id AS TEXT) AS id, title, directory,
      cast(time_created AS TEXT) AS time_created, cast(time_updated AS TEXT) AS time_updated FROM session
      WHERE parent_id IS NULL ${deleted} ORDER BY id`).all().filter((row) => row.id);
    const parts = metadataOnly ? null : db.prepare(VISIBLE_PARTS_SQL);
    const sessions = [];
    for (const row of rows) {
      if (!matches(row.id, string(row.directory))) continue;
      const session = databaseSession(row, file, parts);
      if (metadataOnly || session.messages.length) sessions.push(session);
    }
    return { sessions, ids: new Set(rows.map((row) => row.id)) };
  } finally {
    db.close();
  }
}

function cliRoot() {
  // 统一 HOME 覆盖优先，确保便携模式及测试不会意外读取真实 ZCode 数据。
  const override = process.env.SESSION_LENS_HOME ? '' : process.env.ZCODE_HOME;
  if (!override) return path.resolve(home(), '.zcode', 'cli');
  if (/^~(?:[\\/]|$)/.test(override)) return path.resolve(home(), override.slice(2).replace(/^[\\/]+/, ''), 'cli');
  return path.resolve(override, 'cli');
}

export async function list({ ids = [], cwd, warn, metadataOnly = false } = {}) {
  const matches = (id, directory) => (!ids.length || ids.some((want) => sessionIdMatches(id, want, 'zcode')))
    && cwdMatches(directory, cwd);
  const cli = cliRoot();
  const dbFile = path.join(cli, 'db', 'db.sqlite');
  let out = [], seen = new Set(), dbError;
  try {
    const stat = fs.statSync(dbFile, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw new Error('数据库路径不是文件');
    if (stat) ({ sessions: out, ids: seen } = await listDatabase(dbFile, matches, metadataOnly));
  } catch (e) {
    dbError = new Error(`ZCode SQLite 读取失败：${e.message}`);
  }

  const root = path.join(cli, 'agents');
  for (const sess of listDirs(root).sort()) {
    const sessDir = path.join(root, sess);
    for (const agent of listDirs(sessDir).sort()) {
      const agentDir = path.join(sessDir, agent);
      const file = path.join(agentDir, 'transcript.jsonl');
      let meta;
      try { meta = JSON.parse(readFileSafe(path.join(agentDir, 'metadata.json'))?.trim()); } catch { /* 无可用元数据 */ }
      const header = transcriptHeader(meta, file);
      if (seen.has(header.id) || !matches(header.id, header.cwd)) continue;
      header.meta.parentSessionId ||= sess;
      if (metadataOnly) {
        try {
          const stat = fs.statSync(file);
          if (!stat.isFile()) continue;
          header.updated = agentUpdated(meta) || timestamp(stat.mtimeMs) || header.updated;
        } catch { continue; }
        out.push(header);
      } else {
        const content = readFileSafe(file);
        if (!content) continue;
        const session = withTranscript(header, parseJsonl(content));
        if (!session.messages.length) continue;
        out.push(session);
      }
      seen.add(header.id);
    }
  }
  if (dbError) {
    if (!out.length) throw dbError;
    warn?.(dbError.message);
  }
  return out;
}
