/** Antigravity — 关联 SQLite 会话索引和本地 JSONL 转录，不读取旧 .pb。 */
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { byUpdatedDesc, cwdMatches, sessionIdMatches } from '../core.js';
import { fileExists, home } from '../fsutil.js';
import { openReadOnly } from '../sqlite.js';

const INDEX = 'conversation_summaries.db';
const LOGS = '.system_generated/logs';
const UUID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const IGNORE_AFTER_REPLY = new Set(['CHECKPOINT', 'SYSTEM_MESSAGE']);
const str = (s) => typeof s === 'string' ? s : '';
const time = (s) => {
  const ms = Date.parse(s);
  return Number.isFinite(ms) && !/^000[01]-/.test(s) ? ms : -Infinity;
};

function dataRoot() {
  const { SESSION_LENS_HOME, SESSION_LENS_ANTIGRAVITY_HOME, WORK_REPORT_ANTIGRAVITY_HOME } = process.env;
  const override = !SESSION_LENS_HOME && (SESSION_LENS_ANTIGRAVITY_HOME || WORK_REPORT_ANTIGRAVITY_HOME);
  const root = override ? override.replace(/^~(?=$|[\\/])/, () => home()) : path.join(home(), '.gemini', 'antigravity');
  return { root: path.resolve(root), configured: Boolean(override) };
}

export function workspacePath(uri) {
  if (typeof uri !== 'string' || !/^file:\/\//i.test(uri) || /[\x00-\x1f?#]/.test(uri)) return '';
  try {
    const url = new URL(uri);
    if (url.hostname && url.hostname !== 'localhost') return '';
    const decoded = decodeURIComponent(url.pathname).replace(/\\/g, '/');
    if (!decoded.startsWith('/') || decoded.startsWith('//') || /[\x00-\x1f]/.test(decoded)) return '';
    return /^\/[a-z]:\//i.test(decoded) ? decoded.slice(1) : decoded;
  } catch { return ''; }
}

function workspaces(raw) {
  try {
    const uris = JSON.parse(raw);
    return Array.isArray(uris) ? [...new Set(uris.map(workspacePath).filter(Boolean))] : [];
  } catch { return []; }
}

function transcriptFile(root, id) {
  const canonicalRoot = fs.realpathSync.native(root);
  for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
    const file = path.join(canonicalRoot, 'brain', id, LOGS, name);
    // 不让链接把另一个会话的内容归到当前 ID。
    try {
      const actual = fs.realpathSync.native(file);
      if (!path.relative(file, actual) && fs.statSync(actual).isFile()) return actual;
    } catch (e) {
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
    }
  }
  return '';
}

async function readTranscript(file, stepCount) {
  const input = fs.createReadStream(file, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  const steps = new Map();
  let damaged = false;
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      let row;
      try { if (line.length <= 10_000_000) row = JSON.parse(line); } catch { /* 损坏行不终止整个来源 */ }
      if (!Number.isSafeInteger(row?.step_index) || row.step_index < 0 || !str(row.type) || !str(row.source) || !str(row.status)) {
        damaged = true;
        continue;
      }
      const ts = str(row.created_at);
      const validTime = time(ts) !== -Infinity;
      if (!validTime) damaged = true;
      const text = str(row.content);
      let role;
      if (validTime && text.trim() && !(row.hideFromUser || row.synthetic || row.ignored)) {
        if (row.type === 'USER_INPUT' && row.source === 'USER_EXPLICIT') role = 'user';
        else if (row.type === 'PLANNER_RESPONSE' && row.source === 'MODEL' && row.status === 'DONE' && !row.tool_calls?.length && !row.error) role = 'assistant';
      }
      const truncated = Array.isArray(row.truncated_fields) && row.truncated_fields.includes('content');
      steps.set(row.step_index, { index: row.step_index, kind: row.type, ts, model: str(row.model), truncated,
        message: role ? { role, ts, text, ...(truncated ? { truncated: true } : {}) } : null });
    }
  } finally { lines.close(); input.destroy(); }

  const ordered = [...steps.values()].sort((a, b) => a.index - b.index);
  const messages = [];
  let turn = null;
  let latest = '';
  let model = '';
  let partial = damaged || !ordered.length || ordered.some((s, i) => s.index !== i) || stepCount > ordered.length;
  const finish = (expectedEnd) => {
    if (turn?.explicit && turn.reply && !damaged && !turn.gap && turn.last === expectedEnd) messages.push(turn.reply);
    if (turn && turn.last !== expectedEnd) partial = true;
  };
  for (const s of ordered) {
    if (time(s.ts) > time(latest)) latest = s.ts;
    if (s.model) model = s.model;
    if (s.truncated) partial = true;
    if (s.kind === 'USER_INPUT') {
      finish(s.index - 1);
      const explicit = s.message?.role === 'user';
      turn = { explicit, gap: false, last: s.index, reply: null };
      if (explicit) messages.push(s.message);
    } else if (turn) {
      if (s.index !== turn.last + 1) turn.gap = true;
      turn.last = s.index;
      if (!IGNORE_AFTER_REPLY.has(s.kind)) turn.reply = s.message?.role === 'assistant' ? s.message : null;
    }
  }
  if (ordered.length) finish(Math.max(ordered.at(-1).index, stepCount - 1));
  return { messages: messages.sort((a, b) => time(a.ts) - time(b.ts)), latest, model, partial };
}

