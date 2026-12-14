/** Codex CLI — $CODEX_HOME (default ~/.codex), including archived_sessions. */
import fs from 'node:fs';
import path from 'node:path';
import { parseJsonl, flattenContent, stripGovernanceBoilerplate } from '../core.js';
import { walkFiles, readFileSafe, home, toIso } from '../fsutil.js';

const injectedTag = /^<(recommended_plugins|skills_instructions|environment_context|permissions|user_instructions|turn_context|app_context|collaboration_mode|apps_instructions|plugins_instructions|turn_aborted)(?=[\s/>])/i;
const projectInstructions = /^# AGENTS\.md instructions for [^\n]+\n[\s\S]*?<INSTRUCTIONS>/i;
const firstString = (...values) => values.find((value) => typeof value === 'string' && value.trim()) || '';

function messageText(content, role) {
  const parts = Array.isArray(content) ? content : [content];
  const text = parts.map((part) => part?.type === 'Text' ? flattenContent({ ...part, type: 'text' }) : flattenContent(part))
    .map((part) => role === 'assistant' ? part.replace(/^\s*<thinking(?=[\s>])[^>]*>[\s\S]*?(?:<\/thinking\s*>|$)/i, '') : part)
    .filter((part) => part.trim() && !injectedTag.test(part.trimStart()) && !projectInstructions.test(part.trimStart()))
    .join('\n');
  return role === 'user' ? stripGovernanceBoilerplate(text) : text;
}

function timeValue(ts) {
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : -Infinity;
}

function timestamp(...values) {
  for (const value of values) {
    const ts = typeof value === 'number' ? toIso(value) : value;
    if (typeof ts === 'string' && Number.isFinite(Date.parse(ts))) return ts;
  }
  return '';
}

function mergeMessages(raw, completed) {
  // Raw responses carry the original message. Completed items can mirror them or be the only copy.
  const idKey = ({ id, role }) => `${role}:${id}`;
  // Raw user content inserts separators between blocks; compare without duplicate newlines.
  const textKey = ({ turn, role, phase, text }) => JSON.stringify([
    turn, role, phase, role === 'user' ? text.trim().replace(/(?:\r?\n)+/g, '\n') : text.trim(),
  ]);
  const rawById = new Map(raw.filter((msg) => msg.id).map((msg) => [idKey(msg), msg]));
  const matched = new Set();
  const unmatched = completed.filter((msg) => {
    const mirror = msg.id && rawById.get(idKey(msg));
    if (!mirror) return true;
    matched.add(mirror);
    return false;
  });
  const counts = new Map();
  for (const msg of raw) {
    if (!msg.turn || matched.has(msg)) continue;
    const key = textKey(msg);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  for (const msg of unmatched) {
    const key = textKey(msg);
    const count = msg.turn && counts.get(key);
    if (count) counts.set(key, count - 1);
    else raw.push(msg);
  }
  return raw.sort((a, b) => timeValue(a.ts) - timeValue(b.ts) || a.order - b.order)
    .map(({ role, ts, text }) => ({ role, ts, text }));
}

/** 从 JSONL 内容解析一个 Codex 会话。 */
export function parse(content, file) {
  const lines = parseJsonl(content);
  const meta = lines.find((l) => l.type === 'session_meta')?.payload || {};
  let model = firstString(meta.model);
  let updated = timestamp(meta.timestamp);
  let turn = '';
  const raw = [];
  const completed = [];
  for (const [order, l] of lines.entries()) {
    const p = l.payload || {};
    const ts = timestamp(l.timestamp, p.timestamp);
    if (timeValue(ts) > timeValue(updated)) updated = ts;
    if (l.type === 'turn_context' || (l.type === 'event_msg' && p.type === 'task_started')) {
      turn = firstString(p.turn_id, turn);
    }
    if (l.type === 'turn_context') model = firstString(p.model, model);
    if (l.type === 'event_msg' && p.type === 'thread_settings_applied') {
      model = firstString(p.thread_settings?.model, model);
    }
    const isRaw = l.type === 'response_item' && p.type === 'message';
    const item = l.type === 'event_msg' && p.type === 'item_completed' ? p.item : undefined;
    const role = isRaw ? p.role : item?.type === 'UserMessage' ? 'user' : item?.type === 'AgentMessage' ? 'assistant' : '';
    if (role !== 'user' && role !== 'assistant') continue;
    const msg = isRaw ? p : item;
    const text = messageText(msg.content, role);
    if (!text.trim()) continue;
    (isRaw ? raw : completed).push({ role, text, ts, order, id: firstString(msg.id), phase: firstString(msg.phase), turn: firstString(p.turn_id, turn) });
  }
  const provider = firstString(meta.model_provider);
  return {
    id: firstString(meta.id) || path.basename(file || '', '.jsonl'),
    source: 'codex',
    title: firstString(meta.originator, meta.source) || 'codex session',
    cwd: firstString(meta.cwd),
    model: model && provider ? `${model} (${provider})` : model || provider,
    updated,
    file: file || '',
    messages: mergeMessages(raw, completed),
    meta: { cliVersion: firstString(meta.cli_version), originator: firstString(meta.originator) },
  };
}

function sessionFiles(root, maxDepth, isolatedHome) {
  if (isolatedHome) {
    try {
      root = fs.realpathSync.native(root);
      const relative = path.relative(fs.realpathSync.native(isolatedHome), root);
      if (path.isAbsolute(relative) || relative.split(path.sep)[0] === '..') return [];
    } catch { return []; }
  }
  return walkFiles(root, { maxDepth }).filter((f) => f.endsWith('.jsonl'));
}

export async function list() {
  const h = home();
  const isolatedHome = process.env.SESSION_LENS_HOME ? h : '';
  const override = !isolatedHome && process.env.CODEX_HOME?.trim();
  const root = path.resolve((override || path.join(h, '.codex')).replace(/^~(?=$|[\\/])/, () => h));
  const files = [
    ...sessionFiles(path.join(root, 'sessions'), 4, isolatedHome),
    ...sessionFiles(path.join(root, 'archived_sessions'), 1, isolatedHome),
  ];
  const sessions = new Map();
  for (const file of files) {
    const content = readFileSafe(file);
    if (!content) continue;
    try {
      const session = parse(content, file);
      const prior = sessions.get(session.id);
      // Active is visited first and wins when an archived copy has the same timestamp.
      if (!prior || timeValue(session.updated) > timeValue(prior.updated)) sessions.set(session.id, session);
    } catch { /* 忽略损坏文件 */ }
  }
  return [...sessions.values()];
}
