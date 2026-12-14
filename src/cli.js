import { parseArgs } from './args.js';
import { byUpdatedDesc, findSessions, sessionIdMatches, SOURCES, identityOf, extractBoard, clip } from './core.js';
import { compilePatterns, mapSources, searchSessions } from './search.js';

const METADATA_SOURCES = new Set(['aionui', 'opencode', 'zcode', 't3code', 'orca']);

/**
 * CLI 入口。返回进程退出码。
 * @param {string[]} argv
 */
export async function runCli(argv) {
  let o;
  try {
    o = parseArgs(argv);
  } catch (e) {
    console.error(e.message);
    return 2;
  }

  if (o.help) {
    printHelp();
    return 0;
  }
  if (o.listSources) {
    console.log(SOURCES.join('\n'));
    return 0;
  }

  if (o.search.length) {
    let patterns;
    try { patterns = compilePatterns(o.search); }
    catch (e) { console.error(e.message); return 2; }
    const result = await searchSessions({ ...o, patterns, required: o.explicitSources });
    return renderSearch(o, result);
  }

  const canUseMetadata = !o.team && o.role === 'any';
  const groups = await mapSources(o.sources, o.jobs, async (source) => {
    const warnings = [];
    const metadataOnly = canUseMetadata && METADATA_SOURCES.has(source);
    try {
      const rows = await findSessions({ ...o, source, metadataOnly, limit: undefined, warn: (m) => warnings.push(`${source}: ${m}`) });
      return { rows, warnings, metadataOnly };
    } catch (e) {
      warnings.push(`${source}: ${e.message}`);
      return { rows: [], warnings, metadataOnly };
    }
  });
  const sessions = groups.flatMap((g) => g.rows).sort(byUpdatedDesc);
  const warnings = groups.flatMap((g) => g.warnings);
  if (warnings.length) printWarnings(warnings);
  if (!sessions.length) {
    if (o.list && o.json) printJson([]);
    console.error(`未找到可读取的匹配会话（来源：${o.sources.join(', ')}）。`);
    return 1;
  }

  if (o.list) {
    const filters = o.ids.map((id) => ({ id, exact: sessions.some((s) => sessionIdMatches(s.id, id, s.source, true)) }));
    const listed = filters.length ? sessions.filter((s) => filters.some(({ id, exact }) => sessionIdMatches(s.id, id, s.source, exact))) : sessions;
    const summaries = listed.slice(0, o.limit).map(summarize);
    if (o.json) printJson(summaries);
    else for (const s of summaries) {
      console.log(`${s.sessionId}\t${s.updated}\t${s.source}\t${s.name}\t(role:${s.role || '?'})\t${s.file}`);
    }
    return 0;
  }

  // 完整 ID 优先于前缀；模糊 ID 不静默打开另一条会话。
  const shown = o.ids.length ? selectSessions(sessions, o.ids) : sessions;
  if (!shown) return 1;
  const metadata = new Set(groups.filter((g) => g.metadataOnly).flatMap((g) => g.rows));
  const readable = [];
  for (const row of shown) {
    let session = row;
    if (metadata.has(row)) {
      try {
        const rows = await findSessions({ source: row.source, id: row.id, cwd: o.cwd,
          warn: (m) => printWarnings([`${row.source}: ${m}`]) });
        session = rows.find((s) => s.id === row.id);
      } catch (e) {
        printWarnings([`${row.source}: ${e.message}`]);
        session = null;
      }
    }
    if (!session) {
      if (o.ids.length) {
        console.error(`会话 ${row.id} 的正文不可读取。`);
        return 1;
      }
      continue;
    }
    readable.push(session);
    if (!o.ids.length) break;
  }
  if (!readable.length) {
    console.error('未找到可读取正文的匹配会话。');
    return 1;
  }
  const out = readable.map((s) => ({
    ...summarize(s), messageCount: s.messages.length,
    taskBoard: latestBoard(s),
    recent: s.messages.slice(-o.last).map((m) => ({ role: m.role, ts: m.ts, text: clip(m.text, o.chars) })),
  }));
  if (o.json) printJson(o.ids.length > 1 ? out : out[0]);
  else for (const s of out) {
    console.log(`== 会话 ${s.sessionId} | ${s.name || '?'} (role: ${s.role || '?'}) [${s.source}] ==`);
    console.log(`cwd=${s.cwd || '?'}  model=${s.model || '?'}`);
    console.log(`updated=${s.updated}  消息数=${s.messageCount}  file=${s.file || '?'}`);
    if (s.taskBoard) { console.log('\n---- 任务板 ----'); console.log(s.taskBoard); }
    console.log(`\n---- 最近 ${s.recent.length} 条文本消息 ----`);
    for (const m of s.recent) {
      console.log(`\n--- ${m.role} ${m.ts} ---`);
      console.log(m.text);
    }
  }
  return 0;
}

function printWarnings(warnings) {
  for (const warning of warnings) console.error(`  [warn] ${warning}`);
}

function printJson(out) {
  console.log(JSON.stringify(out, null, 2));
}

function summarize(s) {
  const ident = identityOf(s);
  return {
    sessionId: s.id, source: s.source, name: ident.name || s.title, role: ident.role, team: ident.team,
    model: s.model, cwd: s.cwd, ...(s.cwds?.length ? { cwds: s.cwds } : {}), updated: s.updated, file: s.file,
  };
}

function latestBoard(s) {
  for (let i = s.messages.length - 1; i >= 0; i--) {
    const board = extractBoard(s.messages[i].text);
    if (board) return board;
  }
  return '';
}

