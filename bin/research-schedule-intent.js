const schedule = '(?:定时计划|定期计划|调度计划|计划|排期)';
const chinese = /^(?:请(?:帮我)?\s*|帮我\s*)?(查看|显示|列出|查询|查一下|看一下|看看|暂停|恢复|重新启用)\s*(.*)$/u;
const readPrefix = /^(?:(?:定时|定期|调度)计划|(?:计划|排期)(?=$|[\s「『“"':：的历运今昨列表]))\s*[:：]?\s*/u;
const writePrefix = new RegExp('^' + schedule + '\\s*[:：]?\\s*', 'u');
const suffixedSchedule = new RegExp('^(.+?)(?:的)?' + schedule + '(?=$|[\\s的今昨历运客0-9])(.*)$', 'u');
const english = /^(?:please\s+)?(show|list|view|check|pause|resume)\s+(?:me\s+)?(?:(?:my|the|all)\s+)*(?:(?:scheduled research)|(?:(?:research\s+)?schedules?))\b\s*:?\s*(.*)$/i;
const quoted = /^(?:「([^」]*)」|『([^』]*)』|“([^”]*)”|"([^"]*)"|'([^']*)')$/u;
const chineseDate = /\s*(?:在\s*)?(今天|今日|昨天|昨日|[0-9]{4}-[0-9]{2}-[0-9]{2})$/u;
const englishDate = /(?:^|\s+)(?:on\s+)?(today|yesterday|[0-9]{4}-[0-9]{2}-[0-9]{2})$/i;
const chineseHistory = /(?:的\s*)?(?:运行历史|运行记录|执行历史|历史(?:记录)?)$/u;
const englishHistory = /(?:^|\s+)(?:run\s+)?history$/i;
const chineseItem = /(?:^|的\s*|\s+|(?<=[」』”"']))客群\s*[:：]?\s*/u;

function nameOf(value) {
  const text = value.trim();
  const match = quoted.exec(text);
  return match ? match.slice(1).find(part => part !== undefined).trim() : text;
}

function outsideQuotes(text) {
  return text.replace(/「[^」]*」|『[^』]*』|“[^”]*”|"[^"]*"|'[^']*'/gu, part => part[0] + '_'.repeat(part.length - 2) + part.at(-1));
}

function mutation(verb) {
  if (['暂停', 'pause'].includes(verb)) return 'pause';
  if (['恢复', '重新启用', 'resume'].includes(verb)) return 'resume';
}

function target(text, startsWithHistory, historySuffix, dateSuffix) {
  let day = dateSuffix.exec(text);
  let history = historySuffix.exec(day ? text.slice(0, day.index).trimEnd() : text);
  if (history) {
    text = text.slice(0, history.index).trimEnd();
    if (!day) {
      day = dateSuffix.exec(text);
      if (day) text = text.slice(0, day.index);
    }
  } else if (startsWithHistory && day) {
    text = text.slice(0, day.index);
  } else {
    day = undefined;
  }
  return { text: text.trim(), history: Boolean(history) || startsWithHistory, date: day?.[1].toLowerCase() };
}

function scheduleTarget(text, selector) {
  const itemClause = selector.exec(outsideQuotes(text));
  if (!itemClause) return { name: nameOf(text) };
  const name = text.slice(0, itemClause.index).trim();
  const item = text.slice(itemClause.index + itemClause[0].length).trim();
  // A plain plan name may itself contain the words "item", "audience" or "客群".
  const delimited = quoted.test(name) || quoted.test(item) || /[:：]/u.test(itemClause[0]);
  return delimited ? { name: nameOf(name), item: nameOf(item) } : { name: nameOf(text) };
}

function chineseIntent(verb, input) {
  let text = input.replace(/^(?:(?:我(?:的)?|所有|全部)\s*)+(?=定时计划|定期计划|调度计划|计划|排期)/u, '');
  const buddy = /^搭子\s*(「[^」]+」|『[^』]+』|“[^”]+”|"[^"]+"|[^的:：]+?)\s*(?:的|[:：])\s*/u.exec(text);
  if (buddy) text = text.slice(buddy[0].length);
  const leading = /^(?:历史(?:记录)?|运行记录)[:：]?\s*/u.exec(text);
  if (leading) text = text.slice(leading[0].length);
  const action = mutation(verb);
  const prefix = action ? writePrefix : readPrefix;
  const groupedTarget = action ? text.replace(/^分组计划\s*[:：]?\s*/u, '') : text;
  let requiresItem = false;
  if (groupedTarget !== text && scheduleTarget(groupedTarget, chineseItem).item !== undefined) {
    text = groupedTarget;
  } else if (prefix.test(text)) {
    text = text.replace(prefix, '');
  } else {
    const suffix = suffixedSchedule.exec(text);
    if (!suffix) return undefined;
    const tail = suffix[2].trim();
    if (tail) {
      const modifier = target(tail.replace(/^的\s*/u, ''), false, chineseHistory, chineseDate);
      const itemClause = chineseItem.exec(outsideQuotes(tail));
      requiresItem = !modifier.history || Boolean(modifier.text);
      if (requiresItem && itemClause?.index !== 0) return undefined;
    }
    text = (suffix[1].trimEnd() + ' ' + tail).trim();
  }
  if (/^(?:列表|清单)$/u.test(text)) text = '';
  const parsed = target(text, Boolean(leading), chineseHistory, chineseDate);
  const { history, date } = parsed;
  const { name, item } = scheduleTarget(parsed.text, chineseItem);
  if (requiresItem && item === undefined) return undefined;
  return { action: action ?? (history ? 'history' : name ? 'detail' : 'list'), name, item, buddy: buddy ? nameOf(buddy[1]) : undefined, date, history };
}

function englishIntent(verb, input) {
  let text = input;
  const buddyClause = /(?:^|\s)(?:for|by)\s+(?:the\s+)?buddy\s+/i.exec(outsideQuotes(text));
  let buddy, buddyDate;
  if (buddyClause) {
    const descriptor = text.slice(buddyClause.index + buddyClause[0].length);
    buddyDate = englishDate.exec(outsideQuotes(descriptor));
    buddy = nameOf(buddyDate ? descriptor.slice(0, buddyDate.index) : descriptor);
    text = text.slice(0, buddyClause.index).trim();
  }
  const leading = /^(?:run\s+)?history\b\s*(?:for\s+)?/i.exec(text);
  const action = mutation(verb.toLowerCase());
  if (leading) {
    text = text.slice(leading[0].length);
  } else if (/^(?:of|for)\s+/i.test(text)) {
    text = text.replace(/^(?:of|for)\s+/i, '');
    if (!action && !quoted.test(text)) return undefined;
  }
  const parsed = target(text, Boolean(leading), englishHistory, englishDate);
  const { history, date } = parsed;
  const { name, item } = scheduleTarget(parsed.text, /(?:^|\s+)(?:item|audience)\b\s*:?\s*/i);
  return { action: action ?? (history ? 'history' : name ? 'detail' : 'list'), name, item, buddy, date: date ?? buddyDate?.[1].toLowerCase(), history };
}

export function researchScheduleIntent(query) {
  const text = query.trim().replace(/[。！？?!]$/u, '').trim();
  const zh = chinese.exec(text);
  if (zh) return chineseIntent(zh[1], zh[2]);
  const en = english.exec(text);
  if (en) return englishIntent(en[1], en[2]);
}
