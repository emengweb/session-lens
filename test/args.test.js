import test from 'node:test';
import assert from 'node:assert/strict';
import { parseArgs } from '../src/args.js';

test('默认参数', () => {
  const o = parseArgs(['-s', 'aionui']);
  assert.equal(o.source, 'aionui');
  assert.equal(o.last, 6);
  assert.equal(o.chars, 4000);
  assert.equal(o.role, 'any');
  assert.equal(o.list, false);
});

test('全量参数', () => {
  const o = parseArgs(['--source', 'pi', '-n', '3', '--chars', '800', '-t', 'RT-PRE-01', '-r', 'lead', '-i', 'abc', '--cwd', 'D:/x', '-l', '--json']);
  assert.equal(o.source, 'pi');
  assert.equal(o.last, 3);
  assert.equal(o.chars, 800);
  assert.equal(o.team, 'RT-PRE-01');
  assert.equal(o.role, 'lead');
  assert.equal(o.id, 'abc');
  assert.equal(o.cwd, 'D:/x');
  assert.equal(o.list, true);
  assert.equal(o.json, true);
});

test('缺少 --source 报错', () => {
  assert.throws(() => parseArgs([]), /--source/);
});

test('非法来源报错', () => {
  assert.throws(() => parseArgs(['-s', 'chatgpt']), /--source/);
});

test('-n 非正整数报错', () => {
  assert.throws(() => parseArgs(['-s', 'pi', '-n', '0']), /≥ 1/);
  assert.throws(() => parseArgs(['-s', 'pi', '-n', 'x']), /≥ 1/);
});

test('--context 允许 0，--ctx-chars 最小 20', () => {
  assert.equal(parseArgs(['-s', 'pi', '--context', '0']).context, 0);
  assert.throws(() => parseArgs(['-s', 'pi', '--ctx-chars', '10']), /≥ 20/);
});

test('未知参数报错', () => {
  assert.throws(() => parseArgs(['-s', 'pi', '--wat']), /未知参数/);
});

test('缺值报错', () => {
  assert.throws(() => parseArgs(['-s']), /缺少值/);
});

test('--help 与 --sources 不要求 source', () => {
  assert.equal(parseArgs(['--help']).help, true);
  assert.equal(parseArgs(['--sources']).listSources, true);
});

test('多个来源、ID 和 pattern；允许用等号查询以连字符开头的文本', () => {
  const o = parseArgs(['--search', 'first', 'second', '--search=--help', '-s', 'Orca', '-s', 't3code', '-s', 'orca', '-i', 'abc', '-i', 't3code:DEF']);
  assert.deepEqual(o.search, ['first', 'second', '--help']);
  assert.deepEqual(o.sources, ['orca', 't3code']);
  assert.deepEqual(o.ids, ['abc', 't3code:DEF']);
});

test('拒绝伪整数、无效角色、被下一个选项占用的值和未知的附加来源', () => {
  for (const n of ['12x', '1.5', '9007199254740993', '-3']) {
    assert.throws(() => parseArgs(['-s', 'pi', '--limit', n]), /整数/);
  }
  assert.throws(() => parseArgs(['-s', 'pi', '-s', 'oops']), /--source/);
  assert.throws(() => parseArgs(['-s', 'pi', '--role', 'assistant']), /--role/);
  assert.throws(() => parseArgs(['--search', '--json']), /缺少值/);
  assert.throws(() => parseArgs(['--search= ']), /缺少值/);
});
