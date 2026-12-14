/** Orca — 只通过本机 Orca CLI 读取可见会话与可选的历史索引。 */
import { execFile } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { cwdMatches, sessionIdMatches } from '../core.js';

const exec = promisify(execFile);
const READ_LIMIT = 100; // Orca agent read 的最新记录上限，无游标。
const CLI_CONCURRENCY = 3;
const MAX_SESSIONS_TO_READ = 100;
const MAX_WORKSPACE_LOOKUPS = 30;
const MAX_INDEX_PAGES = 5;
const DISABLED_INDEX = 'Orca 会话历史索引未启用；可在 Orca 设置 → Agent Session History 中手动启用';
const BAD_RESPONSE = 'Orca CLI 响应格式不兼容；请检查 Orca CLI 版本';
const MISSING_CLI = '未找到 Orca CLI；请安装 Orca CLI 或设置 SESSION_LENS_ORCA_COMMAND 指向原生可执行文件';

const isObject = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const str = (v) => typeof v === 'string' ? v : '';
const conversationRole = (v) => v === 'user' || v === 'assistant';
const isAbsoluteFilePath = (v) => /^(?:\/|[a-z]:[\\/]|\\\\)/i.test(v) && !/[\x00-\x1f]/.test(v);

function timestamp(value) {
  const ms = typeof value === 'number' ? value : Date.parse(str(value));
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

function resolveExecutable(command) {
  const windows = process.platform === 'win32';
  if (windows) {
    if (!path.extname(command)) command += '.exe';
    if (path.extname(command).toLowerCase() !== '.exe') return '';
  }
  const candidates = path.isAbsolute(command) ? [command]
    : path.basename(command) !== command ? []
      : (process.env.PATH || '').split(path.delimiter)
        .map((dir) => dir.replace(/^"(.*)"$/, '$1'))
        .filter((dir) => path.isAbsolute(dir))
        .map((dir) => path.join(dir, command));
  for (const file of candidates) {
    try {
      if (!statSync(file).isFile()) continue;
      accessSync(file, constants.X_OK);
      return file;
    } catch { /* 继续在 PATH 中查找原生可执行文件 */ }
  }
  return '';
}

function runner({ run, warn, required }) {
  if (run) return run; // 只注入 subprocess 层，仍走同样的参数和 JSON 校验。
  const override = process.env.SESSION_LENS_ORCA_COMMAND;
  if (process.env.SESSION_LENS_HOME && !override) {
    if (required) warn?.('SESSION_LENS_HOME 已启用目录隔离；Orca 仅在显式设置 SESSION_LENS_ORCA_COMMAND 时可用');
    return null;
  }
  // Linux 同名的 `orca` 通常是 GNOME 屏幕阅读器。
  const cli = resolveExecutable(override || process.env.ORCA_CLI_COMMAND
    || (process.env.ORCA_DEV_REPO_ROOT ? 'orca-dev' : process.platform === 'linux' ? 'orca-ide' : 'orca'));
  if (!cli) {
    if (required || override) warn?.(MISSING_CLI);
    return null;
  }
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(?:ORCA_ENVIRONMENT|ORCA_PAIRING_CODE)$/i.test(key)));
  return async (args) => (await exec(cli, args, {
    env, encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024,
    windowsHide: true, shell: false,
  })).stdout;
}

