# session-lens

**只读**查询本机 AI 编码工具的会话。可以列出会话、按 ID 查看最近消息，也可以跨工具搜索正文，不用逐个打开应用翻记录。

支持 **Codex CLI、原生 Pi、ZCode、OpenCode、AionUi、Antigravity、T3 Code、Orca**。接入了 `work-report` 使用的四个本地会话来源与 Orca 搜索，不继承日报专用的 EnkiOS 目录或日期限制。

## 安装

零第三方依赖。推荐 **Node.js ≥ 22.13**（内建 `node:sqlite`）或近期版本的 **Bun**（内建 `bun:sqlite`）。Orca 数据源另需安装并运行本机 Orca，其他来源不需要启动对应应用。

```bash
git clone https://github.com/emengweb/session-lens.git
node bin/session-lens.mjs --sources         # 或 bun bin/session-lens.mjs --sources
npm link                                    # 可选：链接为 session-lens 命令
```

## 使用

```bash
# 跨工具列出某个项目的会话，不输出消息正文
session-lens -s zcode -s antigravity -s t3code -s pi --cwd 'D:/Project/Example' --list --json

# 从列表复制 ID；完整 ID 优先，也可用唯一前缀
session-lens -s t3code -i 't3code:<thread-id>' -n 4 --json

# 跨工具正文查询。多个 pattern 是 OR 关系；省略 -s 会查所有可用来源
session-lens --search 'FND-01' 'FND-0?' --search 're:/commit [0-9a-f]{7}/i' --context 1

# 限定本机 Orca，在已索引的历史里找候选会话
session-lens -s orca --search 'runtime contract' --json
```

| 选项 | 说明 |
|------|------|
| `-s, --source <来源>` | 可重复传入。查看/列表必填；搜索可省略 |
| `--search <pattern> [pattern2 ...]` | 正文搜索，可重复。每条消息只报告首个匹配的 pattern |
| `-i, --id <ID>` | 可重复传入，支持 `source:ID`。完整 ID 优先；搜索对非完整前缀返回所有匹配，查看时如有歧义会提示用 `--list` 核对 |
| `--cwd <路径或关键词>` | 绝对路径匹配该目录和子目录，Windows 路径兼容大小写和两种斜杠；相对关键词保留包含匹配。按记录的目录过滤，不猜缺失的目录 |
| `-t, --team <关键字>` / `-r, --role <lead\|teammate\|any>` | 按团队、标题或内容过滤；角色对应团队身份，不是发言方 |
| `-l, --list` | 仅列出会话，不显示消息；与搜索联用可只列命中的会话 |
| `--limit <N>` | 最多列出 N 个会话，或最多展示每个会话的 N 条搜索命中；默认 20，不影响总命中数 |
| `-n, --last <N>` / `--chars <N>` | 详情显示最近 N 条消息（默认 6）；消息/命中片段长度（默认 4000） |
| `--context <N>` / `--ctx-chars <N>` | 命中前后各显示 N 条消息（默认 2，可为 0）；每条上下文长度（默认 300） |
| `-j, --jobs <N>` | 同时加载的来源数，默认 3；不是多线程搜索 |
| `--json` / `--sources` | 结构化输出 / 列出已注册来源 |

### 搜索语法与输出

- **纯文本**：忽略大小写的子串，兼容 Unicode 归一化；显示的是原文。查询以连字符开头时用等号，例如 `--search=--help`。
- **通配符**：`*` 任意串、`?` 任意一个 Unicode 字符，支持跨行；用 `\*`、`\?` 搜索字面符号。片段从首个实际匹配位置开始，尾部 `*` 可延至消息末尾。
- **正则**：`re:/表达式/flags`，按当前 JavaScript 运行时解释。Shell 中用单引号保留反斜杠，例如 `--search 're:/FND-\d{2}/i'`；正则有误会报参数错误，不降级成普通文本。
- 正文命中（`matches`）按会话更新时间排序。超过 `--chars` 时保留命中附近，而不是只截取开头；文件大小及时间单独列出，SQLite 来源显示的是数据库文件信息。列表 `--list --json` 返回会话数组；搜索 JSON 有 `matches`、`indexedMatches` 和 `scanned`，其中 `errorDetails`、`warnings` 用于区分读取失败、部分覆盖和无命中。
- 退出码：`0` 成功（搜索至少有一个正文命中或索引候选），`1` 无可用结果或读取失败，`2` 参数错误。有命中但部分来源不完整时仍会报告诊断。大体积的 SQLite 历史全扫可能较慢，优先用 `-s`、`--cwd` 或 `-i` 缩小读取范围。

