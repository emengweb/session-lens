import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { list as listPi, parse as parsePi } from '../src/adapters/pi.js';
import { list as listCodex, parse as parseCodex } from '../src/adapters/codex.js';

const jsonl = (rows) => rows.map((row) => JSON.stringify(row)).join('\n');
const piHeader = (id) => ({ type: 'session', version: 3, id, cwd: '/example/project', timestamp: '2026-01-01T09:00:00Z' });
const piMessage = (id, parentId, timestamp, message) => ({ type: 'message', id, parentId, timestamp, message });
const codexHeader = (id, timestamp = '2026-01-01T09:00:00Z') => ({
  type: 'session_meta', timestamp, payload: { id, timestamp, cwd: '/example/project', model_provider: 'test-provider' },
});
const event = (type, payload, timestamp) => ({ type: 'event_msg', timestamp, payload: { type, ...payload } });
const rawMessage = (role, id, text, timestamp, fields = {}) => ({
  type: 'response_item', timestamp,
  payload: { type: 'message', role, id, content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }], ...fields },
});
const completed = (type, turn_id, id, text, timestamp, fields = {}) => event('item_completed', {
  turn_id, item: { type, id, content: [{ type: type === 'AgentMessage' ? 'Text' : 'text', text }], ...fields },
}, timestamp);

function fixtureHome(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-lens-pi-codex-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const overrides = ['HOME', 'USERPROFILE', 'SESSION_LENS_HOME', 'PI_CODING_AGENT_DIR', 'PI_CODING_AGENT_SESSION_DIR', 'WORK_REPORT_T3CODE_HOME', 'CODEX_HOME'];
  for (const key of overrides) {
    const original = process.env[key];
    delete process.env[key];
    t.after(() => { if (original === undefined) delete process.env[key]; else process.env[key] = original; });
  }
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  return root;
}

function write(root, relative, content) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

test('Pi follows the leaf ancestry for title, model, and messages; nested timestamps are fallback', () => {
  const s = parsePi(jsonl([
    piHeader('pi-synthetic'),
    { type: 'model_change', id: 'model', parentId: null, provider: 'test-provider', modelId: 'active-model' },
    piMessage('question', 'model', '2026-01-01T10:00:00Z', { role: 'user', timestamp: Date.parse('2026-01-01T09:30:00Z'), content: 'Question' }),
    piMessage('answer', 'question', 'invalid', { role: 'assistant', timestamp: Date.parse('2026-01-01T10:02:00Z'), content: [
      { type: 'thinking', text: 'internal scratchpad' }, { type: 'text', text: 'Active answer' },
    ] }),
    { type: 'model_change', id: 'abandoned-model', parentId: 'question', provider: 'test-provider', modelId: 'wrong-model' },
    piMessage('abandoned', 'abandoned-model', '2026-01-01T12:00:00Z', { role: 'assistant', content: 'Abandoned answer' }),
    { type: 'session_info', id: 'abandoned-name', parentId: 'abandoned', name: 'Old branch' },
    { type: 'session_info', id: 'name', parentId: 'answer', name: 'Current branch name' },
  ]));
  assert.equal(s.title, 'Current branch name');
  assert.equal(s.model, 'test-provider/active-model');
  assert.deepEqual(s.messages, [
    { role: 'user', ts: '2026-01-01T10:00:00Z', text: 'Question' },
    { role: 'assistant', ts: '2026-01-01T10:02:00.000Z', text: 'Active answer' },
  ]);
  assert.equal(s.updated, '2026-01-01T10:02:00.000Z');
});

test('Pi falls back to the active assistant model and rejects broken ancestry without mixing branches', () => {
  const header = piHeader('pi-model');
  const reply = piMessage('reply', null, '2026-01-01T10:00:00Z', { role: 'assistant', provider: 'fallback-provider', model: 'fallback-model', content: 'Reply' });
  assert.equal(parsePi(jsonl([header, reply])).model, 'fallback-provider/fallback-model');
  for (const parentId of ['missing-entry', 'reply']) {
    assert.deepEqual(parsePi(jsonl([header, { ...reply, parentId }])).messages, []);
  }
});

test('Pi resolves session directory env, agent settings (including BOM and tilde), then defaults', async (t) => {
  const root = fixtureHome(t);
  const add = (dir, id) => write(root, path.join(dir, `${id}.jsonl`), jsonl([piHeader(id)]));
  add('.pi/agent/sessions/workspace', 'default');
  add('native-agent/sessions/workspace', 'agent-fallback');
  add('settings-sessions', 'settings');
  add('env-sessions/workspace', 'env');
  add('env-sessions/workspace/deeper', 'too-deep');
  write(root, 'env-sessions/workspace/not-pi.jsonl', jsonl([codexHeader('not-pi')]));
  const settings = write(root, 'native-agent/settings.json', '\uFEFF{"sessionDir":"~/settings-sessions"}');
  const ids = async () => (await listPi()).map((s) => s.id);
  assert.deepEqual(await ids(), ['default']);
  process.env.PI_CODING_AGENT_DIR = '~/native-agent';
  assert.deepEqual(await ids(), ['settings']);
  process.env.PI_CODING_AGENT_SESSION_DIR = '~/env-sessions';
  assert.deepEqual(await ids(), ['env']);
  process.env.PI_CODING_AGENT_SESSION_DIR = '~/missing-override';
  assert.deepEqual(await ids(), []);
  delete process.env.PI_CODING_AGENT_SESSION_DIR;
  fs.writeFileSync(settings, '{broken json');
  assert.deepEqual(await ids(), ['agent-fallback']);
});

