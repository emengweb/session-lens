import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { list, parse } from '../src/adapters/aionui.js';
import { extractBoard, findSessions, identityOf } from '../src/core.js';
import { compilePatterns, searchSessions } from '../src/search.js';

const t0 = Date.parse('2026-01-01T00:00:00Z');
const cwd = 'D:/Fixture Workspace';
const dbName = 'aionui-backend.db';
const legacyRoot = (home) => path.join(home, 'AppData/Roaming/AionUi/aionui');
const iso = (ms) => new Date(t0 + ms).toISOString();

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aionui-fixture 会话 # '));
  const keys = ['SESSION_LENS_HOME', 'SESSION_LENS_AIONUI_HOME', 'APPDATA', 'XDG_CONFIG_HOME', 'USERPROFILE', 'HOME'];
  const env = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const handles = [];
  process.env.SESSION_LENS_HOME = home;
  t.after(() => {
    for (const [key, val] of Object.entries(env)) {
      if (val === undefined) delete process.env[key]; else process.env[key] = val;
    }
    for (const db of handles) db.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  return { home, root: legacyRoot(home), handles };
}

async function database(fixture, { withMessages = true } = {}) {
  fs.mkdirSync(fixture.root, { recursive: true });
  const file = path.join(fixture.root, dbName);
  const db = process.versions.bun ? new (await import('bun:sqlite')).Database(file, { create: true })
    : new (await import('node:sqlite')).DatabaseSync(file);
  fixture.handles.push(db);
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE conversations (id TEXT PRIMARY KEY, name TEXT, type TEXT, extra TEXT, model TEXT,
      status TEXT, source TEXT, created_at INTEGER, updated_at INTEGER, project_id TEXT, archived_at INTEGER);
    CREATE TABLE acp_session (conversation_id TEXT PRIMARY KEY, session_id TEXT, session_config TEXT);`);
  if (withMessages) db.exec(`CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT,
    msg_id TEXT, type TEXT, content TEXT, position TEXT, status TEXT, hidden INTEGER, created_at INTEGER,
    backend_turn_id TEXT);`);
  const write = (table, ...values) => {
    const stmt = db.prepare(`INSERT INTO ${table} VALUES (${values.map(() => '?').join(',')})`);
    try { stmt.run(...values); } finally { stmt.finalize?.(); }
  };
  return {
    file,
    conversation(id, { title = id, type = 'aionrs', extra = { workspace: cwd }, model = null, updated = t0 + 50, archived = null } = {}) {
      write('conversations', id, title, type, JSON.stringify(extra), model && JSON.stringify(model),
        'finished', 'aionui', t0, updated, null, archived);
    },
    acp(id, runtime) { write('acp_session', id, runtime, '{"cwd":"PRIVATE_APP_CONFIG"}'); },
    message(id, conversationId, ms, text, { position = 'left', type = 'text', hidden = 0, status = 'finish', raw } = {}) {
      write('messages', id, conversationId, 'shared-message-id', type, raw ?? JSON.stringify({ content: text }),
        position, status, hidden, t0 + ms, 'shared-turn-id');
    },
  };
}

function state(root, id, fields = {}) {
  const dir = path.join(root, 'aionrs-sessions/sessions', id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'state.json');
  fs.writeFileSync(file, JSON.stringify({ id, messages: [], ...fields }));
  return file;
}

const user = (content, ms) => ({ role: 'user', content, timestamp: iso(ms) });

test('AionUi SQLite: current WAL, visible text ordered in each conversation, strict metadata', async (t) => {
  const f = fixture(t);
  const d = await database(f);
  d.conversation('db-aion', {
    title: 'Synthetic title',
    extra: { workspace: cwd, current_model_id: 'older-model', mcp_servers: [{ token: 'PRIVATE_DB_CONFIG' }] },
    model: { model: 'stored-model', use_model: null, provider_id: 'local-provider', api_key: 'PRIVATE_KEY' },
    archived: t0 + 57,
  });
  d.conversation('db-acp', {
    type: 'acp',
    extra: { workspace: `${cwd}/nested`, current_model_id: 'acp-model', provider_id: 'acp-provider', role: 'lead' },
    updated: null,
  });
  d.conversation('db-prefix-sibling', { extra: { workspace: `${cwd}-elsewhere` } });
  d.conversation('db-empty');
  d.acp('db-acp', 'external-backend-id');
  d.message('b', 'db-aion', 11, 'visible second at same time');
  d.message('c', 'db-aion', 12, 'visible error text', { status: 'error' });
  d.message('a', 'db-aion', 11, 'visible question', { position: 'right' });
  d.message('acp-only', 'db-acp', 10, 'visible ACP answer');
  d.message('other', 'db-prefix-sibling', 9, 'visible different workspace');
  for (const type of ['thinking', 'reasoning', 'tool_call', 'acp_tool_call', 'plan', 'tips']) {
    d.message(type, 'db-aion', 5, `PRIVATE_${type}`, { type });
  }
  d.message('hidden', 'db-aion', 8, 'PRIVATE_HIDDEN', { hidden: 1 });
  d.message('center', 'db-aion', 9, 'PRIVATE_CENTER', { position: 'center' });
  d.message('malformed', 'db-aion', 15, '', { raw: '{bad' });
  d.message('nested-tool', 'db-aion', 16, { type: 'tool_use', content: 'PRIVATE_NESTED' });
  d.message('boilerplate', 'db-aion', 17, '## Team Governance\nPRIVATE_TEMPLATE');
  const base = fs.readFileSync(d.file);
  const wal = fs.readFileSync(`${d.file}-wal`);
  assert.ok(wal.length > 0);

  const sessions = await list({ ids: ['aionui:DB-'], cwd: cwd.toLowerCase() });
  const byId = new Map(sessions.map((s) => [s.id, s]));
  assert.deepEqual([...byId.keys()].sort(), ['db-acp', 'db-aion', 'db-empty']);
  const aion = byId.get('db-aion');
  assert.deepEqual([aion.title, aion.cwd, aion.model, aion.updated, aion.file, aion.meta.provider],
    ['Synthetic title', cwd, 'stored-model', iso(50), d.file, 'local-provider']);
  assert.deepEqual(aion.messages, [
    { role: 'user', ts: iso(11), text: 'visible question' },
    { role: 'assistant', ts: iso(11), text: 'visible second at same time' },
    { role: 'assistant', ts: iso(12), text: 'visible error text' },
  ]);
  assert.equal(byId.get('db-acp').model, 'acp-model');
  assert.equal(byId.get('db-acp').updated, iso(0));
  assert.deepEqual(byId.get('db-acp').messages.map((m) => m.text), ['visible ACP answer']);
  assert.deepEqual(byId.get('db-empty').messages, []);
  assert.equal(JSON.stringify(sessions).includes('PRIVATE_'), false);
  assert.deepEqual((await findSessions({ source: 'aionui', role: 'lead' })).map((s) => s.id), ['db-acp']);
  assert.deepEqual(await list({ ids: ['opencode:db-', 'external-backend-id'] }), []);
  assert.deepEqual(fs.readFileSync(d.file), base);
  assert.deepEqual(fs.readFileSync(`${d.file}-wal`), wal);
});

test('AionUi joins exact aionrs IDs, keeps team context, and never replays unmatched state text', async (t) => {
  const f = fixture(t);
  const d = await database(f);
  d.conversation('joined', {
    title: 'Database title',
    extra: { workspace: cwd, role: 'lead' },
    model: { model: 'fallback-model', use_model: 'canonical-model', provider_id: 'database-provider' },
  });
  d.conversation('only-hidden');
  d.conversation('wrong-state');
  d.conversation('metadata-fallback', { title: '', extra: {}, updated: null });
  d.conversation('acp', { type: 'acp', extra: {}, title: '' });
  d.conversation('ordinary');
  d.acp('acp', 'acp-runtime-id');
  const board = '## Current Task Board Summary\n\n| TASK-21 | in_progress |';
  const olderBoard = '## Current Task Board Summary\n\n| TASK-21 | pending |';
  d.message('visible', 'joined', 5, 'normal DB transcript');
  d.message('visible-board', 'joined', 12, olderBoard, { position: 'right' });
  d.message('db-hidden', 'joined', 13, 'PRIVATE_REPLAY', { hidden: 1 });
  // The same row's DB visibility must control display, not the model context file.
  d.message('hidden-only', 'only-hidden', 9, 'PRIVATE_NO_VISIBLE_HISTORY', { hidden: 1 });
  const identity = '## Your Identity\nName: Synthetic Agent\nRole: teammate\n\n## Your Team\nTeam: Fixture Squad';
  state(f.root, 'joined', {
    title: 'Stale state title', cwd: 'D:/Old workspace', model: 'stale-model', provider: 'stale-provider', updated_at: iso(80),
    messages: [
      null,
      user('PRIVATE_PREFIX\n\n## Team Governance\nPRIVATE_RULES\n\n' + identity, 8),
      user(olderBoard, 11),
      user('PRIVATE_REPLAY', 13),
      user(`## New Messages\n\n- Synthetic team task\n\n${board}\n\nYou are **Synthetic Agent** (role: teammate). PRIVATE_TAIL`, 14),
      { ...user(`${board}\nPRIVATE_HIDDEN_BOARD`, 15), hidden: true },
      { role: 'tool', content: `${board}\nPRIVATE_TOOL_BOARD`, timestamp: iso(16) },
    ],
  });
  state(f.root, 'only-hidden', { messages: [user('PRIVATE_NO_VISIBLE_HISTORY', 9)] });
  state(f.root, 'wrong-state', { id: 'joined', title: 'PRIVATE_WRONG_ID', messages: [user(board, 50)] });
  state(f.root, 'ordinary', { messages: [user(`${board}\nPRIVATE_ORDINARY_BOARD`, 30)] });
  state(f.root, 'acp', { title: 'PRIVATE_ACP_STATE', cwd: cwd, model: 'PRIVATE_ACP_MODEL' });
  state(f.root, 'acp-runtime-id', { messages: [user('independent state transcript', 13)] });
  state(f.root, 'metadata-fallback', { title: 'Same-session fallback title', cwd, model: 'state-model', provider: 'state-provider' });

  const sessions = await list();
  const byId = new Map(sessions.map((s) => [s.id, s]));
  assert.equal(sessions.length, 7);
  const joined = byId.get('joined');
  assert.deepEqual([joined.title, joined.cwd, joined.model, joined.meta.provider, joined.updated],
    ['Database title', cwd, 'canonical-model', 'database-provider', iso(50)]);
  assert.deepEqual(joined.messages.map((m) => m.ts), [5, 8, 12, 14].map(iso));
  assert.deepEqual(identityOf(joined), { name: 'Synthetic Agent', role: 'lead', team: 'Fixture Squad' });
  assert.equal(extractBoard(joined.messages.at(-1).text), board);
  assert.deepEqual(byId.get('only-hidden').messages, []);
  assert.deepEqual(byId.get('ordinary').messages, []);
  assert.deepEqual([byId.get('acp').title, byId.get('acp').cwd, byId.get('acp').model], ['', '', '']);
  assert.equal(byId.get('acp-runtime-id').messages[0].text, 'independent state transcript');
  assert.equal(byId.get('metadata-fallback').model, 'state-model');
  assert.equal(byId.get('metadata-fallback').meta.provider, 'state-provider');
  assert.equal(JSON.stringify(sessions).includes('PRIVATE_'), false);
  assert.deepEqual((await findSessions({ source: 'aionui', team: 'TASK-21', role: 'lead' })).map((s) => s.id), ['joined']);
  const { matches } = await searchSessions({ sources: ['aionui'], patterns: compilePatterns(['normal DB transcript', 'PRIVATE_*']) });
  assert.deepEqual(matches.map((s) => [s.sessionId, s.totalHits]), [['joined', 1]]);
  assert.deepEqual(await list({ ids: ['joined'], cwd: 'D:/Old workspace' }), []);
});