### Orca 的两个检索范围

- `-s orca --list` 列出本机 **Orca CLI 当前可见**的会话；可用列表里的 `orca_session_id:…` 查看。按 ID / 目录筛选后，最多读取最近 100 个可见会话，每个会话通过 `agent read` 最多取得最新 100 条条目；Orca 可能进一步缩短。没有进程工作目录时，若 Orca 提供工作区根路径，使用该路径。
- `-s orca --search <纯文本>` 还会查询已开启的 **Agent Session History** 索引。`indexedMatches` 是 Orca 按相关性给出的历史候选和片段，不是精确子串命中，没有完整上下文；也可能和其他来源的结果重复。索引 ID 不一定能传给 `agent read`，且各查询最多取 5 页，每页 100 候选。正则、通配符及团队/角色过滤只用于 Orca CLI 可读取的会话正文，不用于历史索引。
- 可用 `orca search --index-status --environment local --json` 检查索引（Linux 的独立安装通常用 `orca-ide`）。索引关闭、构建中、覆盖不足或分页受限时以诊断为准。Session Lens 不启动 Orca、不启用索引、不执行恢复命令，也不查询配对的远程主机。

## 本地数据源与路径配置

| 来源 | 默认读取位置 | 说明 |
|------|--------------|------|
| `codex` | `~/.codex/sessions/`、`~/.codex/archived_sessions/` | JSONL，支持 `CODEX_HOME`；同 ID 的活跃/归档副本去重 |
| `pi` | `~/.pi/agent/sessions/` | 原生 Pi JSONL；`PI_CODING_AGENT_SESSION_DIR`、用户级 `settings.json` 的 `sessionDir` 或 `PI_CODING_AGENT_DIR` 下的 `sessions`。不读 T3 Code 的私有会话目录 |
| `zcode` | `~/.zcode/cli/db/db.sqlite`、`~/.zcode/cli/agents/` | 只读主库和旧版子代理转录；支持 `ZCODE_HOME` |
| `opencode` | `${XDG_DATA_HOME:-~/.local/share}/opencode/opencode.db` | SQLite；可设置 `SESSION_LENS_OPENCODE_DB` |
| `aionui` | Windows: `%APPDATA%/AionUi/aionui`；macOS: `~/Library/Application Support/AionUi/aionui`；Linux: `${XDG_CONFIG_HOME:-~/.config}/AionUi/aionui` | `aionui-backend.db` 和旧版 `aionrs-sessions/sessions/*/state.json`；可设置 `SESSION_LENS_AIONUI_HOME` |
| `antigravity` | `~/.gemini/antigravity/` | `conversation_summaries.db` 和本地 JSONL 转录；仅有旧 `.pb` 的会话不支持检索正文。支持 `SESSION_LENS_ANTIGRAVITY_HOME`，也识别 `WORK_REPORT_ANTIGRAVITY_HOME` |
| `t3code` | `~/.t3/userdata/statev2.sqlite` | SQLite 投影表；依次支持 `SESSION_LENS_T3CODE_DB`、`SESSION_LENS_T3CODE_HOME`、`WORK_REPORT_T3CODE_HOME`。`HOME` 变量指含 `userdata` 的目录 |
| `orca` | 本机 Orca CLI | 如不能从 PATH 自动定位，可用 `SESSION_LENS_ORCA_COMMAND` 指向原生可执行文件（Windows 用 `.exe`） |

`SESSION_LENS_HOME` 为测试或便携场景覆盖用户主目录；此时忽略各文件来源的外部路径环境变量，Orca 默认跳过。只有另外明确设置 `SESSION_LENS_ORCA_COMMAND` 才会在此模式调用指定的本机 Orca CLI。它不会依照 `SESSION_LENS_HOME` 切换 Orca 的配置。

Session Lens 不发送消息、不写入会话内容、不上传历史；SQLite 以只读模式打开并读取 WAL。输出是未脱敏的本地会话资料，分享前请检查敏感信息。

## 作为 Skill 安装

将 [SKILL.md](SKILL.md) 复制到所用工具的 `skills/session-lens/SKILL.md`，并按其中的仓库定位说明配置仓库路径。多个工具可以共用同一份克隆。

## 测试

```bash
npm test      # Node.js：纯函数、合成会话/数据库、CLI 回归测试
bun test      # 同一套测试，用 Bun 的 SQLite 实现
```

适配器位于 `src/adapters/`，由 `src/core.js` 注册；正文搜索位于 `src/search.js`。

## License

MIT
