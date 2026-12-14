import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findSessions } from '../src/core.js';
import { fromTranscriptRows, list } from '../src/adapters/zcode.js';

const t0 = Date.parse('2026-01-01T00:00:00Z');
const event = (type, ms, payload, turnId) => ({ type, timestamp: t0 + ms, payload, turnId });
const user = (content, extra = {}) => ({ role: 'user', content, ...extra });
const request = (ms, ...messages) => event('model_request', ms, { messages });

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zcode-fixture-会话 # '));
  const env = { SESSION_LENS_HOME: process.env.SESSION_LENS_HOME, ZCODE_HOME: process.env.ZCODE_HOME };
  const handles = [];
  process.env.SESSION_LENS_HOME = root;
  delete process.env.ZCODE_HOME;
  t.after(() => {
    for (const [key, val] of Object.entries(env)) {
      if (val === undefined) delete process.env[key]; else process.env[key] = val;
    }
    for (const handle of handles) handle.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, cli: path.join(root, '.zcode', 'cli'), handles };
}

function dbPath(cli) {
  const file = path.join(cli, 'db', 'db.sqlite');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return file;
}

async function createDb(handles, file, { deletedColumn = true } = {}) {
  const db = process.versions.bun
    ? new (await import('bun:sqlite')).Database(file, { create: true })
    : new (await import('node:sqlite')).DatabaseSync(file);
  handles.push(db);
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, parent_id TEXT,
      time_created INTEGER, time_updated INTEGER${deletedColumn ? ', time_deleted INTEGER' : ''});
    CREATE TABLE message (id TEXT, session_id TEXT, data TEXT, PRIMARY KEY (id, session_id));
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);`);
  const write = (table, ...values) => {
    const stmt = db.prepare(`INSERT INTO ${table} VALUES (${values.map(() => '?').join(',')})`);
    try { stmt.run(...values); } finally { stmt.finalize?.(); }
  };
  const addSession = (id, { cwd = 'D:/Other Project/w', parent = null, deleted = null, updated = t0 + 9 } = {}) => {
    write('session', id, `Fixture ${id}`, cwd, parent, t0, updated, ...(deletedColumn ? [deleted] : []));
  };
  const addMessage = (sid, mid, data) => write('message', mid, sid, typeof data === 'string' ? data : JSON.stringify(data));
  const addPart = (sid, mid, pid, ms, data) => write('part', pid, mid, sid, ms == null ? null : t0 + ms,
    typeof data === 'string' ? data : JSON.stringify(data));
  return { addSession, addMessage, addPart };
}

function addAgent(cli, parent, agent, meta, rows = [request(10, user('synthetic legacy'))]) {
  const dir = path.join(cli, 'agents', parent, agent);
  fs.mkdirSync(dir, { recursive: true });
  if (meta !== undefined) fs.writeFileSync(path.join(dir, 'metadata.json'), JSON.stringify(meta));
  fs.writeFileSync(path.join(dir, 'transcript.jsonl'), '\uFEFF' + rows.map((r) => JSON.stringify(r)).join('\n') + '\n{bad');
  return path.join(dir, 'transcript.jsonl');
}

const text = (value, extra = {}) => ({ type: 'text', text: value, ...extra });

test('zcode SQLite: WAL、真实目录、有效主会话、可见片段与稳定时间/ID', async (t) => {
  const { cli, handles } = fixture(t);
  const file = dbPath(cli);
  const { addSession, addMessage, addPart } = await createDb(handles, file);
  addSession('sess_main');
  addSession('sess_empty');
  addSession('sess_child', { parent: 'sess_main' });
  addSession('sess_deleted', { deleted: t0 + 5 });
  addSession('sess_foreign', { cwd: 'D:/Other Project/w-other' });
  for (const [sid, pid] of [['sess_child', 'child'], ['sess_deleted', 'deleted'], ['sess_foreign', 'foreign']]) {
    addMessage(sid, 'shared', { role: 'user' });
    addPart(sid, 'shared', pid, 11, text('other session text'));
  }
  addPart('sess_main', 'foreign-only', 'cross', 12, text('other session via cross link'));
  addMessage('sess_foreign', 'foreign-only', { role: 'user' });
  addMessage('sess_main', 'shared', { role: 'user', time: { created: t0 + 15 }, contextSnapshot: { neverOutput: 'context' } });
  addPart('sess_main', 'shared', 'p3', 40, text('identical user text'));
  addPart('sess_main', 'shared', 'p2', 20, text('second part same time'));
  addPart('sess_main', 'shared', 'p1', 20, text('identical user text'));
  addPart('sess_main', 'shared', 'p0', null, text('message-time fallback'));
  addPart('sess_main', 'shared', 'p0-invalid-time', 1e18, text('invalid part-time fallback'));
  addPart('sess_main', 'shared', 'invalid', 28, '{broken');
  addPart('sess_main', 'shared', 'synth', 28, text('do not include', { synthetic: true }));
  addPart('sess_main', 'shared', 'ignored', 28, text('do not include', { ignored: true }));
  addPart('sess_main', 'shared', 'hidden', 28, text('do not include', { metadata: { visibility: 'hidden' } }));
  addPart('sess_main', 'shared', 'runtime', 28, text('do not include', { metadata: { runtimeMessage: {} } }));
  addPart('sess_main', 'shared', 'reasoning', 28, { type: 'reasoning', text: 'do not include' });
  addPart('sess_main', 'shared', 'nontext', 28, text({ nested: 'do not include' }));
  addPart('sess_main', 'shared', 'notification', 28, text('  <task-notification>do not include'));
  for (const [id, data, content] of [
    ['invalid-msg', '{broken', 'do not include'],
    ['hidden-msg', { role: 'user', semantics: { uiVisibility: 'model-only' } }, 'do not include'],
    ['tool', { role: 'assistant', finish: 'tool-calls' }, 'do not include'],
    ['unfinished', { role: 'assistant' }, 'do not include'],
    ['final', { role: 'assistant', finish: 'stop', modelID: 'fixture-model' }, '<thinking>do not include</thinking>final answer'],
    ['ended', { role: 'assistant', finish: 'end_turn' }, 'another visible answer'],
  ]) {
    addMessage('sess_main', id, data);
    addPart('sess_main', id, 'z-' + id, 50, text(content));
  }
  const before = fs.readFileSync(file + '-wal');
  const sessions = await findSessions({ source: 'zcode', cwd: 'D:\\Other Project\\w' });
  assert.deepEqual(sessions.map((s) => s.id), ['sess_main']);
  const [s] = sessions;
  assert.equal(s.file, file);
  assert.equal(s.cwd, 'D:/Other Project/w');
  assert.equal(s.model, 'fixture-model');
  assert.equal(s.updated, new Date(t0 + 50).toISOString());
  assert.deepEqual(s.messages.map((m) => [m.messageId, m.partId, m.text, Date.parse(m.ts) - t0]), [
    ['shared', 'p0', 'message-time fallback', 15],
    ['shared', 'p0-invalid-time', 'invalid part-time fallback', 15],
    ['shared', 'p1', 'identical user text', 20],
    ['shared', 'p2', 'second part same time', 20],
    ['shared', 'p3', 'identical user text', 40],
    ['ended', 'z-ended', 'another visible answer', 50],
    ['final', 'z-final', 'final answer', 50],
  ]);
  assert.deepEqual(fs.readFileSync(file + '-wal'), before, 'reader must not change active WAL');
  assert.deepEqual((await list({ metadataOnly: true, ids: ['sess_e'] })).map((s) => [s.id, s.messages]), [['sess_empty', []]]);
});

test('zcode SQLite: older schema, both storage paths, native IDs and directory fallback', async (t) => {
  const { root, cli, handles } = fixture(t);
  const override = path.join(root, 'custom # zcode');
  process.env.ZCODE_HOME = override;
  const alternateCli = path.join(override, 'cli');
  const { addSession, addMessage, addPart } = await createDb(handles, dbPath(cli), { deletedColumn: false });
  addSession('sess_main');
  addMessage('sess_main', 'msg', { role: 'user' });
  addPart('sess_main', 'msg', 'part', 10, text('fixture main'));
  const agentFile = addAgent(cli, 'sess_main', 'agent_1', null);
  fs.utimesSync(agentFile, (t0 + 1000) / 1000, (t0 + 1000) / 1000);
  addAgent(cli, 'sess_main', 'agent_alias', { agentId: 'sess_main', cwd: 'C:/somewhere' });
  addAgent(cli, 'sess_other', 'agent_2', { cwd: 'C:/other', createdAt: t0, updatedAt: t0 + 25 });
  const alternate = await createDb(handles, dbPath(alternateCli));
  alternate.addSession('sess_override');
  alternate.addMessage('sess_override', 'msg', { role: 'user' });
  alternate.addPart('sess_override', 'msg', 'part', 17, text('fixture alternate main'));
  addAgent(alternateCli, 'sess_override', 'agent_alt', { agentId: 'agent_native', cwd: 'C:/alt' });
  const sessions = await list();
  assert.deepEqual(sessions.map((s) => s.id).sort(), ['agent_1', 'agent_2', 'sess_main']);
  const agent = sessions.find((s) => s.id === 'agent_1');
  assert.equal(agent.file, agentFile);
  assert.equal(agent.cwd, '');
  assert.equal(agent.meta.parentSessionId, 'sess_main');
  assert.deepEqual((await list({ cwd: 'C:/somewhere' })).map((s) => s.id), [], 'a duplicate agent alias must not redefine a native main session cwd');
  assert.equal(Date.parse(agent.updated), t0 + 10, 'body timestamps do not use file mtime');
  assert.deepEqual((await list({ metadataOnly: true, ids: ['agent_1', 'agent_2'] })).map((s) => [s.id, s.messages, Date.parse(s.updated)]), [
    ['agent_1', [], t0 + 1000], ['agent_2', [], t0 + 25],
  ]);
  delete process.env.SESSION_LENS_HOME;
  assert.deepEqual((await list()).map((s) => s.id).sort(), ['agent_native', 'sess_override']);
});

test('zcode legacy: missing database is not created and broken database does not suppress healthy transcripts', async (t) => {
  const { cli } = fixture(t);
  const file = dbPath(cli);
  assert.deepEqual(await list(), []);
  assert.equal(fs.existsSync(file), false);
  addAgent(cli, 'sess_old', 'agent_old', {});
  assert.equal((await list())[0].id, 'agent_old');
  fs.writeFileSync(file, 'not a SQLite database');
  const warnings = [];
  assert.equal((await list({ warn: (warning) => warnings.push(warning) }))[0].id, 'agent_old');
  assert.match(warnings.join('\n'), /ZCode.*SQLite/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'not a SQLite database');
  await assert.rejects(list({ ids: ['no-matching-agent'] }), /ZCode.*SQLite/);
});

test('zcode transcript: explicit turns keep repeated input; retries and injected history are not new input', () => {
  const rows = [
    event('turn_started', 1, { input: 'repeat' }, 'turn_1'),
    { ...request(2, user('repeat'), user('  <system-reminder>internal')), turnId: 'turn_1' },
    { ...request(3, user('repeat'), user('<subagent-message>internal')), turnId: 'turn_1' },
    event('model_complete', 5, { content: '  <thinking>internal<thinking>nested</thinking></thinking>reply', stopReason: 'tool-calls' }, 'turn_1'),
    event('turn_started', 6, { input: 'repeat' }, 'turn_2'),
    event('turn_started', 7, { input: 'repeat' }, 'turn_2'),
    { ...request(8, user('repeat'), user('repeat')), turnId: 'turn_2' },
    event('model_complete', 9, { content: [{ type: 'reasoning', text: 'internal' }, { type: 'text', text: 'second reply' }] }, 'turn_2'),
    event('model_complete', 10, { content: '  <thinking>unfinished internal' }, 'turn_2'),
    event('status', 4, {}), // late row with older timestamp must not move updated backwards
  ];
  const { messages, updated } = fromTranscriptRows(rows);
  assert.deepEqual(messages.map((m) => [m.role, m.text, Date.parse(m.ts) - t0]), [
    ['user', 'repeat', 1], ['assistant', 'reply', 5], ['user', 'repeat', 6], ['assistant', 'second reply', 9],
  ]);
  assert.equal(updated, new Date(t0 + 10).toISOString());
});

test('zcode transcript: older request-only logs keep identical occurrences and distinguish shared prefixes', () => {
  const prefix = 'a'.repeat(201);
  const a = user(prefix + ' first');
  const b = user(prefix + ' second');
  const hidden = user('model-internal', { semantics: { uiVisibility: 'hidden' } });
  const mixed = user([{ type: 'toolCall', text: 'never a user message' }, { type: 'text', text: 'question' },
    { type: 'text', text: ' <task-notification>internal' }]);
  const result = fromTranscriptRows([request(1, a, hidden, mixed), request(2, a, hidden, mixed),
    request(3, a, mixed, a, b), request(4, mixed, a, b, user('after compaction'))]);
  assert.deepEqual(result.messages.map((m) => m.text), [a.content, 'question', a.content, b.content, 'after compaction']);
});

test('zcode transcript: stable message/turn IDs distinguish replay from newly repeated text', () => {
  const withTurn = (row, turnId) => ({ ...row, turnId });
  const first = user('same', { id: 'first' });
  const next = user('same', { id: 'next' });
  const { messages } = fromTranscriptRows([
    withTurn(request(1, first), 'turn-a'),
    withTurn(request(2, first), 'turn-b'),
    withTurn(request(3, first, next), 'turn-b'),
    withTurn(request(4, next), 'turn-b'),
    withTurn(request(5, user('same again')), 'turn-c'),
    withTurn(request(6, user('same again')), 'turn-d'),
  ]);
  assert.deepEqual(messages.map((m) => [m.text, Date.parse(m.ts) - t0]), [
    ['same', 1], ['same', 3], ['same again', 5], ['same again', 6],
  ]);
});
