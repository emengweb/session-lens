/** AionUi — 主库 aionui-backend.db 与同一数据目录下的 aionrs 状态。 */
import fs from 'node:fs';
import path from 'node:path';
import { cwdMatches, flattenContent, sessionIdMatches, stripGovernanceBoilerplate } from '../core.js';
import { home, listDirs, readFileSafe, toIso } from '../fsutil.js';
import { openReadOnly } from '../sqlite.js';

const DB_FILE = 'aionui-backend.db';
const STATE_DIR = 'aionrs-sessions/sessions';
const string = (value) => typeof value === 'string' ? value : '';
const teamRole = (role) => role === 'lead' || role === 'teammate' ? role : '';

function dataRoot() {
  const { SESSION_LENS_AIONUI_HOME: override, SESSION_LENS_HOME: isolated, APPDATA, XDG_CONFIG_HOME } = process.env;
  if (!isolated && override) return path.resolve(override);
  const legacy = path.join(home(), 'AppData/Roaming/AionUi/aionui');
  let preferred = legacy;
  if (process.platform === 'win32' && !isolated && APPDATA) preferred = path.join(APPDATA, 'AionUi/aionui');
  else if (process.platform === 'darwin') preferred = path.join(home(), 'Library/Application Support/AionUi/aionui');
  else if (process.platform === 'linux') preferred = path.join((!isolated && XDG_CONFIG_HOME) || path.join(home(), '.config'), 'AionUi/aionui');
  // 兼容旧路径，但一次只选一处安装目录，不能把另一处的 state 或配置并入。
  return [preferred, legacy].find((dir) => fs.existsSync(path.join(dir, DB_FILE))
    || fs.existsSync(path.join(dir, STATE_DIR))) || preferred;
}

function stateDoc(content) {
  try {
    const doc = JSON.parse(content);
    return doc && typeof doc === 'object' && !Array.isArray(doc) ? doc : null;
  } catch { return null; }
}

function stateText(content) {
  if (Array.isArray(content)) return content.map(stateText).filter(Boolean).join('\n');
  return content?.hidden ? '' : flattenContent(content);
}

function stateMessages(raw) {
  const messages = [];
  for (const m of Array.isArray(raw) ? raw : []) {
    if ((m?.role !== 'user' && m?.role !== 'assistant') || m.hidden) continue;
    const text = stripGovernanceBoilerplate(stateText(m.content));
    if (text.trim()) messages.push({ role: m.role, ts: toIso(m.timestamp), text });
  }
  return messages;
}

function stateSession(doc, file, metadataOnly) {
  return {
    id: string(doc.id) || path.basename(path.dirname(file || '')),
    source: 'aionui',
    title: string(doc.title),
    cwd: string(doc.cwd),
    model: string(doc.model),
    updated: toIso(doc.updated_at || doc.updated),
    file: file || '',
    messages: metadataOnly ? [] : stateMessages(doc.messages),
    meta: { provider: string(doc.provider) },
  };
}

/** 解析独立的 aionrs state.json。 */
export function parse(content, file) {
  const doc = stateDoc(content);
  return doc ? stateSession(doc, file, false) : null;
}

function readState(file, id) {
  if (!file) return null;
  const doc = stateDoc(readFileSafe(file));
  // 消重和联接都要求 state 的有效 ID 与它所在的会话目录一致。
  return doc && (doc.id == null || doc.id === '' || doc.id === id) ? doc : null;
}

