/** T3 Code — 只读查询 userdata/statev2.sqlite 的会话投影。 */
import path from 'node:path';
import { byUpdatedDesc, cwdMatches, sessionIdMatches } from '../core.js';
import { fileExists, home } from '../fsutil.js';
import { openReadOnly } from '../sqlite.js';

const PREFIX = 'orchestration_v2_projection_';
const PROJECTS = 'projection_projects';
const THREADS = PREFIX + 'threads';
const RUNS = PREFIX + 'runs';
const MESSAGES = PREFIX + 'messages';
const TURN_ITEMS = PREFIX + 'turn_items';
const SUBAGENTS = PREFIX + 'subagents';
const BENIGN_TRAILING = new Set(['checkpoint', 'system_notice', 'notification']);
const MAX_JSON = 10_000_000;

const str = (s) => typeof s === 'string' ? s : '';
const time = (s) => {
  const value = Date.parse(s);
  return Number.isFinite(value) ? value : -Infinity;
};
const timestamp = (s) => time(s) === -Infinity ? '' : str(s);

function dbLocation() {
  const fallback = path.join(home(), '.t3/userdata/statev2.sqlite');
  if (process.env.SESSION_LENS_HOME) return { file: fallback, configured: false };
  const db = process.env.SESSION_LENS_T3CODE_DB;
  const root = process.env.SESSION_LENS_T3CODE_HOME || process.env.WORK_REPORT_T3CODE_HOME;
  const expand = (s) => path.resolve(s.replace(/^~(?=$|[\\/])/, () => home()));
  if (db) return { file: expand(db), configured: true };
  if (root) return { file: path.join(expand(root), 'userdata/statev2.sqlite'), configured: true };
  return { file: fallback, configured: false };
}

function objectJson(value) {
  try {
    const doc = JSON.parse(value);
    return doc && typeof doc === 'object' && !Array.isArray(doc) ? doc : null;
  } catch { return null; }
}

function columns(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name));
}

function hasColumns(found, names) {
  return names.every((name) => found.has(name));
}

function requireColumns(db, table, names) {
  if (!hasColumns(columns(db, table), names)) throw new Error(`不兼容的 ${table} 表结构`);
}

function readMessages(rows, runs, turnItems, warnings) {
  const blockedAfter = new Map();
  const itemByMessage = new Map();
  for (const row of turnItems) {
    if (!Number.isInteger(row.ordinal) || !row.run_id) continue;
    if (row.message_id) itemByMessage.set(row.message_id, row);
    if (!BENIGN_TRAILING.has(row.type)) blockedAfter.set(row.run_id, Math.max(blockedAfter.get(row.run_id) ?? -Infinity, row.ordinal));
  }
  const messages = [];
  const finalByRun = new Map();
  for (const row of rows) {
    const run = runs.get(row.run_id);
    if (run === 'rolled_back' || row.streaming) continue;
    const payload = objectJson(row.payload_json);
    if (!payload) { warnings.invalid++; continue; }
    const text = str(payload.text);
    if (!text.trim() || payload.streaming || payload.notification) continue;
    const ts = timestamp(row.created_at || payload.createdAt);
    if (!ts) { warnings.time++; continue; }
    const message = { role: row.role, ts, text };
    if (row.role === 'user' && payload.createdBy === 'user') messages.push(message);
    else if (row.role === 'assistant' && run === 'completed') {
      const item = itemByMessage.get(row.message_id);
      const ordinal = item?.run_id === row.run_id ? item.ordinal : undefined;
      const last = finalByRun.get(row.run_id);
      // 有轮次项时按投影顺序；早期投影只保留了消息时间。
      if (!last || (ordinal != null && last.ordinal != null ? ordinal >= last.ordinal : time(ts) >= time(last.message.ts))) {
        finalByRun.set(row.run_id, { message, ordinal, status: ordinal != null ? item?.status : undefined });
      }
    }
  }
  for (const [runId, { message, ordinal, status }] of finalByRun) {
    if (status && status !== 'completed') continue;
    if (ordinal != null && (blockedAfter.get(runId) ?? -Infinity) > ordinal) continue;
    messages.push(message);
  }
  return messages.sort((a, b) => time(a.ts) - time(b.ts));
}

