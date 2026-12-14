import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { list, searchIndex } from '../src/adapters/orca.js';

const envelope = (result) => JSON.stringify({ ok: true, result });
const fakeId = (name) => `orca_session_id:${name}`;
const time = '2026-01-02T03:04:05.000Z';
const fakeHit = (fields = {}) => ({
  agent: 'codex', sessionId: 'native-abc123', title: 'Synthetic history', cwd: 'C:/Projects/demo/src',
  updatedAt: time, messageCount: 7, evidence: { snippet: '[needle] in synthetic text', role: 'assistant', timestamp: time },
  ...fields,
});
const page = (hits = [], cursor = null, truncated = {}) => envelope({
  kind: 'results', hits, page: { cursor, hasMore: cursor !== null }, truncated,
});
const recording = (calls, handler) => async (args) => {
  assert.deepEqual(args.slice(-3), ['--environment', 'local', '--json']);
  const command = args.slice(0, -3);
  calls.push(command);
  return handler(command);
};

test('Orca list joins workspace directories, filters and deduplicates agents, then reads only conversational entries', async () => {
  const calls = [];
  const warnings = [];
  const commands = recording(calls, (command) => {
    switch (command.slice(0, 2).join(' ')) {
      case 'agent list': return envelope({ agents: [
        { orcaSessionId: fakeId('readable'), worktreeId: 'tree-1', title: 'Old label', updatedAt: '2025-01-01T00:00:00Z' },
        { orcaSessionId: fakeId('readable'), worktreeId: 'tree-1', title: 'Synthetic chat', agent: 'codex', kind: 'chat',
          state: 'done', updatedAt: Date.parse(time), lastAssistantMessage: 'This cache is not the transcript' },
        { orcaSessionId: fakeId('unreadable'), worktreeId: 'tree-1', title: 'Broken fixture', updatedAt: time },
        { orcaSessionId: fakeId('outside'), worktreeId: 'tree-2', updatedAt: time },
        { orcaSessionId: fakeId('id-filtered'), worktreeId: 'tree-1', updatedAt: time },
        { orcaSessionId: null }, { orcaSessionId: '--pairing-code' }, null,
      ], truncated: false });
      case 'worktree list': return envelope({ worktrees: [
        { id: 'tree-1', path: 'c:\\projects\\demo\\branch' },
        { id: 'tree-2', path: 'C:/Projects/demo-sibling' },
      ] });
      case 'agent read': {
        if (command[2] === `--id=${fakeId('unreadable')}`) {
          throw Object.assign(new Error('sensitive subprocess command'), {
            stdout: JSON.stringify({ ok: false, error: { code: 'agent_no_transcript', message: 'private message/ID/path' } }),
          });
        }
        assert.deepEqual(command, ['agent', 'read', `--id=${fakeId('readable')}`, '--limit', '100']);
        return envelope({ orcaSessionId: 'readable', kind: 'chat', agent: 'codex', state: 'working', limited: true,
          entries: [
            { kind: 'message', role: 'user', text: '  测试问题  ' },
            { kind: 'tool', name: 'tool name' },
            { kind: 'message', role: 'system', text: 'system status' },
            { kind: 'message', role: 'assistant', text: '', tools: [{}] },
            { kind: 'message', role: 'assistant', text: 'A synthetic response', timestamp: '2026-01-02T11:04:05+08:00' },
            { kind: 'message', role: 'user', text: { not: 'a string' } },
            null,
          ] });
      }
      default: assert.fail('unexpected Orca command');
    }
  });
  const rows = await list({ ids: ['orca:orca_session_id:READ', 'orca_session_id:unre', 'orca_session_id:outside'],
    cwd: 'C:/Projects/demo/', warn: (m) => warnings.push(m), run: commands });
  assert.deepEqual(rows, [{
    id: fakeId('readable'), source: 'orca', title: 'Synthetic chat', cwd: 'c:\\projects\\demo\\branch', model: '',
    updated: time, file: '',
    messages: [{ role: 'user', ts: '', text: '  测试问题  ' }, { role: 'assistant', ts: time, text: 'A synthetic response' }],
    meta: { agent: 'codex', kind: 'chat', state: 'working', limited: 'true' },
  }]);
  assert.deepEqual(calls.map((c) => c.slice(0, 2).join(' ')), ['agent list', 'worktree list', 'agent read', 'agent read']);
  assert.match(warnings.join(' '), /1 个 Orca 会话未能读取/);
  assert.match(warnings.join(' '), /100 条最新条目/);
  assert.doesNotMatch(warnings.join(' '), /sensitive|private|unreadable/);
});