test('Pi does not read a configured T3 directory, even through ancestor roots or junctions', async (t) => {
  const root = fixtureHome(t);
  write(root, '.t3/private.jsonl', jsonl([piHeader('private-default')]));
  write(root, 'private-t3/private.jsonl', jsonl([piHeader('private-custom')]));
  write(root, 'private-t3-sibling/safe.jsonl', jsonl([piHeader('public')]));
  process.env.WORK_REPORT_T3CODE_HOME = '~/private-t3';
  const ids = async () => (await listPi()).map((s) => s.id);
  process.env.PI_CODING_AGENT_SESSION_DIR = root;
  fs.symlinkSync(path.join(root, 'private-t3'), path.join(root, 'linked'), 'junction');
  assert.deepEqual(await ids(), ['public']);
  for (const dir of ['~/.t3', '~/private-t3', '~/linked']) {
    process.env.PI_CODING_AGENT_SESSION_DIR = dir;
    assert.deepEqual(await ids(), []);
  }
});

test('Codex combines native completed items and raw replies without losing repeated turns', () => {
  const phase = { phase: 'final_answer' };
  const time = (sec) => `2026-01-01T10:00:${sec}Z`;
  const s = parseCodex(jsonl([
    codexHeader('codex-synthetic'),
    event('thread_settings_applied', { thread_settings: { model: 'startup-model' } }, time('00')),
    event('task_started', { turn_id: 'turn-a' }, time('01')),
    { type: 'turn_context', timestamp: time('01'), payload: { turn_id: 'turn-a', model: 'first-model' } },
    rawMessage('user', 'raw-user-a', '', time('02'), { content: [
      { type: 'input_text', text: '<environment_context>injected</environment_context>' },
      { type: 'input_text', text: 'Repeat this\n' },
      { type: 'input_text', text: 'question' },
      { type: 'input_image', text: 'image metadata' },
    ] }),
    completed('UserMessage', 'turn-a', 'different-item-id', 'Repeat this\nquestion', time('03')),
    completed('AgentMessage', 'turn-a', 'event-comment-a', 'A commentary update', time('04'), { phase: 'commentary' }),
    rawMessage('assistant', 'raw-comment-a', 'A commentary update', time('04'), { phase: 'commentary' }),
    completed('AgentMessage', 'turn-a', 'reply-a', 'First reply', time('04'), phase),
    rawMessage('assistant', 'reply-a', 'First reply', time('05'), phase),
    event('task_complete', { turn_id: 'turn-a', last_agent_message: 'First reply' }, time('06')),
    event('task_started', { turn_id: 'turn-b' }, time('07')),
    { type: 'turn_context', timestamp: time('07'), payload: { turn_id: 'turn-b', model: 'latest-model' } },
    completed('UserMessage', 'turn-b', 'event-user-b', 'Repeat this\nquestion', time('08')),
    completed('AgentMessage', 'turn-b', 'event-reply-b', 'Event-only reply', time('09'), phase),
    event('task_complete', { turn_id: 'turn-b', last_agent_message: 'Event-only reply' }, time('10')),
  ]));
  assert.deepEqual(s.messages, [
    { role: 'user', ts: time('02'), text: 'Repeat this\n\nquestion' },
    { role: 'assistant', ts: time('04'), text: 'A commentary update' },
    { role: 'assistant', ts: time('05'), text: 'First reply' },
    { role: 'user', ts: time('08'), text: 'Repeat this\nquestion' },
    { role: 'assistant', ts: time('09'), text: 'Event-only reply' },
  ]);
  assert.equal(s.updated, time('10'));
  assert.equal(s.model, 'latest-model (test-provider)');
});