export async function list({ ids = [], cwd, warn, required = false, metadataOnly = false } = {}) {
  const { file, configured } = dbLocation();
  if (!fileExists(file)) {
    if (required || configured) warn?.(`未找到 T3 Code 数据库: ${file}`);
    return [];
  }
  const db = await openReadOnly(file);
  const warnings = { invalid: 0, time: 0 };
  try {
    db.exec('PRAGMA trusted_schema = OFF; BEGIN');
    requireColumns(db, PROJECTS, ['project_id', 'workspace_root']);
    requireColumns(db, THREADS, ['thread_id', 'project_id', 'title', 'created_at', 'updated_at', 'deleted_at', 'payload_json']);
    if (!metadataOnly) {
      requireColumns(db, RUNS, ['run_id', 'thread_id', 'status']);
      requireColumns(db, MESSAGES, ['message_id', 'thread_id', 'run_id', 'role', 'streaming', 'created_at', 'payload_json']);
    }
    const childIds = hasColumns(columns(db, SUBAGENTS), ['child_thread_id'])
      ? new Set(db.prepare(`SELECT child_thread_id FROM ${SUBAGENTS} WHERE child_thread_id IS NOT NULL`).all().map((r) => r.child_thread_id)) : new Set();
    const threads = db.prepare(`SELECT t.thread_id, t.title, t.created_at, t.updated_at, p.workspace_root,
        CASE WHEN length(t.payload_json) <= ${MAX_JSON} THEN t.payload_json END AS payload_json
      FROM ${THREADS} t LEFT JOIN ${PROJECTS} p ON p.project_id = t.project_id
      WHERE t.deleted_at IS NULL ORDER BY t.updated_at DESC, t.thread_id`).all();
    const runsByThread = metadataOnly ? null : db.prepare(`SELECT run_id, status FROM ${RUNS} WHERE thread_id = ?`);
    const messagesByThread = metadataOnly ? null : db.prepare(`SELECT message_id, run_id, role, streaming, created_at,
        CASE WHEN length(payload_json) <= ${MAX_JSON} THEN payload_json END AS payload_json
      FROM ${MESSAGES} WHERE thread_id = ? AND role IN ('user','assistant') ORDER BY created_at, message_id`);
    const itemsByThread = !metadataOnly && hasColumns(columns(db, TURN_ITEMS), ['thread_id', 'run_id', 'ordinal', 'type', 'status', 'payload_json'])
      ? db.prepare(`SELECT run_id, ordinal, type, status,
          CASE WHEN length(payload_json) <= ${MAX_JSON} AND json_valid(payload_json)
          THEN json_extract(payload_json, '$.messageId') END AS message_id
        FROM ${TURN_ITEMS} WHERE thread_id = ? ORDER BY ordinal`) : null;

    const out = [];
    for (const row of threads) {
      const id = str(row.thread_id);
      if (!id || childIds.has(id) || (ids.length && !ids.some((want) => sessionIdMatches(id, want, 't3code')))) continue;
      const payload = objectJson(row.payload_json);
      if (!payload) { warnings.invalid++; continue; }
      if (payload.parentThreadId || payload.relationshipToParent || payload.lineage?.parentThreadId
        || payload.lineage?.parent_thread_id || payload.lineage?.relationshipToParent) continue;
      const cwds = [...new Set([payload.worktreePath, row.workspace_root].map((v) => str(v).trim()).filter(Boolean))];
      if (cwd && !cwds.some((dir) => cwdMatches(dir, cwd))) continue;
      const messages = metadataOnly ? [] : readMessages(messagesByThread.all(id),
        new Map(runsByThread.all(id).map((r) => [r.run_id, r.status])), itemsByThread?.all(id) || [], warnings);
      const last = messages.at(-1)?.ts || '';
      const updated = timestamp(row.updated_at) || timestamp(row.created_at);
      out.push({ id, source: 't3code', title: str(row.title), cwd: cwds[0] || '', cwds,
        model: str(payload.modelSelection?.model), updated: time(last) > time(updated) ? last : updated,
        file, messages, meta: {} });
    }
    if (warnings.invalid) warn?.(`跳过 ${warnings.invalid} 条过大或损坏的 T3 Code 记录`);
    if (warnings.time) warn?.(`跳过 ${warnings.time} 条无法读取消息时间的 T3 Code 记录`);
    return out.sort(byUpdatedDesc);
  } catch (e) {
    throw new Error(`T3 Code SQLite 读取失败: ${e.message}`);
  } finally { db.close(); }
}
