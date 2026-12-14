import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openReadOnly } from '../src/sqlite.js';
import { findSessions } from '../src/core.js';
import { compilePatterns, searchSessions } from '../src/search.js';

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-lens-opencode-'));
  const file = path.join(root, 'opencode.db');
  const name = 'SESSION_LENS_OPENCODE_DB';
  const prev = process.env[name];
  process.env[name] = file;
  t.after(() => {
    if (prev == null) delete process.env[name];
    else process.env[name] = prev;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const { Database } = process.versions.bun ? await import('bun:sqlite') : { Database: (await import('node:sqlite')).DatabaseSync };
  const writer = new Database(file);
  try {
    writer.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE session (id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER, model TEXT, revert TEXT);
      CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (id TEXT, session_id TEXT, message_id TEXT, time_created INTEGER, data TEXT);
      INSERT INTO session VALUES ('ses-demo', 'D:/Workspace/App', 'Demo', 1000, 5000, NULL, '{"messageID":"m3","partID":"p4"}');
      INSERT INTO message VALUES
        ('m1', 'ses-demo', 1000, '{"role":"user","model":{"modelID":"fixture-user-model"}}'),
        ('m2', 'ses-demo', 2000, '{"role":"assistant","modelID":"fixture-assistant-model"}'),
        ('m3', 'ses-demo', 3000, '{"role":"user"}'),
        ('m4', 'ses-demo', 4000, '{"role":"assistant","modelID":"fixture-reverted-model"}');
      INSERT INTO part VALUES
        ('p1', 'ses-demo', 'm1', 1001, '{"type":"text","text":"question"}'),
        ('p2', 'ses-demo', 'm2', 2001, '{"type":"text","text":"fixture answer"}'),
        ('p2a', 'ses-demo', 'm2', 2001, '{"type":"text","text":"fixture hidden","ignored":true}'),
        ('p2b', 'ses-demo', 'm2', 2001, '{"type":"text","text":"fixture synthetic","synthetic":true}'),
        ('p3', 'ses-demo', 'm3', 3001, '{"type":"text","text":"fixture retained part"}'),
        ('p4', 'ses-demo', 'm3', 3002, '{"type":"text","text":"fixture reverted part"}'),
        ('p5', 'ses-demo', 'm4', 4001, '{"type":"text","text":"fixture reverted message"}');
    `);
  } catch (e) { writer.close(); throw e; }
  return { file, writer };
}

test('OpenCode: 真实 SQLite 文本、撤销边界、模型回退和原始消息时间', async (t) => {
  const { file, writer } = await fixture(t);
  try {
    const [s] = await findSessions({ source: 'opencode', id: 'ses-de', cwd: 'd:\\workspace\\app' });
    assert.equal(s.file, file);
    assert.equal(s.model, 'fixture-assistant-model');
    assert.deepEqual(s.messages.map((m) => m.text), ['question', 'fixture answer', 'fixture retained part']);
    assert.equal(Date.parse(s.messages[0].ts), 1000);
    const { matches } = await searchSessions({ sources: ['opencode'], patterns: compilePatterns(['fixture']), limit: 1 });
    assert.equal(matches[0].totalHits, 2);
    assert.equal(matches[0].hits.length, 1);
    const other = await searchSessions({ sources: ['opencode'], patterns: compilePatterns(['reverted', 'hidden', 'synthetic']) });
    assert.deepEqual(other.matches, []);
  } finally { writer.close(); }
});

test('OpenCode: SESSION_LENS_HOME 隔离覆盖库路径和 XDG 环境变量', async (t) => {
  const { file, writer } = await fixture(t);
  const isolated = path.join(path.dirname(file), 'empty');
  const prev = process.env.SESSION_LENS_HOME;
  const prevXdg = process.env.XDG_DATA_HOME;
  process.env.SESSION_LENS_HOME = isolated;
  process.env.XDG_DATA_HOME = path.dirname(file);
  t.after(() => {
    if (prev == null) delete process.env.SESSION_LENS_HOME;
    else process.env.SESSION_LENS_HOME = prev;
    if (prevXdg == null) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevXdg;
  });
  try {
    assert.deepEqual(await findSessions({ source: 'opencode', required: false }), []);
    fs.mkdirSync(path.join(isolated, '.local', 'share'), { recursive: true });
    fs.symlinkSync(path.dirname(file), path.join(isolated, '.local', 'share', 'opencode'), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(() => findSessions({ source: 'opencode', required: false }), /SQLite 文件不在 SESSION_LENS_HOME/);
  } finally { writer.close(); }
});

test('SQLite: 读 WAL，拒绝修改且关闭后不锁住文件', async (t) => {
  const { file, writer } = await fixture(t);
  try {
    const db = await openReadOnly(file);
    try {
      assert.equal(db.prepare('SELECT count(*) AS n FROM session').get().n, 1);
      assert.throws(() => db.exec('DELETE FROM session'), /readonly|read-only/i);
    } finally { db.close(); }
    assert.throws(() => writer.exec('SELECT * FROM missing_table'));
  } finally { writer.close(); }
});
