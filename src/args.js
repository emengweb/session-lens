import { SOURCES } from './core.js';

/** CLI 参数解析。未知参数或非法值直接抛错。 */
export function parseArgs(argv) {
  const o = {
    source: '', sources: [], explicitSources: false, last: 6, chars: 4000,
    team: '', role: 'any', id: '', ids: [], cwd: '', list: false, json: false,
    help: false, listSources: false, search: [], context: 2, ctxChars: 300, jobs: 3, limit: 20,
  };
  const isOption = (s) => /^-{1,2}[^\d-]|^--/.test(s);
  for (let i = 0; i < argv.length; i++) {
    const eq = argv[i].startsWith('--') ? argv[i].indexOf('=') : -1;
    const a = eq === -1 ? argv[i] : argv[i].slice(0, eq);
    let inline = eq === -1 ? undefined : argv[i].slice(eq + 1);
    const next = () => {
      let value = inline;
      if (value == null && i + 1 < argv.length && !isOption(argv[i + 1])) value = argv[++i];
      inline = undefined;
      if (!value?.trim()) throw new Error(`参数 ${a} 缺少值`);
      return value;
    };
    switch (a) {
      case '-s': case '--source': o.sources.push(next().toLowerCase()); break;
      case '--search': {
        o.search.push(next());
        while (i + 1 < argv.length && !isOption(argv[i + 1])) o.search.push(next());
        break;
      }
      case '--context': o.context = toInt(next(), a, { min: 0 }); break;
      case '--ctx-chars': o.ctxChars = toInt(next(), a, { min: 20 }); break;
      case '-j': case '--jobs': o.jobs = toInt(next(), a); break;
      case '--limit': o.limit = toInt(next(), a); break;
      case '-n': case '--last': o.last = toInt(next(), a); break;
      case '--chars': o.chars = toInt(next(), a); break;
      case '-t': case '--team': o.team = next(); break;
      case '-r': case '--role': o.role = next().toLowerCase(); break;
      case '-i': case '--id': o.ids.push(next()); break;
      case '--cwd': o.cwd = next(); break;
      case '-l': case '--list': o.list = true; break;
      case '--json': o.json = true; break;
      case '--sources': o.listSources = true; break;
      case '-h': case '--help': o.help = true; break;
      default: throw new Error(`未知参数: ${a}（用 --help 查看用法）`);
    }
    if (inline !== undefined) throw new Error(`参数 ${a} 不接受值`);
  }
  if (!o.help && !o.listSources) {
    const unknown = o.sources.find((s) => !SOURCES.includes(s));
    if (unknown) throw new Error(`无效的 --source: ${unknown}（可用: ${SOURCES.join(', ')}）`);
    o.explicitSources = o.sources.length > 0;
    if (o.explicitSources) o.sources = [...new Set(o.sources)];
    else if (o.search.length) o.sources = [...SOURCES];
    else throw new Error(`需要 --source <${SOURCES.join('|')}>（--search 模式可省略）`);
    if (!['any', 'lead', 'teammate'].includes(o.role)) throw new Error(`无效的 --role: ${o.role}（可用: lead, teammate, any）`);
    o.source = o.sources[0];
    o.ids = [...new Set(o.ids)];
    o.id = o.ids[0] || '';
  }
  return o;
}

function toInt(v, flag, { min = 1 } = {}) {
  const n = Number(v);
  if (!/^\d+$/.test(v) || !Number.isSafeInteger(n) || n < min) {
    throw new Error(`${flag} 需要 ≥ ${min} 的整数，收到: ${v}`);
  }
  return n;
}