test('Orca metadata-only list never reads transcripts and handles missing cwd and invalid or empty lists', async () => {
  const calls = [];
  const warnings = [];
  const run = recording(calls, (command) => {
    if (command[0] === 'agent') return envelope({ agents: [
      { orcaSessionId: fakeId('listed'), title: 'A visible agent', worktreeId: 'unknown', updatedAt: time },
      { orcaSessionId: fakeId('folder'), title: 'Inside a folder workspace', worktreeId: 'folder:abc' },
    ] });
    if (command[1] === 'list') return envelope({ worktrees: [] });
    if (command.includes('--worktree=id:folder:abc')) return envelope({ worktree: { id: 'folder:abc', path: 'D:/Fixture' } });
    return envelope({ worktree: { id: 'not-the-workspace', path: 'D:/Other' } });
  });
  const rows = await list({ metadataOnly: true, run, warn: (m) => warnings.push(m) });
  assert.deepEqual(rows.map(({ cwd, messages }) => ({ cwd, messages })), [
    { cwd: '', messages: [] }, { cwd: 'D:/Fixture', messages: [] },
  ]);
  assert.deepEqual(calls.map((c) => c.slice(0, 2)), [['agent', 'list'], ['worktree', 'list'], ['worktree', 'show'], ['worktree', 'show']]);
  assert.match(warnings.join(' '), /未取得 1 个工作区/);
  assert.deepEqual(await list({ run: () => envelope({ agents: [] }) }), []);
  assert.deepEqual(await list({ run: () => '{invalid-json-secret', warn: (msg) => warnings.push(msg) }), []);
  assert.match(warnings.join(' '), /格式不兼容/);
  assert.doesNotMatch(warnings.join(' '), /secret/);
});

test('Orca transcript reads are bounded in concurrency and count', async () => {
  const rows = Array.from({ length: 102 }, (_, i) => ({ orcaSessionId: fakeId(String(i)), updatedAt: i * 1000 }));
  const warnings = [];
  const attempted = [];
  let active = 0;
  let parallel = 0;
  const sessions = await list({ warn: (msg) => warnings.push(msg), run: async (args) => {
    if (args[1] === 'list') return envelope({ agents: rows });
    assert.equal(args[1], 'read');
    attempted.push(args[2].slice('--id='.length));
    active++;
    parallel = Math.max(parallel, active);
    await Promise.resolve();
    active--;
    return envelope({ entries: [{ kind: 'message', role: 'assistant', text: 'synthetic' }] });
  } });
  assert.equal(parallel, 3);
  assert.equal(sessions.length, 100);
  assert.deepEqual(sessions.map((s) => s.id), attempted);
  assert.equal(attempted[0], fakeId('101'));
  assert.equal(attempted.at(-1), fakeId('2'));
  assert.match(warnings.join(' '), /最近 100 个/);
});

test('Orca index must be enabled and never falls back if the status is disabled or unreadable', async () => {
  for (const [status, message] of [
    [{ enabled: false, phase: 'idle', secret: 'private settings' }, /设置.*Agent Session History/],
    [{ enabled: 'false' }, /格式不兼容/],
  ]) {
    const calls = [];
    const warnings = [];
    const candidates = await searchIndex({ queries: ['needle'], warn: (m) => warnings.push(m),
      run: recording(calls, () => envelope(status)) });
    assert.deepEqual(candidates, []);
    assert.deepEqual(calls, [['search', '--index-status']]);
    assert.match(warnings.join(' '), message);
    assert.doesNotMatch(warnings.join(' '), /private/);
  }
  const calls = [];
  assert.deepEqual(await searchIndex({ queries: ['', '  ', '\0'], run: recording(calls, () => '') }), []);
  assert.deepEqual(calls, []);
});

