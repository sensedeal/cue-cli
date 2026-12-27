#!/usr/bin/env node

import { zh } from './locale.js';
import { failure } from './api.js';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { loadRuntimeCueCredential } from './credential-vault.js';
import { isQuestion, runQuestion } from './question.js';
import { runCredit } from './credit.js';
import { renderDeviceQr } from './device-qr.js';
import { authorizeTask, runLogin } from './login.js';
import { runLoginKeys } from './login-keys.js';
import { runReader } from './reader.js';
import { collectAnswers, runResearch, showChoices } from './research.js';
import { readResearchInput } from './research-interaction.js';
import { runSearch } from './search.js';
import { checkUpdate, offerUpdate } from './update.js';
import { reserveSubmission } from './task-submission.js';

const commands = { credit: runCredit, login: runLogin, reader: runReader, research: runResearch, search: runSearch };
const runningMessages = zh ? { search: '正在查询数据…', research: '正在进行深度调研…', reader: '正在解析内容…' } : { search: 'Searching Cue…', research: 'Research is running…', reader: 'Reading your source…' };

const usage = zh ? `用法: cue <命令> [选项]
      cue "<问题>" [--json] [--no-wait]

直接提问时由 Cue 选择数据快查或深度调研。默认直接执行并可能消耗积分。需要先澄清时用 cue research "问题" --clarify。

命令:
  search    数据快查，查询数据和来源。
  research  深度调研，直接生成带来源的报告。
  reader    内容解析，处理网页或本地文件。
  login     登录和管理 API Key。
  credit    查询积分和任务用量。
  update    检查新版本，确认后更新。

选项:
  -h, --help     显示帮助。
  -V, --version  显示当前版本。` : `Usage: cue <command> [options]
       cue "<question>" [--json] [--no-wait]

Cue selects data lookup or deep research. Tasks run immediately and may use credits. Use cue research "<question>" --clarify to refine research first.

Commands:
  research  Research a question and get a cited report.
  search    Find data and get a quick answer.
  reader    Parse a URL or a local file.
  login     Authorize this device and manage API keys.
  credit    Check Cue credits.
  update    Check for a newer stable version and ask before installing.

Options:
  -h, --help     Show this help.
  -V, --version  Show the installed version.`;

const args = process.argv.slice(2);

function invalidArguments(message) {
  const result = failure(args.includes('--json'), 2, 'invalid_arguments', message);
  if (result.stdout) console.log(result.stdout);
  else console.error(result.stderr);
  process.exitCode = result.exitCode;
}

async function writeLine(stream, line) {
  if (!line) return;
  await new Promise((resolve, reject) => stream.write(`${line}\n`, error => error ? reject(error) : resolve()));
}

async function deliver(result, readerTask) {
  // A failed write reports through both the callback and the stream error event.
  if (readerTask) process.stdout.once('error', () => {});
  try {
    await writeLine(process.stdout, result.stdout);
  } catch (error) {
    if (!readerTask) throw error;
    process.stderr.once('error', () => {});
    await writeLine(process.stderr, zh
      ? `解析结果输出失败。请在原设备续查，勿重新提交。cue reader --task ${readerTask}`
      : `Reader output failed. Resume on this device without resubmitting: cue reader --task ${readerTask}`).catch(() => {});
    process.exitCode = 1;
    return;
  }
  await writeLine(process.stderr, result.stderr);
  try {
    await result.confirmDelivery?.();
  } catch {
    await writeLine(process.stderr, 'Cue kept the local submission recovery state.');
  }
  process.exitCode = result.exitCode;
}

async function askTerminal(prompt, introduction) {
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  const stop = new AbortController();
  terminal.once('close', () => stop.abort());
  try {
    await writeLine(process.stderr, introduction);
    return (await terminal.question(prompt, { signal: stop.signal })).trim();
  } catch (error) {
    if (!stop.signal.aborted && error.name !== 'AbortError') throw error;
  } finally {
    terminal.close();
  }
}

async function chooseResearchPlan(confirmation) {
  const selection = await askTerminal('Enter a plan number to approve paid research, or press Enter to stop: ',
    showChoices(confirmation));
  if (/^[1-9]\d*$/.test(selection)) return confirmation.choices[Number(selection) - 1]?.id;
}

const interactive = process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY && !process.env.CI;
const updateFailure = zh ? '未能确认更新成功。请检查 npm 全局安装并运行 cue --version。'
  : 'Update could not be verified. Check your global npm installation and run cue --version.';

