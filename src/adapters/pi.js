/** Pi — standalone session JSONL, either directly in sessionDir or one workspace level below. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseJsonl, flattenContent } from '../core.js';
import { readFileSafe, home, toIso } from '../fsutil.js';

function activeBranch(entries) {
  // Older transcripts without parent links are linear.
  if (!entries.some((row) => 'parentId' in row)) return entries;
  const byId = new Map();
  for (const row of entries) {
    if (typeof row.id !== 'string' || !row.id || byId.has(row.id)) return [];
    byId.set(row.id, row);
  }
  const branch = [];
  for (let id = entries.at(-1).id; id != null;) {
    const row = byId.get(id);
    if (!row) return []; // Missing ancestor or cycle: do not include abandoned branches.
    byId.delete(id);
    branch.push(row);
    id = row.parentId;
  }
  return branch.reverse();
}

function timeValue(ts) {
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : -Infinity;
}

function entryTime(outer, inner) {
  // Pi records an assistant message's completion time on the entry, request start in the message.
  if (typeof outer === 'string') {
    const iso = outer.replace(/^(\d{4}-\d\d-\d\dT\d\d)-(\d\d)-(\d\d)/, '$1:$2:$3');
    if (Number.isFinite(Date.parse(iso))) return iso;
  }
  return typeof inner === 'number' ? toIso(inner) : '';
}

/** 从 JSONL 内容解析一个 Pi 会话。 */
export function parse(content, file) {
  const lines = parseJsonl(content);
  const hasHeader = lines[0]?.type === 'session';
  return fromEntries(hasHeader ? lines[0] : {}, hasHeader ? lines.slice(1) : lines, file);
}

function fromEntries(head, entries, file) {
  const branch = activeBranch(entries);
  const messages = [];
  let lastTs = entryTime(head.timestamp);
  let model = '';
  let assistantModel = '';
  let title = '';
  for (const l of branch) {
    if (l.type === 'session_info' && typeof l.name === 'string' && l.name.trim()) title = l.name.trim();
    if (l.type === 'model_change' && typeof l.modelId === 'string' && l.modelId) {
      model = [l.provider, l.modelId].filter(Boolean).join('/');
    }
    if (l.type !== 'message' || !l.message) continue;
    const m = l.message;
    if (m.role === 'assistant' && typeof m.model === 'string' && m.model) {
      assistantModel = [m.provider, m.model].filter(Boolean).join('/');
    }
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    const text = flattenContent(m.content);
    if (!text.trim()) continue;
    const ts = entryTime(l.timestamp, m.timestamp);
    if (timeValue(ts) > timeValue(lastTs)) lastTs = ts;
    messages.push({ role: m.role, ts, text });
  }
  messages.sort((a, b) => timeValue(a.ts) - timeValue(b.ts));
  return {
    id: head.id || path.basename(file || '', '.jsonl'),
    source: 'pi',
    title: title || messages.find((m) => m.role === 'user')?.text.slice(0, 60).replace(/\s+/g, ' ').trim() || head.id || '',
    cwd: head.cwd || '',
    model: model || assistantModel,
    updated: lastTs,
    file: file || '',
    messages,
    meta: {},
  };
}

function realpath(file) {
  try { return fs.realpathSync.native(file); } catch { return ''; }
}

function within(root, file) {
  const relative = path.relative(root, file);
  return !path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..';
}

function sessionRoot(h, expand, resolveAllowed, isolated) {
  const { PI_CODING_AGENT_SESSION_DIR: sessions, PI_CODING_AGENT_DIR: agentDir } = process.env;
  if (!isolated && sessions?.trim()) return resolveAllowed(expand(sessions));
  const agent = expand(!isolated && agentDir?.trim() ? agentDir : path.join(h, '.pi', 'agent'));
  const settingsFile = resolveAllowed(path.join(agent, 'settings.json'));
  if (settingsFile) {
    try {
      const sessionDir = JSON.parse(readFileSafe(settingsFile)?.trim()).sessionDir;
      if (typeof sessionDir === 'string' && sessionDir.trim()) {
        const configured = resolveAllowed(expand(sessionDir));
        if (configured || !isolated) return configured;
      }
    } catch { /* Missing or invalid settings: use the agent default. */ }
  }
  return resolveAllowed(path.join(agent, 'sessions'));
}

function* nativeFiles(dir, isPrivate, workspaceLevel = false) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    if (isPrivate(file)) continue;
    if (entry.isDirectory() && !workspaceLevel) yield* nativeFiles(file, isPrivate, true);
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) yield file;
  }
}

export async function list() {
  const h = path.resolve(home());
  const isolated = Boolean(process.env.SESSION_LENS_HOME);
  const isolatedRoot = isolated ? realpath(h) : '';
  if (isolated && !isolatedRoot) return [];
  const expand = (dir) => path.resolve(dir.trim().replace(/^~(?=$|[\\/])/, () => h));
  const privateRoots = [path.join(h, '.t3'), path.join(os.homedir(), '.t3'),
    process.env.SESSION_LENS_T3CODE_HOME, process.env.WORK_REPORT_T3CODE_HOME]
    .filter((dir) => dir?.trim()).map(expand).flatMap((dir) => [dir, realpath(dir)].filter(Boolean));
  const isPrivate = (file) => privateRoots.some((dir) => within(dir, file));
  const resolveAllowed = (file) => {
    if (isPrivate(file) || (isolated && !within(h, file) && !within(isolatedRoot, file))) return '';
    const actual = realpath(file);
    return actual && !isPrivate(actual) && (!isolated || within(isolatedRoot, actual)) ? actual : '';
  };
  const root = sessionRoot(h, expand, resolveAllowed, isolated);
  if (!root) return [];
  const out = [];
  for (const file of nativeFiles(root, isPrivate)) {
    const content = readFileSafe(file);
    if (!content) continue;
    // A native Pi file starts with a session header, not another tool's JSONL.
    try {
      const [head, ...entries] = parseJsonl(content);
      if (head?.type === 'session' && typeof head.id === 'string' && head.id) out.push(fromEntries(head, entries, file));
    } catch { /* 忽略损坏文件 */ }
  }
  return out;
}