export async function list({ ids = [], cwd, warn, required = false } = {}) {
  const { root, configured } = dataRoot();
  const index = path.join(root, INDEX);
  if (!fileExists(index)) {
    if (required || configured) warn?.(`未找到 Antigravity 会话索引: ${index}`);
    return [];
  }
  const db = await openReadOnly(index);
  let rows;
  try {
    db.exec('PRAGMA trusted_schema = OFF');
    const fields = ['conversation_id', 'title', 'workspace_uris', 'last_modified_time', 'step_count', 'parent_conversation_id', 'nesting_depth'];
    const columns = new Set(db.prepare('PRAGMA table_info(conversation_summaries)').all().map((r) => r.name));
    if (!fields.every((field) => columns.has(field))) throw new Error('不兼容的 conversation_summaries 表结构');
    rows = db.prepare(`SELECT ${fields.join(', ')} FROM conversation_summaries
      WHERE coalesce(parent_conversation_id, '') = '' AND coalesce(nesting_depth, 0) = 0`).all();
  } catch (e) {
    throw new Error(`Antigravity 索引读取失败: ${e.message}`);
  } finally { db.close(); }

  let missing = 0, partial = 0, unreadable = 0, invalidIds = 0;
  const out = [];
  for (const row of rows) {
    const id = str(row.conversation_id);
    if (!UUID.test(id)) { invalidIds++; continue; }
    if (ids.length && !ids.some((want) => sessionIdMatches(id, want, 'antigravity'))) continue;
    const cwds = workspaces(row.workspace_uris);
    if (cwd && !cwds.some((dir) => cwdMatches(dir, cwd))) continue;
    try {
      const file = transcriptFile(root, id);
      if (!file) { missing++; continue; }
      const { messages, latest, model, partial: incomplete } = await readTranscript(file, Number(row.step_count) || 0);
      if (incomplete || path.basename(file) !== 'transcript_full.jsonl') partial++;
      const updated = time(row.last_modified_time) > time(latest) ? row.last_modified_time : latest;
      out.push({ id, source: 'antigravity', title: str(row.title), cwd: cwds[0] || '', cwds,
        model, updated, file, messages, meta: {} });
    } catch { unreadable++; }
  }
  if (invalidIds) warn?.(`跳过 ${invalidIds} 个 Antigravity 无效会话 ID`);
  if (missing) warn?.(`${missing} 个 Antigravity 会话缺少本地 JSONL 转录（旧 .pb 不支持）`);
  if (partial) warn?.(`${partial} 个 Antigravity 转录为简版、已截断或含不完整步骤`);
  if (unreadable) warn?.(`${unreadable} 个 Antigravity 转录无法读取`);
  return out.sort(byUpdatedDesc);
}
