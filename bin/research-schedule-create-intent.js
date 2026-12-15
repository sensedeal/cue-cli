const scheduleExample = '为搭子「投顾」创建定时计划「科技早报」：每个工作日 08:30，研究「科技股有哪些重要变化？」';
export const scheduleUsage = 'cue research "' + scheduleExample + '" --json';

const createPlan = /^(?:请(?:帮我)?|帮我|我想要?|我要)?\s*(?:创建|新建|设置|添加|安排)\s*(?:一个|一条)?\s*(?:定时计划|定期计划|排期)/u;
const grouped = /^(?:(?:请|帮我)\s*)?(?:(?:(?:为|给)\s*搭子.*?)?(?:创建|新建|设置|添加)\s*(?:批次|分组|批量)|批量(?:调研|研究|生成|执行|跑))/u;
const cadence = /(?:每个工作日|工作日|每天|每日|每周[一二三四五六日天](?:[、和及](?:周)?[一二三四五六日天])*|每个交易日)/u;
const optionalRequest = String.raw`^(?:请(?:帮我)?\s*)?`;
const namedBuddy = String.raw`用[^，,。；;\r\n]+搭子`;
const clockTime = String.raw`(?:\d{1,2}:\d{2}|[零一二两三四五六七八九十0-9]{1,3}\s*点)`;
const beijingWeekday = String.raw`每(?:个)?工作日\s*[,，]?\s*北京时间\s*(?:早上|上午)?\s*` + clockTime;
const reportTarget = String.raw`[^，,。；;？！!?\r\n]*?(?:早报|晚报|日报|周报|报告|计划)\s*(?=[，,。；;！!]|$)`;
const reportRun = String.raw`\s*[,，]?\s*(?:帮我)?\s*跑(?!出来|[的过了])` + reportTarget;
const buddyTimedRun = new RegExp(optionalRequest + namedBuddy + String.raw`\s*[,，]\s*` + beijingWeekday + reportRun, 'u');
const tradingDayCadence = /(?:每(?:个|逢)?|按)\s*(?:A\s*股\s*)?交易日/iu;
const tradingDayRun = new RegExp(String.raw`^(?:请(?:帮我)?|帮我)?\s*(?:` + namedBuddy + String.raw`\s*[,，]\s*)?(?:在\s*)?`
  + tradingDayCadence.source + String.raw`\s*(?:[,，]\s*)?(?:北京时间\s*)?(?:(?:(?:早上|上午|中午|下午|晚上)\s*)?`
  + clockTime + String.raw`\s*(?:[,，]\s*)?)?(?:帮我\s*)?(?:跑|运行|生成|做|出|发)(?!\s*(?:出来|[的过了]))` + reportTarget, 'iu');
const timedBuddyRun = new RegExp(optionalRequest + beijingWeekday + String.raw`\s*[,，]\s*` + namedBuddy + String.raw`\s*跑`, 'u');
const recurringInstruction = /^(?:(?:请(?:帮我)?|帮我|让搭子)\s*)?(?:安排|设置)?\s*(?:在)?(?:每个工作日|每天|每日|每周[^，,\s]*|每月[^，,\s]*|每个交易日)\s*[,，]?\s*(?:早上|上午|中午|下午|晚上)?\s*(?:(?:\d{1,2}:\d{2}|[零一二两三四五六七八九十0-9]{1,3}点(?:半|[0-9]{1,2}分)?)\s*)?(?:帮我)?\s*(?:跑|做|运行|生成|调研|研究|出|发|安排|创建|设置)/u;
const timedWorkday = /^(?:请\s*|帮我\s*)?工作日\s*(?:早上|上午|中午|下午|晚上)?\s*(?:\d{1,2}:\d{2}|[零一二两三四五六七八九十0-9]{1,3}点(?:半|[0-9]{1,2}分)?)\s*(?:帮我)?\s*(?:跑|做|运行|生成|调研|研究|出|发)/u;
const timedResearch = /^(?:请(?:帮我)?|帮我|我想要?|我要)?\s*(?:预约|安排|设置|创建|新建)\s*(?:定时|定期|周期性)(?:调研|研究|报告|任务)/u;
const multiple = /(?:跑|做|运行|生成|创建|做成|各跑|研究)\s*(?:[两二三四五六七八九十多]|[2-9]|[1-9]\d+)\s*(?:份|条|个|项|次)|各(?:跑|做|出|研究)?(?:一|1)份|两份|两条计划/u;
const englishRecurring = /^(?:please\s+)?(?:run|create|schedule|generate|send|set up)\b.+\b(?:daily|weekly|monthly|recurring|every\s+(?:business day|weekday|day|week|month|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)s?|on weekdays)\b/i;
const englishTradingDay = String.raw`(?:every|each)\s+(?:A[- ]share\s+)?trading day\b`;
const englishClockTime = String.raw`at\s+\d{1,2}(?::\d{2})?(?:\s*[ap]m)?`;
const englishReport = String.raw`(?:(?:research\s+)?(?:reports?|briefs?|tasks?|schedules?)|research)\b`;
const englishReportRun = String.raw`(?:run|create|schedule|generate|send|set up)\s+(?:(?!`
  + englishReport + String.raw`)[\w-]+\s+)*` + englishReport;