test('Orca index paginates provider candidates and preserves independent snippet-only evidence', async () => {
  const warnings = [];
  const calls = [];
  const query = '--environment remote; 中文 & no-shell';
  const cursor = '--pairing-code=not-a-flag';
  const commands = recording(calls, (command) => {
    if (command[1] === '--index-status') return envelope({ enabled: true, phase: 'degraded' });
    if (!command.includes(`--cursor=${cursor}`)) return page([
      fakeHit({ cwd: 'C:/Projects/demo-plus', source: { presence: 'present', filePath: 'C:/unrelated' } }),
      fakeHit({ cwd: null }),
      fakeHit({ sessionId: 'different-id' }),
      fakeHit({ evidence: { role: 'tool', snippet: 'not conversation' } }),
      fakeHit({ evidence: null }),
      fakeHit({ evidence: { role: 'user', snippet: '   ' } }),
      null,
    ], cursor, { candidates: true });
    return page([
      fakeHit({ source: { presence: 'present', filePath: 'C:/no-read/no-such-transcript.jsonl' }, resumeCommand: 'NEVER EXECUTE' }),
      fakeHit({ sessionId: 'native-abcdef', source: { presence: 'present', filePath: 'orca:logical/transcript' } }),
      fakeHit({ sessionId: 'native-abc333', source: { presence: 'missing', filePath: '/no/read/missing' } }),
    ]);
  });
  const candidates = await searchIndex({ queries: [query, query], ids: ['orca:NATIVE-ABC'], cwd: 'c:\\projects\\DEMO',
    warn: (m) => warnings.push(m), run: commands });
  assert.deepEqual(calls, [
    ['search', '--index-status'],
    ['search', `--query=${query}`, '--scope', 'conversation', '--limit', '100'],
    ['search', `--query=${query}`, '--scope', 'conversation', '--limit', '100', `--cursor=${cursor}`],
  ]);
  assert.equal(candidates.length, 3);
  assert.deepEqual(candidates[0], { source: 'orca', agent: 'codex', sessionId: 'native-abc123', title: 'Synthetic history',
    cwd: 'C:/Projects/demo/src', updated: time, messageCount: 7, query, file: 'C:/no-read/no-such-transcript.jsonl',
    evidence: { snippet: '[needle] in synthetic text', role: 'assistant', timestamp: time } });
  assert.ok(candidates.slice(1).every((candidate) => !Object.hasOwn(candidate, 'file')));
  assert.ok(!JSON.stringify(candidates).includes('NEVER EXECUTE'));
  assert.match(warnings.join(' '), /未就绪或覆盖不完整/);
  assert.match(warnings.join(' '), /搜索覆盖或片段受限/);
});

test('Orca index warns when a returned scope is incomplete even without page truncation', async () => {
  const warnings = [];
  const result = await searchIndex({ queries: ['needle'], warn: (msg) => warnings.push(msg), run: (args) => {
    if (args[1] === '--index-status') return envelope({ enabled: true, phase: 'current' });
    return envelope({ kind: 'results', hits: [], page: { cursor: null, hasMore: false }, truncated: {},
      hosts: [{ executionHostId: 'private-host-identifier', outcome: 'unreachable' }] });
  } });
  assert.deepEqual(result, []);
  assert.match(warnings.join(' '), /覆盖或片段受限/);
  assert.doesNotMatch(warnings.join(' '), /private-host/);
});

test('Orca index deduplicates agent and session per query across pages without losing first evidence', async () => {
  const candidates = await searchIndex({ queries: ['needle', 'second'], run: (args) => {
    if (args[1] === '--index-status') return envelope({ enabled: true, phase: 'current' });
    if (!args.includes('--cursor=next')) return page([fakeHit()], 'next');
    return page([
      fakeHit({ evidence: { snippet: 'later evidence', role: 'user' } }),
      fakeHit({ agent: 'pi', evidence: { snippet: 'different provider', role: 'user' } }),
    ]);
  } });
  assert.deepEqual(candidates.map(({ agent, query, evidence }) => [agent, query, evidence.snippet]), [
    ['codex', 'needle', '[needle] in synthetic text'], ['pi', 'needle', 'different provider'],
    ['codex', 'second', '[needle] in synthetic text'], ['pi', 'second', 'different provider'],
  ]);
});

test('Orca index caps pagination, detects invalidated cursors, and preserves successful pages', async () => {
  for (const [nextPage, pages, returned, message] of [
    [(i) => page([fakeHit({ sessionId: `session-${i}` })], `cursor-${i}`), 5, 5, /最多读取 5 页/],
    [() => page([fakeHit()], 'same-cursor'), 2, 1, /缺少有效的新游标/],
    [(i) => i === 1 ? page([fakeHit()], 'cursor-1') : envelope({ kind: 'stale-cursor' }), 2, 1, /分页已失效/],
    [(i) => i === 1 ? page([fakeHit()], 'cursor-1') : envelope({ kind: 'unavailable', reason: 'disabled' }), 2, 0, /索引未启用/],
  ]) {
    const warnings = [];
    let calls = 0;
    const candidates = await searchIndex({ queries: ['anything'], warn: (m) => warnings.push(m), run: (args) => {
      if (args[1] === '--index-status') return envelope({ enabled: true, phase: 'current' });
      return nextPage(++calls);
    } });
    assert.equal(calls, pages);
    assert.equal(candidates.length, returned);
    assert.match(warnings.join(' '), message);
  }
});

