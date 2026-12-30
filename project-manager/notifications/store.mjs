import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
export const tokenHash = value => createHash('sha256').update(value).digest('hex');
export const DEFAULT_QUIET_HOURS = { enabled: true, startHour: 22, endHour: 7 };
export const QUIET_SUMMARY_HOUR = 7;
export const QUIET_SUMMARY_MINUTE = 30;

export const DEFINITIONS = {
  'rights-price': { name: '各权益回收价格', kind: 'poll', pollMinutes: 120, pushMinutes: 120 },
  'starbucks-price': { name: '星巴克高价提醒', kind: 'poll', pollMinutes: 30, pushMinutes: 60, threshold: 26.5 },
  'heping-price': { name: '和平精英回收价格', kind: 'poll', pollMinutes: 60, pushMinutes: 60, threshold: 18 },
  'heping-ready': { name: '和平精英可提交提醒', kind: 'poll', pollMinutes: 30, pushMinutes: 0 },
  'tariff-change': { name: '资费专区变更', kind: 'event', pollMinutes: 30, pushMinutes: 0 },
  'qqt-rush': { name: '全球通抢购结果', kind: 'event', pollMinutes: 0, pushMinutes: 0 },
  'qqt-sync': { name: '全球通 Token 同步', kind: 'event', pollMinutes: 0, pushMinutes: 0 },
  'cookie-events': { name: '账号登录与失效通知', kind: 'event', pollMinutes: 0, pushMinutes: 0 },
  'wed-stock': { name: '周三话费券库存', kind: 'event', pollMinutes: 15, pushMinutes: 15 },
};
export const blankService = (id) => ({
  id, enabled: true, recipientIds: [], ...DEFINITIONS[id],
  template: id === 'heping-ready' || id === 'cookie-events' ? 'html' : 'markdown',
  titleTemplate: id === 'heping-ready' ? '{phone} 可提交' : '{title}',
  contentTemplate: id === 'heping-ready' ? '{phone} {submitTime}' : '{content}',
  startHour: 0, endHour: 24, weekdays: [1, 2, 3, 4, 5, 6, 7],
  productIds: [], categoryIds: [], phoneFilter: [], timeoutSeconds: 15, queryAttempts: 2,
  priceField: 'submit_reward',
  messageTtlMinutes: DEFINITIONS[id].pollMinutes || 60,
});