test('AionUi metadata-only does not prepare the message query; a failing DB warns and preserves legacy', async (t) => {
  const f = fixture(t);
  const d = await database(f, { withMessages: false });
  d.conversation('db-synthetic', { title: 'Metadata only', model: { model: 'fixture-model', provider_id: 'fixture-provider' } });
  const warnings = [];
  assert.deepEqual((await list({ metadataOnly: true, ids: ['db-'], warn: (w) => warnings.push(w) }))
    .map((s) => [s.title, s.messages]), [['Metadata only', []]]);
  assert.deepEqual(warnings, []);
  await assert.rejects(list(), /AionUi SQLite 读取失败/);
  const file = state(f.root, 'legacy', { cwd, messages: [null, user('legacy readable', 0)] });
  assert.deepEqual((await list({ warn: (w) => warnings.push(w) })).map((s) => [s.id, s.file, s.messages[0].text]),
    [['legacy', file, 'legacy readable']]);
  assert.equal(warnings.length, 1);
});

test('AionUi resolves one installation at a time: HOME isolation, provider override and desktop default', async (t) => {
  const f = fixture(t);
  const redirected = path.join(f.home, 'redirected');
  const official = process.platform === 'win32' ? path.join(redirected, 'AionUi/aionui')
    : process.platform === 'darwin' ? path.join(f.home, 'Library/Application Support/AionUi/aionui')
    : path.join(redirected, 'AionUi/aionui');
  const override = path.join(f.home, 'explicit AionUi');
  process.env.APPDATA = redirected;
  process.env.XDG_CONFIG_HOME = redirected;
  process.env.USERPROFILE = f.home;
  process.env.HOME = f.home;
  process.env.SESSION_LENS_AIONUI_HOME = override;
  state(f.root, 'home-only', { messages: [user('home state', 0)] });
  const redirectedDb = ['win32', 'linux'].includes(process.platform) ? await database({ ...f, root: official }) : null;
  redirectedDb?.conversation('redirected-only');
  const customDb = await database({ ...f, root: override });
  customDb.conversation('override-only');
  assert.deepEqual((await list()).map((s) => s.id), ['home-only']);

  delete process.env.SESSION_LENS_HOME;
  assert.deepEqual((await list()).map((s) => s.id), ['override-only']);
  delete process.env.SESSION_LENS_AIONUI_HOME;
  assert.deepEqual((await list()).map((s) => s.id), [redirectedDb ? 'redirected-only' : 'home-only']);
  if (redirectedDb) {
    delete process.env.APPDATA;
    delete process.env.XDG_CONFIG_HOME;
    assert.deepEqual((await list()).map((s) => s.id), ['home-only']);
    process.env.APPDATA = redirected;
    process.env.XDG_CONFIG_HOME = redirected;
  }

  if (['win32', 'linux', 'darwin'].includes(process.platform)) {
    const d = redirectedDb || await database({ ...f, root: official });
    d.conversation('db-preferred', { title: '', extra: {} });
    state(f.root, 'db-preferred', { title: 'PRIVATE_FOREIGN_TITLE', cwd: 'PRIVATE_FOREIGN_CWD', model: 'PRIVATE_FOREIGN_MODEL' });
    const sessions = await list({ ids: ['db-preferred', 'home-only'] });
    assert.deepEqual(sessions.map((s) => s.id), ['db-preferred']);
    assert.equal(JSON.stringify(sessions).includes('PRIVATE_'), false);
  }
});

test('AionUi state parser retains plain text and skips malformed, hidden and non-text entries', () => {
  assert.equal(parse('{bad'), null);
  assert.equal(parse('null'), null);
  const s = parse(JSON.stringify({ messages: [
    null,
    user('plain text', 0),
    { role: 'tool', content: 'private tool' },
    { role: 'assistant', content: { type: 'reasoning', text: 'private reasoning' } },
    { role: 'assistant', content: { type: 'output_text', text: 'visible typed object' } },
    { role: 'assistant', content: [{ type: 'text', text: 'visible array part' }, [{ type: 'text', hidden: true, text: 'private part' }]] },
    { role: 'assistant', content: 'private hidden', hidden: true },
  ] }), path.join('state-id', 'state.json'));
  assert.equal(s.id, 'state-id');
  assert.deepEqual(s.messages.map((m) => m.text), ['plain text', 'visible typed object', 'visible array part']);
});