function selectSessions(sessions, ids) {
  const shown = new Set();
  for (const id of ids) {
    const candidates = sessions.filter((s) => sessionIdMatches(s.id, id, s.source));
    const exact = candidates.filter((s) => sessionIdMatches(s.id, id, s.source, true));
    const matched = exact.length ? exact : candidates;
    if (matched.length !== 1) {
      const hint = matched.length ? `匹配 ${matched.length} 条会话，请用 --list 核对，并传更长的 ID 或 source:ID`
        : '未找到匹配会话';
      console.error(`ID ${id}: ${hint}。`);
      return null;
    }
    shown.add(matched[0]);
  }
  return [...shown];
}

function printHelp() {
  console.log(`session-lens — 只读查询 AI 编码工具的本地聊天记录

用法:
  会话查看: session-lens --source <name> [选项]
  全文搜索: session-lens --search <pattern> [pattern2 ...] [-s source1 -s source2 ...] [选项]

选项:
  -s, --source <name>   数据来源: ${SOURCES.join(' | ')}；可重复传入多个；搜索模式省略时查全部
  --search <pattern>    全文搜索；可传多个 pattern 或重复传入，任一命中即算
                        形式: 纯文本(子串) | 含 * ? 的通配符 | re:/正则/flags
  --context <N>         命中消息前后各显示 N 条 (默认 2)
  --ctx-chars <N>       上下文消息截断长度 (默认 300)
  -j, --jobs <N>        同时加载的来源数 (默认 3)
  --limit <N>           列表的会话数 / 搜索的每会话命中上限 (默认 20)
  -n, --last <N>        显示最近 N 条文本消息 (默认 6)
  --chars <N>           消息或命中片段长度 (默认 4000)
  -t, --team <关键字>   团队/标题/内容过滤关键字
  -r, --role <role>     角色过滤: lead | teammate | any (默认 any)
  -i, --id <sessionId>  可重复传入；支持前缀与 source:ID，完整 ID 优先
                        前缀若匹配多条，搜索均保留，查看需选定一条
  --cwd <路径>          绝对路径匹配目录及子目录；相对关键词按包含匹配
  -l, --list            只列会话；和 --search 联用时隐藏消息正文
  --json                JSON 输出（Orca 索引候选独立在 indexedMatches）
  --sources             列出支持的来源
  -h, --help            帮助

搜索示例:
  session-lens --search FND-01                          # 全部工具中找 FND-01
  session-lens --search 'FND-*' --search 're:/commit [0-9a-f]{7}/' -s aionui -s pi
  session-lens --search FND-0? -i 54509c90 -s aionui --context 3 --jobs 4

查看示例:
  session-lens -s aionui -t RT-PRE-01 -r lead -n 6
  session-lens -s pi --cwd enki-next-v9 -n 3`);
}

function renderSearch(o, { matches, indexedMatches, scanned }) {
  const found = matches.length > 0 || indexedMatches.length > 0;
  const diagnostics = [...scanned.errorDetails, ...scanned.warnings];
  if (o.json) {
    printJson({
      query: { patterns: o.search, sources: o.sources, ids: o.ids, role: o.role, team: o.team, cwd: o.cwd, context: o.context, jobs: o.jobs },
      scanned,
      matches: o.list ? matches.map(({ hits, ...summary }) => summary) : matches,
      indexedMatches: indexedMatches.map(({ evidence, ...summary }) => o.list ? summary : {
        ...summary, ...(evidence ? { evidence: { ...evidence, snippet: clip(evidence.snippet || '', o.chars) } } : {}),
      }),
    });
    return found ? 0 : 1;
  }
  console.log(`搜索 ${o.search.join(' | ')} · 来源 ${o.sources.join(',')} · 扫描 ${scanned.sessions} 会话/${scanned.durationMs}ms`);
  printWarnings(diagnostics);
  if (!found) {
    console.log(diagnostics.length ? '已读取范围内无命中；存在来源不可用或覆盖不完整的提示。' : '无命中。');
    return 1;
  }
  for (const m of matches) {
    console.log(`\n=== [${m.source}] ${m.sessionId}${m.title ? ` | ${m.title}` : ''}${m.role ? ` (${m.role})` : ''} ===`);
    console.log(`cwd=${m.cwd || '?'}  model=${m.model || '?'}  updated=${m.updated}  命中=${m.totalHits} 条`);
    if (m.file) console.log(`文件: ${m.file}`);
    if (m.fileInfo.modified) console.log(`  大小: ${m.fileInfo.size} (${m.fileInfo.sizeBytes} B)  修改: ${m.fileInfo.modified}  创建: ${m.fileInfo.created}`);
    if (o.list) continue;
    for (const h of m.hits) {
      for (const b of h.before) console.log(`   ↑前 [${b.role}] ${b.text.split('\n').join(' ')}`);
      console.log(`  -- 命中 #${h.msgIndex} [${h.role}] ${h.ts} · pattern=${h.pattern}(${h.patternKind}) --`);
      console.log('  ' + h.text.split('\n').join('\n  '));
      for (const a of h.after) console.log(`   ↓后 [${a.role}] ${a.text.split('\n').join(' ')}`);
    }
    if (m.hits.length < m.totalHits) console.log(`  仅显示前 ${m.hits.length} 条命中（--limit）`);
  }
  if (indexedMatches.length) console.log('\n=== Orca 索引候选（按 Orca 的原生搜索语义；非完整会话或精确命中） ===');
  for (const m of indexedMatches) {
    console.log(`\n[orca/${m.agent || '?'}] ${m.sessionId} | ${m.title || '?'} · ${m.updated || '?'}`);
    console.log(`cwd=${m.cwd || '?'}  查询=${m.query}`);
    if (m.file) console.log(`文件: ${m.file}`);
    if (!o.list && m.evidence?.snippet) console.log(clip(m.evidence.snippet, o.chars));
  }
  return 0;
}