const englishTrailingCadence = '(?:' + englishTradingDay + String.raw`|on\s+` + englishTradingDay + String.raw`\s+` + englishClockTime + ')';
const englishTradingDayRun = new RegExp(String.raw`^(?:please\s+)?(?:`
  + englishReportRun + String.raw`\s+(?:` + englishClockTime + String.raw`\s+)?` + englishTrailingCadence
  + '|' + englishTradingDay + String.raw`(?:\s+` + englishClockTime + String.raw`)?\s*,?\s+` + englishReportRun + ')', 'i');
const englishSchedule = /^(?:please\s+)?(?:create|set up|schedule)\s+(?:(?:a|an|one|two|three|several|multiple|[0-9]+)\s+)?(?:research\s+)?schedules?\b/i;
const englishCadenceFirst = /^(?:please\s+)?(?:every\s+(?:weekday|business day|day|week|month)s?|on weekdays)\s*[,]?\s*(?:run|generate|create|schedule|send)\b/i;
const englishMultiple = /\b(?:two|three|multiple|several|[2-9]|[1-9]\d+)\s+(?:(?:daily|weekly|monthly|recurring|independent|research)\s+){0,3}(?:reports?|plans?|schedules?|researches?)\b/i;
const field = String.raw`(?:「[^」]+」|“[^”]+”|"[^"]+")`;
const syntax = new RegExp(
  '^\\s*(?:请\\s*)?(?:为|给)\\s*搭子\\s*(?<buddy>' + field + ')'
  + '\\s*(?:创建|新建|设置)\\s*(?:定时计划|研究计划)\\s*(?<name>' + field + ')'
  + '\\s*[:：,，]?\\s*(?<frequency>' + cadence.source + ')\\s*(?<time>\\d{2}:\\d{2})'
  + '\\s*(?:[（(](?<zone>[^()（）]+)[）)])?\\s*[,，、]?\\s*(?:研究|调研|问题)\\s*[:：]?\\s*(?<question>' + field + ')'
  + '\\s*[。！]?$',
  'u',
);
const weekdays = '一二三四五六日';
const timePattern = /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/;
const unquote = text => text.slice(1, -1).trim();

function days(phrase) {
  if (phrase.endsWith('工作日')) return ['1', '2', '3', '4', '5'];
  if (phrase === '每天' || phrase === '每日') return ['1', '2', '3', '4', '5', '6', '7'];
  if (!phrase.startsWith('每周')) return undefined;
  return [...new Set([...phrase.replaceAll('天', '日')].filter(day => weekdays.includes(day))
    .map(day => String(weekdays.indexOf(day) + 1)))].sort();
}

export function scheduleCreationIntent(query) {
  const outside = query.trim().replace(/「[^」]*」|“[^”]*”|"[^"]*"/gu, ' ');
  if (grouped.test(outside)) return { error: 'independent_schedules_only' };
  const directedCreation = /^(?:请\s*)?(?:为|给)\s*搭子.*(?:创建|新建|设置)\s*(?:定时计划|研究计划)/u.test(outside);
  const explicitCreation = directedCreation || createPlan.test(outside) || timedResearch.test(outside);
  const recurring = recurringInstruction.test(outside);
  if (tradingDayRun.test(outside) || englishTradingDayRun.test(outside)
    || (tradingDayCadence.test(outside) && (explicitCreation || recurring))) {
    return { error: 'trading_calendar_unsupported' };
  }
  if (buddyTimedRun.test(outside) || (timedBuddyRun.test(outside) && multiple.test(outside))) {
    return { error: 'schedule_input_required' };
  }
  if (englishRecurring.test(outside) || englishSchedule.test(outside) || englishCadenceFirst.test(outside)) {
    return { error: englishMultiple.test(outside) ? 'multiple_schedules_required' : 'schedule_input_required' };
  }
  const several = multiple.test(outside);
  const repeats = /(?:每(?:个)?(?:工作日|交易日|星期|周|日|天|月|季度|年)|每日)/u.test(outside);
  const recurringMultiple = several && repeats && /(?:跑|做|生成|创建|安排)/u.test(outside)
    && !/^(?:请\s*)?(?:调研|研究|比较|分析|介绍|解释)/u.test(outside);
  const directedRecurrence = repeats && /^(?:请(?:帮我)?\s*)?(?:让|请|给|为)\s*搭子/u.test(outside)
    && /(?:跑|做|生成|创建|安排|调研|研究)/u.test(outside);
  if (!explicitCreation && !recurring && !timedWorkday.test(outside) && !recurringMultiple && !directedRecurrence) return undefined;
  if (several) return { error: 'multiple_schedules_required' };

  const match = syntax.exec(query);
  if (!match) return { error: 'schedule_input_required' };
  const { buddy: requestedBuddy, name: requestedName, frequency, time, zone, question } = match.groups;
  const buddy = unquote(requestedBuddy);
  const name = unquote(requestedName);
  const text = unquote(question);
  const separatesDeliverables = /(?:分别|各(?:跑|做|出|生成|研究)?(?:一|1)份|^(?:请\s*)?(?:跑|做|生成|创建))/u.test(text);
  if ((text.match(/[?？]/gu)?.length ?? 0) > 1 || /\r|\n/u.test(text) || (separatesDeliverables && multiple.test(text))) {
    return { error: 'multiple_schedules_required' };
  }
  const dates = days(frequency);
  const timezone = (zone ?? 'Asia/Shanghai').trim();
  if (!buddy || !name || !text || !dates?.length || !timePattern.test(time) || timezone !== 'Asia/Shanghai') {
    return { error: 'schedule_input_required' };
  }
  return { body: { buddy, query: text, name, schedule: { type: 'weekly', time, dates, timezone } } };
}
