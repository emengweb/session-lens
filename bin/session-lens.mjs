#!/usr/bin/env node
/** session-lens — 只读查询 AI 编码工具的本地会话。 */
import { runCli } from '../src/cli.js';

process.exitCode = await runCli(process.argv.slice(2));
