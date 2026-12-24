import { failure } from './api.js';

// Preserve the old command boundary without parsing schedules or resolving IDs.
const manage = /^(查看|显示|列出|查询|查一下|看一下|看看|暂停|恢复|重新启用)\s*/u;
const create = /^(?:(?:为|给)\s*搭子.*?)?(?:创建|新建|设置|添加|安排|预约)\s*(?:一个|一条)?\s*(?:定时|定期|周期性|排期|批次|分组|批量|研究计划)/u;
const cadence = /^(?:在|按|安排|设置)?\s*(?:每(?:个|逢)?\s*(?:A\s*股\s*)?(?:交易日|工作日|天|日|周|月|季度|年)|工作日)/iu;
const runReport = /(?:跑|生成|做|出(?=一份|报告|早报|日报|周报)|发(?=送|给|一份|报告|早报|日报|周报)|推送|运行|研究|调研|安排|设置|创建)(?!出来|的|过|了|布的)/u;

function managesPlan(text, verb) {
  const target = text.slice(verb.length).trim().replace(/^(?:我的?|所有|全部|历史记录|历史|运行记录)\s*/u, '');
  if (/^(?:暂停|恢复|重新启用)$/u.test(verb) && /^(?:计划|排期|分组计划)|(?:计划|排期)$/u.test(target)) return true;
  return /^(?:搭子.*?的)?(?:定时计划|定期计划|调度计划|(?:计划|排期)(?:$|[\s「『“"':：的历运今昨列表]))/u.test(target)
    || /(?:定时计划|定期计划|调度计划|定时排期|早报计划|搭子计划)$/u.test(target)
    || /(?:计划|排期)\s*(?:的?\s*(?:今天|昨天|今日|昨日|运行历史|运行记录|历史|执行历史|客群\s*[「“"]|\d{4}-\d{2}-\d{2}))/u.test(target);
}

function englishPlan(text) {
  if (/^(?:show|list|view|check|pause|resume)\s+(?:me\s+)?(?:(?:my|the|all)\s+)*(?:scheduled research|(?:research\s+)?schedules?)\b/i.test(text)) {
    return !/\bschedules?\s+(?:for|of)\s+[^"']/i.test(text);
  }
  if (/^(?:create|set up|schedule)\s+.*\bschedules?\b/i.test(text)) return true;
  if (/^(?:every|each) (?:a-share )?(?:trading day|weekday|business day|day|week|month)s?\b/i.test(text)) {
    return /\b(?:run|generate|create|schedule|send)\b/i.test(text);
  }
  if (!/^(?:run|create|schedule|generate|send|set up)\b/i.test(text)) return false;
  return /\b(?:daily|weekly|monthly|recurring|every (?:business day|weekday|day|week|month|[a-z]+day)|on weekdays)\b/i.test(text)
    || /\b(?:reports?|briefs?|research) (?:at [\d:]+ |on )?(?:every|each) (?:a-share )?trading day\b/i.test(text);
}

export function isPlanRequest(query) {
  const text = query.trim().replace(/[。！？?!]$/u, '').replace(/^(?:请(?:帮我)?|帮我|我想要?|我要|please\s+)\s*/i, '');
  const op = manage.exec(text);
  if (op) return managesPlan(text, op[1]);
  if (create.test(text) || /^批量(?:调研|研究|生成|执行|跑)/u.test(text)) return true;
  if (englishPlan(text)) return true;
  const instruction = text.replace(/^(?:用[^，,]+搭子[,，]|让搭子「[^」]*」|让搭子)\s*/u, '');
  if (/每(?:个)?(?:工作日|交易日|周|月|天).*各(?:跑|生成|做)一份/u.test(instruction)) return true;
  return cadence.test(instruction) && runReport.test(instruction) && !/(?:面向谁|是谁|是什么|有哪些)$/u.test(instruction);
}

export function planUnavailable(json) {
  const env = process.env;
  const zh = /^zh/i.test(env.LC_ALL || env.LC_MESSAGES || env.LANG || '');
  return failure(json, 2, 'schedule_not_supported', zh
    ? '请在 Cue 站内或外部 Agent 管理定时任务。未提交调研。'
    : 'Manage schedules on the Cue website or in your agent. No research was submitted.');
}