function teamBlocks(text) {
  const blocks = [];
  for (const section of text.replace(/\r\n/g, '\n').split(/(?=^## )/m)) {
    const heading = /^## (Your Identity|Your Team|New Messages|Current Task Board Summary)[ \t]*\n/.exec(section);
    if (!heading) continue;
    let body = section.slice(heading[0].length).split(/\n[ \t]*\nYou are /, 1)[0].trimEnd();
    // 身份和团队只恢复已知标签，不把前后模型提示当作可见文本。
    if (heading[1] === 'Your Identity') body = body.split('\n').filter((s) => /^(?:Name|Role): /.test(s)).join('\n');
    else if (heading[1] === 'Your Team') body = body.split('\n').filter((s) => /^Team: /.test(s)).join('\n');
    if (body) blocks.push(`## ${heading[1]}\n${body}`);
  }
  return blocks;
}

function addTeamContext(session, raw) {
  const context = stateMessages(raw).filter((m) => m.role === 'user')
    .map((message) => ({
      message, blocks: teamBlocks(message.text),
      identity: /(?:^|\n)You are \*\*([^*\n]+)\*\* \(role: (lead|teammate)\)/.exec(message.text),
    })).filter(({ blocks }) => blocks.length);
  const isTeam = session.meta.role || context.some(({ blocks, identity }) => identity
    || blocks.some((block) => block.startsWith('## Your Identity\n') && /^Role: (?:lead|teammate)$/m.test(block)));
  if (!context.length || !isTeam) return;
  const time = (m) => Date.parse(m.ts) || 0;
  const visible = new Map();
  for (const m of session.messages) for (const block of teamBlocks(m.text)) visible.set(block, time(m));
  const extra = [];
  for (const { message, blocks, identity } of context) {
    for (const block of blocks) {
      if (block.startsWith('## Your Identity\n')) {
        session.meta.name ||= block.match(/^Name: (.+)$/m)?.[1] || '';
        session.meta.role ||= teamRole(block.match(/^Role: (.+)$/m)?.[1]);
      } else if (block.startsWith('## Your Team\n')) session.meta.team ||= block.match(/^Team: (.+)$/m)?.[1] || '';
    }
    session.meta.name ||= identity?.[1] || '';
    session.meta.role ||= identity?.[2] || '';
    const text = blocks.filter((block) => !(visible.get(block) >= time(message))).join('\n\n');
    if (text) extra.push({ ...message, text });
  }
  if (extra.length) session.messages = [...session.messages, ...extra].sort((a, b) => time(a) - time(b));
}

// SQL 只选已确认的字段，不把 extra 中的 MCP/规则或其他配置带出数据库。
const jsonText = (column, key) => `CASE WHEN json_valid(${column}) THEN
  CASE WHEN json_type(${column}, '$.${key}') = 'text' THEN json_extract(${column}, '$.${key}') END END`;
const SESSION_SQL = `SELECT id, type, name, created_at, updated_at,
  ${jsonText('extra', 'workspace')} AS cwd,
  COALESCE(NULLIF(${jsonText('model', 'use_model')}, ''), NULLIF(${jsonText('model', 'model')}, ''),
    ${jsonText('extra', 'current_model_id')}) AS model,
  COALESCE(NULLIF(${jsonText('model', 'provider_id')}, ''), ${jsonText('extra', 'provider_id')}) AS provider,
  ${jsonText('extra', 'role')} AS role FROM conversations ORDER BY updated_at DESC, id`;
const MESSAGE_SQL = `SELECT position, created_at, ${jsonText('content', 'content')} AS text FROM messages
  WHERE conversation_id = ? AND type = 'text' AND hidden = 0 AND position IN ('right', 'left')
  ORDER BY created_at, id`;

async function fromDatabase(file, states, matches, cwd, metadataOnly) {
  const db = await openReadOnly(file);
  try {
    db.exec('PRAGMA trusted_schema = OFF; BEGIN');
    const rows = db.prepare(SESSION_SQL).all();
    const textRows = metadataOnly ? null : db.prepare(MESSAGE_SQL);
    const sessions = [], ids = new Set();
    for (const row of rows) {
      if (!row.id) continue;
      ids.add(row.id);
      if (!matches(row.id) || (row.cwd && !cwdMatches(row.cwd, cwd))) continue;
      // ACP 的 session_id 不等于 conversation_id；只认同一根目录的 aionrs 会话 ID。
      const legacy = row.type === 'aionrs' && (!metadataOnly || !row.name || !row.cwd || !row.model || !row.provider)
        ? readState(states.get(row.id), row.id) : null;
      const directory = row.cwd || string(legacy?.cwd);
      if (!cwdMatches(directory, cwd)) continue;
      const session = {
        id: row.id, source: 'aionui', title: string(row.name) || string(legacy?.title), cwd: directory,
        model: row.model || string(legacy?.model), updated: toIso(row.updated_at ?? row.created_at) || toIso(legacy?.updated_at || legacy?.updated),
        file, messages: [], meta: { provider: row.provider || string(legacy?.provider), role: teamRole(row.role) },
      };
      if (textRows) {
        for (const m of textRows.all(row.id)) {
          const text = stripGovernanceBoilerplate(string(m.text));
          if (text.trim()) session.messages.push({ role: m.position === 'right' ? 'user' : 'assistant', ts: toIso(m.created_at), text });
        }
        // state 无消息 ID，不能与 UI 转录逐条联接；只补数据库未投影的团队板块。
        if (legacy) addTeamContext(session, legacy.messages);
      }
      sessions.push(session);
    }
    return { sessions, ids };
  } finally { db.close(); }
}

export async function list({ ids = [], cwd, warn, metadataOnly = false } = {}) {
  const root = dataRoot();
  const file = path.join(root, DB_FILE);
  const dir = path.join(root, STATE_DIR);
  const matches = (id) => !ids.length || ids.some((want) => sessionIdMatches(id, want, 'aionui'));
  const states = new Map(listDirs(dir).sort().filter(matches).map((id) => [id, path.join(dir, id, 'state.json')]));
  let sessions = [], seen = new Set(), error;
  try {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw new Error('数据库路径不是文件');
    if (stat) ({ sessions, ids: seen } = await fromDatabase(file, states, matches, cwd, metadataOnly));
  } catch (e) { error = new Error(`AionUi SQLite 读取失败：${e.message}`); }
  for (const [id, stateFile] of states) {
    if (seen.has(id)) continue;
    const doc = readState(stateFile, id);
    if (doc && cwdMatches(string(doc.cwd), cwd)) sessions.push(stateSession(doc, stateFile, metadataOnly));
  }
  if (error) {
    if (!sessions.length) throw error;
    warn?.(error.message);
  }
  return sessions;
}
