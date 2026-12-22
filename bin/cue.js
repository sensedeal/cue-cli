#!/usr/bin/env node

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
import { showSchedulePreview } from './research-schedule-create.js';
import { showScheduleChoices } from './research-schedules.js';
import { runSearch } from './search.js';
import { checkUpdate, offerUpdate } from './update.js';
import { reserveSubmission } from './task-submission.js';

const commands = { credit: runCredit, login: runLogin, reader: runReader, research: runResearch, search: runSearch };
const runningMessages = { search: 'Searching Cue…', research: 'Research is running…', reader: 'Reading your source…' };

const locale = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || '';
const zh = /^zh(?:$|[_.-])/i.test(locale);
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

async function writeLine(stream, line) {
  if (!line) return;
  await new Promise((resolve, reject) => stream.write(`${line}\n`, error => error ? reject(error) : resolve()));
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
  if (/^[12]$/.test(selection)) return confirmation.choices[Number(selection) - 1]?.id;
}

async function chooseResearchSchedule(schedules) {
  const selection = await askTerminal('Choose a schedule number, or press Enter to stop: ', showScheduleChoices(schedules));
  if (/^[1-9][0-9]*$/.test(selection)) return schedules[Number(selection) - 1]?.schedule_id;
}

async function confirmScheduleCreation(draft) {
  const { choices } = draft.plan;
  if (choices.length === 1) {
    const answer = await askTerminal('Save this independent schedule? [y/N] ', showSchedulePreview(draft));
    if (/^y(?:es)?$/i.test(answer)) return choices[0].id;
  } else {
    const answer = await askTerminal('Choose a buddy number to save this schedule, or press Enter to stop: ', showSchedulePreview(draft));
    if (/^[1-9][0-9]*$/.test(answer)) return choices[Number(answer) - 1]?.id;
  }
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
    console.error('Usage: cue update [--json]');
    process.exitCode = 2;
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
} else if (args.length === 0 || (args.length === 1 && ['-h', '--help'].includes(args[0]))) {
  console.log(usage);
} else if (args.length === 1 && ['-V', '--version'].includes(args[0])) {
  const packageFile = new URL('../package.json', import.meta.url);
  const { version } = JSON.parse(readFileSync(packageFile, 'utf8'));
  console.log(version);
} else if (Object.hasOwn(commands, args[0]) || isQuestion(args[0])) {
  const onPending = process.stdout.isTTY ? pending => {
    console.error(`Open ${pending.verification_url} to approve this device.\nUser code: ${pending.user_code}`);
    const term = process.env.TERM;
    if (process.stdin.isTTY && process.stderr.isTTY && term
      && !/^(?:dumb|vt\d+)(?:$|-)/i.test(term) && process.stderr.hasColors(16)) {
      const qr = renderDeviceQr(pending, process.stderr.columns, process.stderr.rows);
      if (qr) console.error(qr);
    }
  } : undefined;
  const keysRequested = args[0] === 'login' && args[1] === 'keys';
  const command = keysRequested ? runLoginKeys : Object.hasOwn(commands, args[0]) ? commands[args[0]] : runQuestion;
  const check = interactive && !args.some(arg => ['--json', '--no-wait', '--help', '-h'].includes(arg))
    ? checkUpdate().catch(() => undefined) : undefined;
  const result = await command(command === runQuestion ? args : args.slice(keysRequested ? 2 : 1), {
    loadCredential: () => loadRuntimeCueCredential(process.env),
    authorize: options => authorizeTask({ ...options, onPending }),
    reserveSubmission,
    choose: process.stdin.isTTY && process.stdout.isTTY ? chooseResearchPlan : undefined,
    clarifyForm: process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY
      ? form => collectAnswers(form, askTerminal) : undefined,
    chooseSchedule: process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY ? chooseResearchSchedule : undefined,
    confirmSchedule: process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY ? confirmScheduleCreation : undefined,
    terminalResult: process.stdout.isTTY && process.stderr.isTTY,
    readInput: process.stdin.isTTY ? undefined : () => readResearchInput(process.stdin),
    onPending,
    onLocalReaderAccepted: process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY ? taskId => {
      console.error(`Cue Reader task ${taskId} was accepted. To check or resume, run: cue reader --task ${taskId}`);
    } : undefined,
    onProgress: process.stdout.isTTY && process.stderr.isTTY ? ({ kind, status }) => {
      console.error(status === 'preparing' ? 'Cue is preparing your request…' : runningMessages[kind]);
    } : undefined,
  });
  await writeLine(process.stdout, result.stdout);
  await writeLine(process.stderr, result.stderr);
  try {
    await result.confirmDelivery?.();
  } catch {
    await writeLine(process.stderr, 'Cue kept the local submission recovery state.');
  }
  process.exitCode = result.exitCode;
  await writeLine(process.stderr, await result.sentinelLink?.());
  if (check && result.exitCode === 0) {
    try {
      const update = await check;
      if (update) await writeLine(process.stderr, await offerUpdate(update, askTerminal, zh));
    } catch {
      console.error(updateFailure);
    }
  }
} else {
  console.error(`Unknown argument ${JSON.stringify(args[0])}. Run cue --help.`);
  process.exitCode = 2;
}