test('Codex excludes platform prompts and reasoning while preserving user markup and proper time ordering', () => {
  const reasoning = 'hidden reasoning';
  const meta = codexHeader('codex-filters');
  meta.payload.source = { subagent: {} };
  const s = parseCodex(jsonl([
    meta,
    rawMessage('developer', 'developer', 'Unwrapped system instruction', '2026-01-01T10:00:00Z'),
    rawMessage('assistant', 'hidden', `<thinking>${reasoning}`, '2026-01-01T10:01:00Z'),
    rawMessage('user', 'context', '# AGENTS.md instructions for /example/project\n\n<INSTRUCTIONS>project instructions</INSTRUCTIONS>', '2026-01-01T10:01:00Z'),
    rawMessage('user', 'abort', '<turn_aborted>control message</turn_aborted>', '2026-01-01T10:02:00Z'),
    rawMessage('user', 'real-user', '<example>legitimate markup</example>', '2026-01-01T10:05:00Z'),
    event('item_completed', { item: { type: 'Reasoning', content: [{ type: 'Text', text: reasoning }] } }, '2026-01-01T10:06:00Z'),
    { type: 'response_item', timestamp: '2026-01-01T10:06:00Z', payload: { type: 'reasoning', content: [{ type: 'reasoning_text', text: reasoning }] } },
    rawMessage('assistant', 'real-reply', 'Earlier reply', '2026-01-01T11:04:00+01:00'),
    rawMessage('assistant', 'another-reply', '', 'invalid', { content: [
      { type: 'output_text', text: `<thinking>${reasoning}</thinking>Reply with visible text` }, { type: 'reasoning_text', text: reasoning },
    ], timestamp: '2026-01-01T10:07:00Z' }),
  ]));
  assert.equal(typeof s.title, 'string');
  assert.deepEqual(s.messages, [
    { role: 'assistant', ts: '2026-01-01T11:04:00+01:00', text: 'Earlier reply' },
    { role: 'user', ts: '2026-01-01T10:05:00Z', text: '<example>legitimate markup</example>' },
    { role: 'assistant', ts: '2026-01-01T10:07:00Z', text: 'Reply with visible text' },
  ]);
  assert.equal(s.updated, '2026-01-01T10:07:00Z');
});

test('Codex discovers custom sessions and archives, keeping the latest duplicate and active ties', async (t) => {
  const root = fixtureHome(t);
  const put = (dir, id, stamp) => write(root, dir, jsonl([codexHeader(id, stamp)]));
  put('.codex/sessions/2026/01/01/rollout-default.jsonl', 'default');
  const active = put('native-codex/sessions/2026/01/01/rollout-active.jsonl', 'same');
  const newer = put('native-codex/archived_sessions/rollout-newer.jsonl', 'older-active', '2026-01-01T10:00:00.100Z');
  put('native-codex/sessions/2026/01/01/rollout-older.jsonl', 'older-active', '2026-01-01T10:00:00Z');
  put('native-codex/archived_sessions/rollout-copy.jsonl', 'same');
  put('native-codex/archived_sessions/rollout-unique.jsonl', 'archived-only');
  assert.deepEqual((await listCodex()).map((s) => s.id), ['default']);
  process.env.CODEX_HOME = '~/native-codex';
  const byId = new Map((await listCodex()).map((s) => [s.id, s.file]));
  assert.equal((await listCodex()).length, 3);
  assert.deepEqual([...byId.keys()].sort(), ['archived-only', 'older-active', 'same']);
  assert.equal(byId.get('same'), active);
  assert.equal(byId.get('older-active'), newer);
});

test('SESSION_LENS_HOME ignores native overrides and keeps Pi settings inside the isolated home', async (t) => {
  const root = fixtureHome(t);
  const isolated = path.join(root, 'iso');
  const defaultPi = '.pi/agent/sessions/workspace/default.jsonl';
  const codex = '.codex/sessions/2026/01/01/rollout-default.jsonl';
  const writePi = (base, file, id) => write(base, file, jsonl([piHeader(id)]));
  writePi(root, 'external-pi/session.jsonl', 'external-pi');
  write(root, codex, jsonl([codexHeader('external-codex')]));
  writePi(isolated, defaultPi, 'isolated-default');
  writePi(isolated, 'local-pi/session.jsonl', 'isolated-settings');
  write(isolated, codex, jsonl([codexHeader('isolated-codex')]));
  const settings = write(isolated, '.pi/agent/settings.json', '{"sessionDir":"~/local-pi"}');
  fs.symlinkSync(path.join(root, 'external-pi'), path.join(isolated, 'external-link'), 'junction');
  process.env.SESSION_LENS_HOME = isolated;
  process.env.PI_CODING_AGENT_DIR = root;
  process.env.PI_CODING_AGENT_SESSION_DIR = path.join(root, 'external-pi');
  process.env.CODEX_HOME = path.join(root, '.codex');
  const piIds = async () => (await listPi()).map((s) => s.id);
  const codexIds = async () => (await listCodex()).map((s) => s.id);

  assert.deepEqual(await piIds(), ['isolated-settings']);
  assert.deepEqual(await codexIds(), ['isolated-codex']);
  for (const sessionDir of [path.join(root, 'external-pi'), '~/external-link']) {
    fs.writeFileSync(settings, JSON.stringify({ sessionDir }));
    assert.deepEqual(await piIds(), ['isolated-default']);
  }

  // A symlink at a default store root must not bypass the isolation boundary.
  fs.rmSync(path.join(isolated, '.pi/agent/sessions'), { recursive: true });
  fs.symlinkSync(path.join(root, 'external-pi'), path.join(isolated, '.pi/agent/sessions'), 'junction');
  fs.rmSync(path.join(isolated, '.codex/sessions'), { recursive: true });
  fs.symlinkSync(path.join(root, '.codex/sessions'), path.join(isolated, '.codex/sessions'), 'junction');
  assert.deepEqual(await piIds(), []);
  assert.deepEqual(await codexIds(), []);
});