test('Orca subprocess uses a native executable and exact argv and never inherits pairing', () => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'session-lens-orca-'));
  const query = '--help "two words" &|; 中文\nnext line';
  const moduleUrl = new URL('../src/adapters/orca.js', import.meta.url).href;
  try {
    // Node is the portable native test executable; its first `search` argument names this synthetic script.
    writeFileSync(path.join(cwd, 'search'), `
      const args = process.argv.slice(2);
      if (args.slice(-3).join(' ') !== '--environment local --json' || process.env.ORCA_ENVIRONMENT || process.env.ORCA_PAIRING_CODE) {
        throw new Error('remote selection was not removed');
      }
      let result;
      if (args[0] === '--index-status') result = { enabled: true, phase: 'current' };
      else {
        if (args[0] !== ${JSON.stringify(`--query=${query}`)}) throw new Error('query argument did not round trip');
        result = ${JSON.stringify({ kind: 'results', hits: [fakeHit()], page: { cursor: null, hasMore: false }, truncated: {} })};
      }
      console.log(JSON.stringify({ ok: true, result }));
    `);
    const script = `import { searchIndex } from ${JSON.stringify(moduleUrl)};
      const warnings = [];
      const hits = await searchIndex({ queries: [${JSON.stringify(query)}], required: true, warn: (m) => warnings.push(m) });
      console.log(JSON.stringify({ count: hits.length, warnings }));`;
    const invoke = (extra) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd, encoding: 'utf8', timeout: 15_000,
      env: { ...process.env, SESSION_LENS_HOME: cwd, SESSION_LENS_ORCA_COMMAND: '', ORCA_CLI_COMMAND: process.execPath,
        ORCA_ENVIRONMENT: 'fake-remote', ORCA_PAIRING_CODE: 'fake-pairing', ...extra },
    }));
    assert.deepEqual(invoke({ SESSION_LENS_ORCA_COMMAND: process.execPath }), { count: 1, warnings: [] });
    const isolated = invoke({});
    assert.equal(isolated.count, 0);
    assert.match(isolated.warnings.join(' '), /SESSION_LENS_HOME/);
    const missing = invoke({ SESSION_LENS_ORCA_COMMAND: path.join(cwd, 'missing-native-executable') });
    assert.equal(missing.count, 0);
    assert.match(missing.warnings.join(' '), /未找到 Orca CLI/);
    assert.doesNotMatch(missing.warnings.join(' '), /missing-native-executable|fake-remote/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('Orca CLI search keeps provider candidates separate from exact transcript hits', () => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'session-lens-orca-cli-'));
  const cli = fileURLToPath(new URL('../bin/session-lens.mjs', import.meta.url));
  try {
    writeFileSync(path.join(cwd, 'agent'), `
      let result;
      if (process.argv[2] === 'list') result = { agents: [{
        orcaSessionId: ${JSON.stringify(fakeId('visible'))}, title: 'Synthetic visible session', updatedAt: ${JSON.stringify(time)},
      }] };
      else if (process.argv[2] === 'read') result = { entries: [{ kind: 'message', role: 'user', text: 'exact needle' }] };
      console.log(JSON.stringify({ ok: true, result }));
    `);
    writeFileSync(path.join(cwd, 'search'), `
      const result = process.argv.includes('--index-status') ? { enabled: true, phase: 'current' }
        : ${JSON.stringify({ kind: 'results', hits: [fakeHit()], page: { cursor: null, hasMore: false }, truncated: {} })};
      console.log(JSON.stringify({ ok: true, result }));
    `);
    const invoke = (...args) => JSON.parse(execFileSync(process.execPath, [cli, '-s', 'orca', '--json', ...args], {
      cwd, encoding: 'utf8', timeout: 15_000, env: { ...process.env, SESSION_LENS_HOME: cwd, SESSION_LENS_ORCA_COMMAND: process.execPath },
    }));
    const literal = invoke('--search', 'needle');
    assert.equal(literal.scanned.sessions, 1);
    assert.equal(literal.matches[0].sessionId, fakeId('visible'));
    assert.equal(literal.matches[0].hits[0].text, 'exact needle');
    assert.equal(literal.indexedMatches[0].sessionId, 'native-abc123');
    assert.equal(literal.indexedMatches[0].evidence.snippet, '[needle] in synthetic text');
    assert.ok(!Object.hasOwn(literal.indexedMatches[0], 'hits'));
    const regex = invoke('--search', 're:/exact n[e]+dle/');
    assert.equal(regex.matches[0].hits[0].text, 'exact needle');
    assert.deepEqual(regex.indexedMatches, []);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