if (args[0] === 'update') {
  if (args.length === 2 && args[1] === '--json') {
    console.log(JSON.stringify(await checkUpdate()));
  } else if (args.length === 2 && ['--help', '-h'].includes(args[1])) {
    console.log(zh ? '用法: cue update [--json]\n--json 只检查版本，不安装。' : 'Usage: cue update [--json]\n--json checks only and never installs.');
  } else if (args.length !== 1) {
    invalidArguments('Usage: cue update [--json]');
  } else {
    const result = await checkUpdate({ force: true });
    if (!result.latest) {
      console.error(zh ? '暂时无法检查更新。' : 'Could not check for updates.');
      process.exitCode = 1;
    } else if (!result.update_available || !interactive) {
      console.log(`Cue CLI ${result.current} · npm latest ${result.latest}`);
    } else {
      try {
        await writeLine(process.stderr, await offerUpdate(result, askTerminal, zh));
      } catch {
        console.error(updateFailure);
        process.exitCode = 1;
      }
    }
  }
} else if (args.length === 0 || (args.length === 1 && ['-h', '--help', 'help'].includes(args[0]))) {
  console.log(usage);
} else if (args.length === 1 && ['-V', '--version'].includes(args[0])) {
  const packageFile = new URL('../package.json', import.meta.url);
  const { version } = JSON.parse(readFileSync(packageFile, 'utf8'));
  console.log(version);
} else if (Object.hasOwn(commands, args[0]) || isQuestion(args[0])) {
  const onPending = process.stdout.isTTY ? pending => {
    console.error(zh ? `打开 ${pending.verification_url} 授权此设备。\n授权码：${pending.user_code}` : `Open ${pending.verification_url} to approve this device.\nUser code: ${pending.user_code}`);
    const term = process.env.TERM;
    if (process.stdin.isTTY && process.stderr.isTTY && term
      && !/^(?:dumb|vt\d+)(?:$|-)/i.test(term) && process.stderr.hasColors(16)) {
      const qr = renderDeviceQr(pending, process.stderr.columns, process.stderr.rows);
      if (qr) console.error(qr);
    }
  } : undefined;
  const keysRequested = args[0] === 'login' && args[1] === 'keys';
  const command = keysRequested ? runLoginKeys : Object.hasOwn(commands, args[0]) ? commands[args[0]] : runQuestion;
  const sessionCommand = args[0] === 'login' && (['status', 'logout'].includes(args[1]) || args.includes('--wait'));
  const check = interactive && !sessionCommand && !args.some(arg => ['--json', '--no-wait', '--help', '-h'].includes(arg))
    ? checkUpdate().catch(() => undefined) : undefined;
  let readerTask;
  const result = await command(command === runQuestion ? args : args.slice(keysRequested ? 2 : 1), {
    loadCredential: () => loadRuntimeCueCredential(process.env),
    authorize: options => authorizeTask({ ...options, onPending }),
    reserveSubmission,
    choose: process.stdin.isTTY && process.stdout.isTTY ? chooseResearchPlan : undefined,
    clarifyForm: process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY
      ? form => collectAnswers(form, askTerminal) : undefined,
    readInput: process.stdin.isTTY ? undefined : () => readResearchInput(process.stdin),
    onPending,
    onReaderTask: id => { readerTask = id; },
    onLocalReaderAccepted: process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY ? taskId => {
      console.error(zh ? `内容解析任务已受理，续查请运行 cue reader --task ${taskId}` : `Cue Reader task ${taskId} was accepted. To check or resume, run: cue reader --task ${taskId}`);
    } : undefined,
    onProgress: process.stdout.isTTY && process.stderr.isTTY ? ({ kind, status }) => {
      console.error(status === 'preparing' ? (zh ? '正在准备任务…' : 'Cue is preparing your request…') : runningMessages[kind]);
    } : undefined,
  });
  await deliver(result, readerTask);
  if (check && process.exitCode === 0) {
    try {
      const update = await check;
      if (update) await writeLine(process.stderr, await offerUpdate(update, askTerminal, zh));
    } catch {
      console.error(updateFailure);
    }
  }
} else {
  const flag = /^--?[a-z][a-z-]*$/i.test(args[0]) ? ' ' + args[0] : '';
  invalidArguments(`Unknown argument${flag}. Run cue --help.`);
}