async function request(run, ...args) {
  let stdout;
  let failure;
  try {
    stdout = await run([...args, '--environment', 'local', '--json']);
  } catch (e) {
    failure = e;
    stdout = e?.stdout;
  }
  let doc;
  if (typeof stdout === 'string') {
    try { doc = JSON.parse(stdout); } catch { /* 不传播原始 CLI 输出或 JSON.parse 错误（可能含会话内容） */ }
  }
  switch (doc?.error?.code) {
    case 'runtime_unavailable': throw new Error('无法连接本机 Orca；请确认 Orca 已在运行');
    case 'runtime_access_denied': throw new Error('无法连接本机 Orca；请检查运行权限');
    case 'agent_no_transcript': throw new Error('Orca 未提供可读的会话记录');
  }
  if (failure?.code === 'ENOENT') throw new Error(MISSING_CLI);
  if (failure?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new Error('Orca CLI 响应超出大小限制');
  if (failure?.killed) throw new Error('本机 Orca CLI 请求超时');
  if (failure || doc?.ok === false) throw new Error('Orca CLI 请求失败；请确认本机 Orca 已在运行且 CLI 支持该命令');
  if (doc?.ok !== true || !isObject(doc.result)) throw new Error(BAD_RESPONSE);
  return doc.result;
}

function idMatches(id, ids) {
  return !ids.length || ids.some((prefix) => sessionIdMatches(id, prefix, 'orca'));
}

// `agent read` may return a bare Orca ID while `agent list` returned a copyable ID.
function agentKey(value) {
  return /^(?:orca_session_id:)?([a-z0-9][\w-]*)$/i.exec(str(value))?.[1].toLowerCase() || '';
}

async function eachWithLimit(values, visit) {
  let cursor = 0;
  async function worker() {
    while (cursor < values.length) {
      const i = cursor++;
      await visit(values[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(CLI_CONCURRENCY, values.length) }, worker));
}

async function workspacePaths(run, ids, warn) {
  const paths = new Map();
  if (!ids.length) return paths;
  try {
    const result = await request(run, 'worktree', 'list', '--limit', '1000');
    if (!Array.isArray(result.worktrees)) throw new Error(BAD_RESPONSE);
    for (const worktree of result.worktrees) {
      if (str(worktree?.id) && str(worktree.path)) paths.set(worktree.id, worktree.path);
    }
  } catch { /* 某些版本不能批量读取时，尝试对具体的工作区作有界查询。 */ }
  // `worktree list` 不包含 folder workspace；用同一个 Orca 工作区 ID 查元数据。
  const missing = ids.filter((id) => !paths.has(id));
  await eachWithLimit(missing.slice(0, MAX_WORKSPACE_LOOKUPS), async (id) => {
    try {
      const { worktree } = await request(run, 'worktree', 'show', `--worktree=id:${id}`);
      if (worktree?.id === id && str(worktree.path)) paths.set(id, worktree.path);
    } catch { /* 不猜测缺失的目录；在下方汇总。 */ }
  });
  const unresolved = missing.filter((id) => !paths.has(id)).length;
  if (unresolved) warn?.(`Orca 未取得 ${unresolved} 个工作区的目录；按 cwd 筛选可能漏掉会话`);
  return paths;
}

function sessionFromAgent(agent, cwd) {
  return {
    id: agent.orcaSessionId,
    source: 'orca',
    title: str(agent.title) || str(agent.workspace),
    cwd,
    model: str(agent.model),
    updated: timestamp(agent.updatedAt),
    file: '',
    messages: [],
    meta: { agent: str(agent.agent), kind: str(agent.kind), state: str(agent.state) },
  };
}

/** `agent list` 可见的会话。目录缺失时用 Orca 工作区根目录（不一定是进程 cwd）。 */
export async function list({ ids = [], id, cwd = '', warn, required = false, metadataOnly = false, run } = {}) {
  const invoke = runner({ run, warn, required });
  if (!invoke) return [];
  const prefixes = ids.length ? ids : id ? [id] : [];
  let result;
  try {
    result = await request(invoke, 'agent', 'list');
    if (!Array.isArray(result.agents)) throw new Error(BAD_RESPONSE);
  } catch (e) {
    warn?.(e.message);
    return [];
  }
  if (result.truncated === true) warn?.('Orca 会话列表受限，未覆盖全部可见会话');
  const agents = result.agents.filter((a) => agentKey(a?.orcaSessionId) && idMatches(a.orcaSessionId, prefixes));
  const worktreeIds = [...new Set(agents.filter((a) => !str(a.cwd)).map((a) => str(a.worktreeId)).filter(Boolean))];
  const paths = await workspacePaths(invoke, worktreeIds, warn);
  const seen = new Set();
  const sessions = agents.map((a) => sessionFromAgent(a, str(a.cwd) || paths.get(a.worktreeId) || ''))
    .filter((s) => cwdMatches(s.cwd, cwd))
    .sort((a, b) => b.updated.localeCompare(a.updated))
    // 同一会话可能出现在两个 pane；只读取一次，优先保留最新的元数据。
    .filter((s) => {
      const key = agentKey(s.id);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  if (metadataOnly) return sessions;

  const selected = sessions.slice(0, MAX_SESSIONS_TO_READ);
  if (sessions.length > selected.length) warn?.(`Orca 本次只读取最近 ${MAX_SESSIONS_TO_READ} 个可见会话；可按 ID 或 cwd 缩小范围`);
  const readable = [];
  let limited = 0;
  let failures = 0;
  let firstFailure = '';
  await eachWithLimit(selected, async (s, i) => {
    try {
      const body = await request(invoke, 'agent', 'read', `--id=${s.id}`, '--limit', String(READ_LIMIT));
      if (!Array.isArray(body.entries) || (body.orcaSessionId != null && agentKey(body.orcaSessionId) !== agentKey(s.id))) {
        throw new Error(BAD_RESPONSE);
      }
      // 保留 Orca 已排序的条目顺序；CLI 没给每条消息时间时不伪造时间。
      for (const entry of body.entries) {
        if (entry?.kind === 'message' && conversationRole(entry.role) && str(entry.text).trim()) {
          s.messages.push({ role: entry.role, ts: timestamp(entry.timestamp), text: entry.text });
        }
      }
      if (!s.updated) s.updated = s.messages.findLast((m) => m.ts)?.ts || '';
      s.meta.agent = str(body.agent) || s.meta.agent;
      s.meta.state = str(body.state);
      s.meta.limited = String(body.limited === true);
      if (body.limited === true) limited++;
      readable[i] = s;
    } catch (e) {
      failures++;
      firstFailure ||= e.message;
    }
  });
  if (failures) warn?.(`${failures} 个 Orca 会话未能读取：${firstFailure}`);
  if (limited) warn?.(`${limited} 个 Orca 会话仅返回部分记录（agent read 最多 ${READ_LIMIT} 条最新条目）`);
  return readable.filter(Boolean);
}

function indexHit(hit, query) {
  if (!str(hit?.agent) || !str(hit.sessionId) || !conversationRole(hit.evidence?.role) || !str(hit.evidence.snippet).trim()) return null;
  const file = str(hit.source?.filePath);
  return {
    source: 'orca', agent: hit.agent, sessionId: hit.sessionId, title: str(hit.title), cwd: str(hit.cwd),
    updated: timestamp(hit.updatedAt), messageCount: Number.isSafeInteger(hit.messageCount) && hit.messageCount >= 0 ? hit.messageCount : 0,
    query, evidence: { snippet: hit.evidence.snippet, role: hit.evidence.role, timestamp: timestamp(hit.evidence.timestamp) },
    // 只展示 Orca 明确披露的本机文件路径，不检查/读取它（某些 `filePath` 是逻辑 URI）。
    ...(hit.source?.presence === 'present' && isAbsoluteFilePath(file) ? { file } : {}),
  };
}

/** Orca 原生索引候选：按相关性搜索，不能视为精确子串命中或完整会话。 */
export async function searchIndex({ queries = [], ids = [], cwd = '', warn, required = false, run } = {}) {
  const texts = [...new Set(queries.filter((q) => str(q).trim() && !q.includes('\0')))];
  if (!texts.length) return [];
  const invoke = runner({ run, warn, required });
  if (!invoke) return [];
  let status;
  try {
    status = await request(invoke, 'search', '--index-status');
    if (typeof status.enabled !== 'boolean') throw new Error(BAD_RESPONSE);
  } catch (e) {
    warn?.(e.message);
    return [];
  }
  if (!status.enabled) {
    warn?.(DISABLED_INDEX);
    return [];
  }
  if (!['current', 'ready'].includes(status.phase)) warn?.('Orca 索引未就绪或覆盖不完整；无候选不代表没有相关会话');

  const hits = [];
  const warnings = new Set();
  for (const query of texts) {
    let cursor = '';
    const seenCursors = new Set();
    const seenHits = new Set();
    for (let page = 0; page < MAX_INDEX_PAGES; page++) {
      try {
        // 使用独立 argv 和 --flag=value，连 `--help` 这样的查询也不会变成选项。
        const result = await request(invoke, 'search', `--query=${query}`, '--scope', 'conversation', '--limit', '100',
          ...(cursor ? [`--cursor=${cursor}`] : []));
        if (result.kind === 'unavailable' && result.reason === 'disabled') {
          warn?.(DISABLED_INDEX);
          return [];
        }
        if (result.kind === 'unavailable') throw new Error('Orca 历史索引暂不可用');
        if (result.kind === 'stale-cursor' || result.kind === 'malformed-cursor') throw new Error('Orca 索引分页已失效；请重试查询');
        if (result.kind !== 'results' || !Array.isArray(result.hits) || typeof result.page?.hasMore !== 'boolean') {
          throw new Error(BAD_RESPONSE);
        }
        // 使用 Session Lens 目录边界语义，而非 Orca 特定执行主机路径的匹配语义。
        for (const hit of result.hits) {
          const candidate = indexHit(hit, query);
          if (!candidate || !idMatches(candidate.sessionId, ids) || !cwdMatches(candidate.cwd, cwd)) continue;
          const key = JSON.stringify([candidate.agent, candidate.sessionId]);
          if (seenHits.has(key)) continue;
          seenHits.add(key);
          hits.push(candidate);
        }
        if (['candidates', 'snippets', 'query', 'freshness'].some((key) => result.truncated?.[key])
            || (Array.isArray(result.hosts) && result.hosts.some((host) => host?.outcome !== 'searched'))) {
          warnings.add('Orca 报告搜索覆盖或片段受限；可缩小查询后重试');
        }
        if (!result.page.hasMore) break;
        cursor = str(result.page.cursor);
        if (!cursor || cursor.includes('\0') || seenCursors.has(cursor)) throw new Error('Orca 索引分页缺少有效的新游标');
        seenCursors.add(cursor);
        if (page + 1 === MAX_INDEX_PAGES) warnings.add(`Orca 索引每条查询最多读取 ${MAX_INDEX_PAGES} 页，仍有候选未返回`);
      } catch (e) {
        warnings.add(e.message);
        break;
      }
    }
  }
  for (const message of warnings) warn?.(message);
  return hits;
}