export async function readJson(file, fallback) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return fallback; throw new Error('推送配置或状态文件不可读'); }
}
export async function atomicJson(file, value) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  await rename(tmp, file);
}
export async function envValues(file) {
  try { return Object.fromEntries((await readFile(file, 'utf8')).split(/\r?\n/).map(l => l.trim().replace(/^export\s+/, '')).filter(l => l && !l.startsWith('#') && l.includes('=')).map(l => {
    const at = l.indexOf('='); return [l.slice(0, at).trim(), l.slice(at + 1).trim().replace(/^['"]|['"]$/g, '')];
  })); } catch (e) { if (e.code === 'ENOENT') return {}; throw e; }
}

export async function initialConfig(root) {
  const env = await envValues(path.join(root, 'qqtlocal-rights/.env'));
  const cookieEnv = {};
  for (const name of ['.env', '.env.production', '.env.local', '.env.production.local']) Object.assign(cookieEnv, await envValues(path.join(root, '免登录进入全球通/cookie-app', name)));
  const recipients = [];
  function add(name, token, enabled = true, channel = 'wechat') {
    if (!token) return null;
    const prev = recipients.find(r => r.token === token);
    if (prev) return prev.id;
    const id = randomUUID(); recipients.push({ id, name, token, enabled, channel, dailyLimit: 200 }); return id;
  }
  const enabled = !['0', 'false', 'off', 'no'].includes(String(env.PUSHPLUS_ENABLED || '1').toLowerCase());
  const original = add('原默认接收人', env.PUSHPLUS_TOKEN, enabled, env.PUSHPLUS_CHANNEL || 'wechat');
  const cookie = add('账号通知默认接收人', cookieEnv.PUSHPLUS_TOKEN, !['0', 'false', 'off', 'no'].includes(String(cookieEnv.PUSHPLUS_ENABLED || '1').toLowerCase()), cookieEnv.PUSHPLUS_CHANNEL || 'wechat');
  const priceIds = [];
  for (const r of await readJson(path.join(root, 'starbucks-price-monitor/pushplus-users.local.json'), [])) {
    const id = add(r.name || '价格接收人', r.use_default_token ? env.PUSHPLUS_TOKEN : r.token, r.enabled !== false && (!r.use_default_token || enabled));
    if (id && r.enabled !== false && !priceIds.includes(id)) priceIds.push(id);
  }
  if (!priceIds.length && original) priceIds.push(original);
  const services = Object.fromEntries(Object.keys(DEFINITIONS).map(id => [id, blankService(id)]));
  for (const s of Object.values(services)) s.recipientIds = s.kind === 'poll' ? [...priceIds] : [s.id === 'cookie-events' ? cookie : original].filter(Boolean);
  const subscriptions = await readJson(path.join(root, '免登录进入全球通/cookie-app/data/public-link-push-config.json'), { items: {} });
  for (const sub of Object.values(subscriptions.items || {})) {
    if (!sub.pushplusToken) continue;
    const existed = recipients.some(r => r.token === sub.pushplusToken);
    const id = add(`账号专属订阅 ${String(sub.linkId || '').slice(0, 6)}`, sub.pushplusToken, sub.pushplusEnabled === true);
    const person = recipients.find(r => r.id === id); person.aliases = [tokenHash(sub.pushplusToken)];
    if (!existed) person.subscriptionOnly = true;
    for (const service of ['cookie-events', 'qqt-rush', 'qqt-sync']) if (!services[service].recipientIds.includes(id)) services[service].recipientIds.push(id);
  }
  return { version: 1, revision: 1, recipients, services, quietHours: { ...DEFAULT_QUIET_HOURS }, blockedSubscriptionHashes: [], sources: { hepingToken: '', rightsToken: '' } };
}

const fail = (message) => { const e = new Error(message); e.statusCode = 400; throw e; };
const integer = (v, low, high, name) => { if (!Number.isInteger(v) || v < low || v > high) fail(`${name}须为 ${low}～${high} 的整数`); return v; };
const text = (v, max, name) => { if (typeof v !== 'string' || v.length > max) fail(`${name}格式不正确或过长`); return v.trim(); };
export function validateConfig(input, previous) {
  if (input?.revision !== previous.revision) { const e = new Error('配置已被更新，请刷新后重新编辑'); e.statusCode = 409; throw e; }
  if (!Array.isArray(input.recipients) || input.recipients.length > 100) fail('接收人最多 100 位');
  const ids = new Set(); const tokens = new Set();
  const recipients = input.recipients.map(r => {
    const id = text(r.id, 80, '接收人 ID');
    if (!/^[\w-]{1,80}$/.test(id) || ids.has(id)) fail('接收人 ID 不合法或重复'); ids.add(id);
    const name = text(r.name, 60, '接收人名称'); if (!name) fail('请填写接收人名称');
    const token = r.token ? text(r.token, 256, 'PushPlus Token') : previous.recipients.find(p => p.id === id)?.token;
    if (!token || !/^[a-zA-Z0-9_-]{6,256}$/.test(token)) fail('请填写有效的 PushPlus Token');
    if (tokens.has(token)) fail('同一个 PushPlus Token 不能重复添加'); tokens.add(token);
    if (typeof r.enabled !== 'boolean') fail('接收人开关格式错误');
    if (!['wechat', 'mail', 'webhook', 'cp', 'sms'].includes(r.channel)) fail('推送通道不支持');
    const delivery = {};
    for (const field of ['topic', 'to', 'webhook']) delivery[field] = text(r[field] || '', 256, '推送目标');
    if (delivery.to && delivery.topic) fail('好友令牌和群组编码只能填写一项');
    if (r.channel === 'webhook' && !delivery.webhook) fail('Webhook 通道需要填写预先配置的 Webhook 编码');
    const previousPerson = previous.recipients.find(p => p.id === id);
    return { id, name, token, enabled: r.enabled, channel: r.channel, ...delivery, dailyLimit: integer(r.dailyLimit, 0, 2000, '每日发送上限'), ...(previousPerson?.aliases ? { aliases: previousPerson.aliases, subscriptionOnly: previousPerson.subscriptionOnly === true } : {}) };
  });
  const services = {};
  for (const [id, def] of Object.entries(DEFINITIONS)) {
    const s = input.services?.[id]; if (!s || typeof s.enabled !== 'boolean') fail(`${def.name}配置缺失`);
    if (!Array.isArray(s.recipientIds) || s.recipientIds.some(id => !ids.has(id))) fail('服务引用了不存在的接收人');
    if (!['txt', 'markdown', 'html', 'json'].includes(s.template)) fail('消息格式不支持');
    const next = { ...blankService(id), enabled: s.enabled, recipientIds: [...new Set(s.recipientIds)], template: s.template,
      pollMinutes: def.pollMinutes ? integer(s.pollMinutes, 1, 10080, '查询间隔（分钟）') : 0,
      pushMinutes: integer(s.pushMinutes, 0, 10080, '推送间隔（分钟）'),
      titleTemplate: text(s.titleTemplate, 200, '标题模板'), contentTemplate: text(s.contentTemplate, 10000, '正文模板'),
      startHour: integer(s.startHour, 0, 23, '开始小时'), endHour: integer(s.endHour, 1, 24, '结束小时'),
      timeoutSeconds: integer(s.timeoutSeconds, 3, 60, '查询超时'), queryAttempts: integer(s.queryAttempts, 1, 3, '查询尝试次数'),
      messageTtlMinutes: integer(s.messageTtlMinutes, 1, 10080, '消息有效期（分钟）'),
    };
    if (!next.titleTemplate || !next.contentTemplate || next.startHour === next.endHour) fail('模板和生效时间不能为空');
    const allowed = new Set(['title', 'content', 'service', 'time', 'price', 'phone', 'submitTime']);
    for (const template of [next.titleTemplate, next.contentTemplate]) {
      for (const match of template.matchAll(/\{([\w]+)\}/g)) if (!allowed.has(match[1])) fail(`未知模板变量：${match[1]}`);
    }
    if (!Array.isArray(s.weekdays) || !s.weekdays.length || s.weekdays.some(d => !Number.isInteger(d) || d < 1 || d > 7)) fail('请选择有效的生效星期');
    next.weekdays = [...new Set(s.weekdays)];
    for (const key of ['productIds', 'categoryIds']) {
      if (!Array.isArray(s[key]) || s[key].length > 300 || s[key].some(v => !Number.isInteger(v) || v <= 0)) fail('商品和分类须为正整数 ID 列表');
      next[key] = [...new Set(s[key])];
    }
    if (!Array.isArray(s.phoneFilter) || s.phoneFilter.length > 300 || s.phoneFilter.some(v => typeof v !== 'string' || !/^1\d{10}$/.test(v))) fail('号码筛选须为完整的 11 位手机号');
    next.phoneFilter = [...new Set(s.phoneFilter)];
    if (!['submit_reward', 'special_submit_reward_blue'].includes(s.priceField)) fail('和平精英价格类型不支持');
    next.priceField = s.priceField;
    if (def.threshold !== undefined) {
      if (typeof s.threshold !== 'number' || !Number.isFinite(s.threshold) || s.threshold < 0 || s.threshold > 100000) fail('价格阈值格式错误');
      next.threshold = s.threshold;
      if (!next.pushMinutes) fail('价格提醒推送间隔须大于零');
    }
    services[id] = next;
  }
  const quietInput = input.quietHours || previous.quietHours || DEFAULT_QUIET_HOURS;
  if (typeof quietInput.enabled !== 'boolean') fail('免打扰开关格式错误');
  const quietHours = {
    enabled: quietInput.enabled,
    startHour: integer(quietInput.startHour, 0, 23, '免打扰开始时间'),
    endHour: integer(quietInput.endHour, 1, 24, '免打扰结束时间'),
  };
  if (quietHours.startHour === quietHours.endHour) fail('免打扰开始和结束时间不能相同');
  const sources = { ...previous.sources };
  for (const key of ['hepingToken', 'rightsToken']) {
    if (input.sources?.[key] === null) sources[key] = '';
    else if (input.sources?.[key]) {
      const token = text(input.sources[key], 4096, '查询凭据'); if (/[\r\n]/.test(token)) fail('凭据不能包含换行');
      sources[key] = token.replace(/^Bearer\s+/i, '');
    }
  }
  const blockedSubscriptionHashes = [...new Set([...(previous.blockedSubscriptionHashes || []), ...previous.recipients.filter(r => !ids.has(r.id)).flatMap(r => r.aliases || [])])];
  return { version: 1, revision: previous.revision + 1, recipients, services, quietHours, sources, blockedSubscriptionHashes };
}

export function publicConfig(config) {
  const { blockedSubscriptionHashes, ...safe } = config;
  return structuredClone({ ...safe, recipients: config.recipients.map(({ token, aliases, ...r }) => ({ ...r, tokenConfigured: !!token, subscription: !!aliases?.length })),
    sources: { hepingTokenConfigured: !!config.sources.hepingToken, hepingLoginConfigured: !!(config.sources.hepingLogin?.username && config.sources.hepingLogin?.password), rightsTokenConfigured: !!config.sources.rightsToken } });
}
export function inWindow(s, now) {
  const parts = chinaParts(now);
  return s.weekdays.includes(parts.weekday) && (s.startHour < s.endHour ? parts.hour >= s.startHour && parts.hour < s.endHour : parts.hour >= s.startHour || parts.hour < s.endHour);
}
export function chinaParts(time) {
  const date = new Date(time + 8 * 3600000);
  const year = date.getUTCFullYear(); const month = date.getUTCMonth() + 1; const day = date.getUTCDate();
  return { year, month, day, hour: date.getUTCHours(), minute: date.getUTCMinutes(), weekday: date.getUTCDay() || 7,
    date: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}` };
}
export function shiftChinaDate(dateText, days) {
  const date = new Date(`${dateText}T00:00:00Z`); date.setUTCDate(date.getUTCDate() + days);
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
}
export function inQuietHours(settings, now) {
  if (!settings?.enabled) return false;
  const { hour } = chinaParts(now);
  return settings.startHour < settings.endHour ? hour >= settings.startHour && hour < settings.endHour : hour >= settings.startHour || hour < settings.endHour;
}
export function quietWindowKey(settings, now) {
  if (!inQuietHours(settings, now)) return null;
  const parts = chinaParts(now);
  return settings.startHour > settings.endHour && parts.hour < settings.endHour ? shiftChinaDate(parts.date, -1) : parts.date;
}
export function quietSummaryDue(settings, now) {
  if (!settings?.enabled || inQuietHours(settings, now)) return false;
  const { hour, minute } = chinaParts(now);
  return hour > QUIET_SUMMARY_HOUR || (hour === QUIET_SUMMARY_HOUR && minute >= QUIET_SUMMARY_MINUTE);
}
export function quietSummaryWindowKey(now) {
  return shiftChinaDate(chinaParts(now).date, -1);
}
export const chinaTime = time => new Date(time).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
export function renderTemplate(template, vars, format = 'txt') {
  return template.replace(/\{(title|content|service|time|price|phone|submitTime)\}/g, (_, key) => {
    const v = String(vars[key] ?? '');
    return format === 'html' ? v.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll('\r\n', '\n').replaceAll('\r', '\n').replaceAll('\n', '<br>') : format === 'json' ? JSON.stringify(v).slice(1, -1) : v;
  });
}
