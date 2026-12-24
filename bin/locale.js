const locale = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || '';
export const zh = /^zh(?:$|[_.-])/i.test(locale);
