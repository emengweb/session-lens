import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/session-lens.mjs', import.meta.url));
const conversation = '11111111-2222-4333-8444-555555555555';
const thread = '22222222-3333-4444-8555-666666666666';
const token = 'shared-synthetic-marker';

async function fixtures(t, { incomplete = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'session-lens-shared-sources-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const { Database } = process.versions.bun ? await import('bun:sqlite') : { Database: (await import('node:sqlite')).DatabaseSync };
  const write = (relative, sql) => {
    const file = path.join(home, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new Database(file);
    try { db.exec(sql); } finally { db.close(); }
  };
  const gravityDir = '.gemini/antigravity';
  write(`${gravityDir}/conversation_summaries.db`, `
    CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT,
      last_modified_time TEXT, parent_conversation_id TEXT, nesting_depth INTEGER, step_count INTEGER);
    INSERT INTO conversation_summaries VALUES ('${conversation}', 'Synthetic Antigravity',
      '["file:///D%3A/Workspace/Demo%20Project"]', '2026-09-01T00:00:00Z', NULL, 0, 2);
  `);
  const logs = path.join(home, gravityDir, 'brain', conversation, '.system_generated/logs');
  fs.mkdirSync(logs, { recursive: true });
  const step = (step_index, type, source, content, extra = {}) => ({ step_index, type, source, content,
    status: 'DONE', created_at: `2026-09-02T00:${String(step_index).padStart(2, '0')}:00Z`, ...extra });
  const gravitySteps = [
    step(0, 'USER_INPUT', 'USER_EXPLICIT', `${token} from Antigravity`),
    step(1, 'PLANNER_RESPONSE', 'MODEL', 'superseded Antigravity snapshot'),
    step(1, 'PLANNER_RESPONSE', 'MODEL', 'Antigravity final reply'),
  ];
  if (incomplete) gravitySteps.push(
    step(2, 'USER_INPUT', 'USER_EXPLICIT', 'another visible user input'),
    step(3, 'PLANNER_RESPONSE', 'MODEL', 'not-visible-agi progress'),
    step(5, 'GENERIC', 'MODEL', 'not-visible-agi tool data'),
    step(6, 'USER_INPUT', 'SYSTEM', 'not-visible-agi system input'),
    step(7, 'PLANNER_RESPONSE', 'MODEL', 'not-visible-agi response to system'),
  );
  fs.writeFileSync(path.join(logs, incomplete ? 'transcript.jsonl' : 'transcript_full.jsonl'),
    gravitySteps.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
  write('.t3/userdata/statev2.sqlite', `
    CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT, workspace_root TEXT, deleted_at TEXT);
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT, title TEXT,
      created_at TEXT, updated_at TEXT, archived_at TEXT, deleted_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT, ordinal INTEGER, status TEXT);
    CREATE TABLE orchestration_v2_projection_messages (message_id TEXT PRIMARY KEY, thread_id TEXT, run_id TEXT,
      role TEXT, streaming INTEGER, created_at TEXT, updated_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_turn_items (turn_item_id TEXT PRIMARY KEY, thread_id TEXT, run_id TEXT,
      ordinal INTEGER, type TEXT, status TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_subagents (subagent_id TEXT PRIMARY KEY, thread_id TEXT, child_thread_id TEXT);
    INSERT INTO projection_projects VALUES ('project', 'Demo', 'D:/Workspace/Demo Project', NULL);
    INSERT INTO orchestration_v2_projection_threads VALUES ('${thread}', 'project', 'Synthetic T3 Code', '2026-09-01T00:00:00Z',
      '2026-09-03T00:00:00Z', NULL, NULL, '{"worktreePath":"D:/Workspace/Demo Project/worktree"}');
    INSERT INTO orchestration_v2_projection_runs VALUES ('run', '${thread}', 1, 'completed');
    INSERT INTO orchestration_v2_projection_messages VALUES
      ('m1', '${thread}', 'run', 'user', 0, '2026-09-03T00:00:00Z', '2026-09-03T00:00:00Z',
        '{"createdBy":"user","text":"${token} from T3 Code"}'),
      ('m2', '${thread}', 'run', 'assistant', 0, '2026-09-03T00:01:00Z', '2026-09-03T00:01:00Z',
        '{"createdBy":"agent","text":"T3 Code final reply"}');
    INSERT INTO orchestration_v2_projection_turn_items VALUES
      ('ti1', '${thread}', 'run', 1, 'user_message', 'completed', '{"messageId":"m1"}'),
      ('ti2', '${thread}', 'run', 2, 'assistant_message', 'completed', '{"messageId":"m2"}'),
      ('ti3', '${thread}', 'run', 3, 'checkpoint', 'completed', '{}');
    INSERT INTO orchestration_v2_projection_threads VALUES
      ('child', 'project', 'Child', '2026-09-01T00:00:00Z', '2026-09-05T00:00:00Z', NULL, NULL, '{}'),
      ('deleted', 'project', 'Deleted', '2026-09-01T00:00:00Z', '2026-09-06T00:00:00Z', NULL, '2026-09-06T00:00:00Z', '{}');
    INSERT INTO orchestration_v2_projection_subagents VALUES ('child-agent', '${thread}', 'child');
    INSERT INTO orchestration_v2_projection_runs VALUES
      ('rolled-back', '${thread}', 2, 'rolled_back'), ('running', '${thread}', 3, 'running'),
      ('not-final', '${thread}', 4, 'completed');
    INSERT INTO orchestration_v2_projection_messages VALUES
      ('back', '${thread}', 'rolled-back', 'user', 0, '2026-09-03T00:02:00Z', '2026-09-03T00:02:00Z',
        '{"createdBy":"user","text":"not-visible-t3 rolled back"}'),
      ('partial', '${thread}', 'running', 'assistant', 1, '2026-09-03T00:03:00Z', '2026-09-03T00:03:00Z',
        '{"createdBy":"agent","text":"not-visible-t3 streaming"}'),
      ('notice', '${thread}', 'running', 'user', 0, '2026-09-03T00:04:00Z', '2026-09-03T00:04:00Z',
        '{"createdBy":"user","notification":{"outcome":"done"},"text":"not-visible-t3 notice"}'),
      ('progress', '${thread}', 'not-final', 'assistant', 0, '2026-09-03T00:05:00Z', '2026-09-03T00:05:00Z',
        '{"createdBy":"agent","text":"not-visible-t3 preceding subsequent tool"}');
    INSERT INTO orchestration_v2_projection_turn_items VALUES
      ('progress-i', '${thread}', 'not-final', 1, 'assistant_message', 'completed', '{"messageId":"progress"}'),
      ('tool-i', '${thread}', 'not-final', 2, 'command_execution', 'completed', '{}');
  `);
  const execute = (...args) => {
    const result = spawnSync(process.execPath, [cli, ...args], {
      env: { ...process.env, SESSION_LENS_HOME: home, SESSION_LENS_ORCA_COMMAND: '' }, encoding: 'utf8', timeout: 15_000,
    });
    assert.ifError(result.error);
    return result;
  };
  const run = (...args) => {
    const result = execute(...args);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return JSON.parse(result.stdout);
  };
  return { run, execute, home };
}

test('CLI: Antigravity 与 T3 Code 可跨来源列出、搜索，并用返回的原始 ID 回查', async (t) => {
  const { run } = await fixtures(t);
  const sources = ['-s', 'antigravity', '-s', 't3code', '--cwd', 'd:\\workspace\\demo project'];
  const listed = run(...sources, '--list', '--json');
  assert.deepEqual(listed.map((s) => [s.source, s.sessionId]), [['t3code', thread], ['antigravity', conversation]]);
  assert.ok(listed.every((s) => !('recent' in s)));
  const search = run(...sources, '--search', token, '--json');
  assert.equal(search.scanned.sessions, 2);
  assert.deepEqual(search.scanned.errorDetails, []);
  assert.deepEqual(search.matches.map((m) => [m.sessionId, m.hits[0].after[0].text]), [
    [thread, 'T3 Code final reply'], [conversation, 'Antigravity final reply'],
  ]);
  const s = run(...sources, '-i', `t3code:${thread.slice(0, 8)}`, '--last', '1', '--json');
  assert.equal(s.sessionId, thread);
  assert.equal(s.recent[0].text, 'T3 Code final reply');
});

test('T3 Code 只检索主线程及可见正文，过滤回滚、流式及未完成的内容', async (t) => {
  const { run, execute } = await fixtures(t);
  const sessions = run('-s', 't3code', '--list', '--json');
  assert.deepEqual(sessions.map((s) => s.sessionId), [thread]);
  assert.deepEqual(sessions[0].cwds, ['D:/Workspace/Demo Project/worktree', 'D:/Workspace/Demo Project']);
  const details = run('-s', 't3code', '-i', thread, '--json');
  assert.deepEqual(details.recent.map((m) => m.text), [`${token} from T3 Code`, 'T3 Code final reply']);
  const noResult = execute('-s', 't3code', '--search', 'not-visible-t3', '--json');
  assert.equal(noResult.status, 1);
  assert.deepEqual(JSON.parse(noResult.stdout).matches, []);
});

test('Antigravity 报告简版与缺步，保留显式输入而不误判进度为回复', async (t) => {
  const { run, execute } = await fixtures(t, { incomplete: true });
  const results = run('-s', 'antigravity', '--search', 'another visible', '--json');
  assert.equal(results.scanned.sessions, 1);
  assert.match(results.scanned.warnings.join(' '), /简版.*不完整/);
  assert.equal(results.matches[0].totalHits, 1);
  assert.deepEqual(results.matches[0].hits[0].after, []);
  assert.deepEqual(results.matches[0].hits[0].before.map((m) => m.text), [`${token} from Antigravity`, 'Antigravity final reply']);
  const noResult = execute('-s', 'antigravity', '--search', 'not-visible-agi', 'superseded', '--json');
  assert.equal(noResult.status, 1);
  assert.deepEqual(JSON.parse(noResult.stdout).matches, []);
});

test('work-report 的来源环境变量可直接复用，但不能越过 SESSION_LENS_HOME', async (t) => {
  const { home } = await fixtures(t);
  const env = { ...process.env, SESSION_LENS_HOME: '', SESSION_LENS_ANTIGRAVITY_HOME: '',
    SESSION_LENS_T3CODE_DB: '', SESSION_LENS_T3CODE_HOME: '',
    WORK_REPORT_ANTIGRAVITY_HOME: path.join(home, '.gemini', 'antigravity'), WORK_REPORT_T3CODE_HOME: path.join(home, '.t3') };
  const get = (env) => spawnSync(process.execPath, [cli, '-s', 'antigravity', '-s', 't3code', '--list', '--json'],
    { env, encoding: 'utf8', timeout: 15_000 });
  const configured = get(env);
  assert.ifError(configured.error);
  assert.equal(configured.status, 0, configured.stderr);
  assert.deepEqual(JSON.parse(configured.stdout).map((s) => s.sessionId), [thread, conversation]);
  const isolated = get({ ...env, SESSION_LENS_HOME: path.join(home, 'empty') });
  assert.ifError(isolated.error);
  assert.equal(isolated.status, 1);
  assert.deepEqual(JSON.parse(isolated.stdout), []);
});
