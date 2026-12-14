import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCli } from '../src/cli.js';
import { compilePatterns } from '../src/search.js';

function fixtures(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'session-lens-retrieval-'));
  const old = process.env.SESSION_LENS_HOME;
  process.env.SESSION_LENS_HOME = home;
  t.after(() => {
    if (old == null) delete process.env.SESSION_LENS_HOME;
    else process.env.SESSION_LENS_HOME = old;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const mention = 'long-message-token';
  const ws = 'C:\\Workspace\\App\\worktree';
  for (const [id, cwd, updated] of [
    ['sample', ws, '2026-09-01T08:00:00+08:00'],
    ['sample-other', 'C:/Workspace/App-old', '2026-09-01T05:00:00Z'],
  ]) {
    const dir = path.join(home, 'AppData/Roaming/AionUi/aionui/aionrs-sessions/sessions', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
      id, cwd, updated, messages: [
        { role: 'user', content: 'x'.repeat(210) + ' context-tail ' + 'x'.repeat(64) },
        { role: 'assistant', content: `${'x'.repeat(512)}${mention} [${id} only]` },
        { role: 'user', content: `${mention} second hit` },
      ],
    }));
  }
  const root = path.join(home, '.pi/agent/sessions/workspace');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'pi-fixture.jsonl'), [
    { type: 'session', id: 'pi-fixture', timestamp: '2026-09-01T03:00:00Z', cwd: ws },
    { type: 'message', timestamp: '2026-09-01T03:01:00Z', message: { role: 'user', content: `${mention} from pi` } },
  ].map((r) => JSON.stringify(r)).join('\n'));
  return mention;
}

async function cli(args) {
  const stdout = [], stderr = [];
  const log = console.log, error = console.error;
  console.log = (...a) => stdout.push(a.join(' '));
  console.error = (...a) => stderr.push(a.join(' '));
  try { return { code: await runCli(args), stdout: stdout.join('\n'), stderr: stderr.join('\n') }; }
  finally { console.log = log; console.error = error; }
}

test('CLI: 跨来源 JSON 列表、去重、真实会话时间排序和 cwd 目录边界', async (t) => {
  fixtures(t);
  const out = await cli(['-s', 'aionui', '-s', 'pi', '-s', 'pi', '--list', '--json', '--cwd', 'c:/workspace/APP']);
  assert.equal(out.code, 0);
  const rows = JSON.parse(out.stdout);
  assert.deepEqual(rows.map((s) => s.sessionId), ['pi-fixture', 'sample']);
  assert.ok(rows.every((s) => !('recent' in s) && !('messages' in s) && !('taskBoard' in s)));
});

test('CLI: 查看优先精确 ID，歧义时报错，带来源的多个 ID 均生效', async (t) => {
  fixtures(t);
  const base = ['-s', 'aionui', '-s', 'pi', '--json'];
  const exact = await cli([...base, '-i', 'SAMPLE']);
  assert.equal(exact.code, 0);
  assert.equal(JSON.parse(exact.stdout).sessionId, 'sample');
  const listed = await cli([...base, '--list', '-i', 'sample']);
  assert.deepEqual(JSON.parse(listed.stdout).map((s) => s.sessionId), ['sample']);
  const ambiguous = await cli([...base, '-i', 'samp']);
  assert.equal(ambiguous.code, 1);
  assert.match(ambiguous.stderr, /匹配 2 条/);
  const both = await cli([...base, '-i', 'aionui:sample', '-i', 'pi:pi-fi']);
  assert.equal(both.code, 0);
  assert.deepEqual(JSON.parse(both.stdout).map((s) => s.source), ['aionui', 'pi']);
  const searchExact = await cli([...base, '--search', 'long-message-token', '-i', 'sample']);
  assert.deepEqual(JSON.parse(searchExact.stdout).matches.map((s) => s.sessionId), ['sample']);
  const exactWithoutHit = await cli([...base, '--search', 'sample-other only', '-i', 'sample']);
  assert.equal(exactWithoutHit.code, 1);
  assert.deepEqual(JSON.parse(exactWithoutHit.stdout).matches, []);
});

test('CLI: 末尾命中保留原文，上下文按独立长度，扫描计数只算目标会话', async (t) => {
  const needle = fixtures(t);
  const config = ['--search', 'not-present', needle, '-s', 'aionui', '-s', 'pi', '-i', 'aionui:sample-o', '-i', 'pi:pi-fi', '--limit', '1', '--context', '1', '--chars', '24', '--ctx-chars', '240'];
  const json = await cli([...config, '--json']);
  assert.equal(json.code, 0);
  const result = JSON.parse(json.stdout);
  assert.deepEqual(result.query.ids, ['aionui:sample-o', 'pi:pi-fi']);
  assert.equal(result.scanned.sessions, 2);
  assert.deepEqual(result.matches.map((s) => s.sessionId), ['sample-other', 'pi-fixture']);
  assert.equal(result.matches[0].totalHits, 2);
  const [hit] = result.matches[0].hits;
  assert.ok(hit.text.includes(needle));
  assert.ok(hit.before[0].text.includes('context-tail'));
  const pretty = await cli(config);
  assert.match(pretty.stdout, /context-tail/);
  assert.match(pretty.stdout, /仅显示前 1 条命中/);
  const list = await cli([...config, '--list', '--json']);
  assert.ok(JSON.parse(list.stdout).matches.every((m) => !('hits' in m)));
});

test('CLI: 空搜索结果 JSON 和文本返回相同退出码，坏正则是参数错误', async (t) => {
  fixtures(t);
  const noHit = await cli(['-s', 'pi', '--search', 'no-such-token', '--json']);
  assert.equal(noHit.code, 1);
  assert.deepEqual(JSON.parse(noHit.stdout).matches, []);
  for (const p of ['re:/unclosed', 're:/x/z', 're:/x/ii']) {
    const err = await cli(['-s', 'pi', '--search', p]);
    assert.equal(err.code, 2);
    assert.match(err.stderr, /无效正则/);
  }
});

test('查询保留原文的 Unicode 命中、支持字面通配符和 sticky 正则', () => {
  const p = (s) => compilePatterns([s])[0];
  assert.deepEqual(p('CAFÉ').test('x cafe\u0301!'), { matched: 'cafe\u0301', index: 2 });
  assert.deepEqual(p('istanbul').test('x İstanbul!'), { matched: 'İstanbul', index: 2 });
  assert.deepEqual(p('café').test('x cafe!'), { matched: 'cafe', index: 2 });
  assert.equal(p('x?z').test('x🌍z').matched, 'x🌍z');
  assert.equal(p('FND-*').test('!FND-071').matched, 'FND-071');
  assert.equal(p('*').test('line one\nline two').matched, 'line one\nline two');
  assert.equal(p('a\\?b\\*').test('!a?b*').matched, 'a?b*');
  assert.equal(p('\\\\server\\share').test('path: \\\\server\\share').matched, '\\\\server\\share');
  const sticky = p('re:/a/y');
  assert.equal(sticky.test('ba'), null);
  assert.equal(sticky.test('ab').matched, 'a');
  assert.equal(sticky.test('ab').matched, 'a');
});

test('前导与多个 * 在长日志上无命中仍能及时返回', () => {
  const [p] = compilePatterns(['*log?*log?*not-found']);
  const text = 'log-'.repeat(20_000);
  assert.equal(p.test(text), null);
  const [q] = compilePatterns(['*ok*after?']);
  assert.equal(q.test('prefix ok\nnext after!').matched, 'ok\nnext after!');
});
