import path from 'node:path';
import { randomBytes, randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import { readdir, unlink } from 'node:fs/promises';
import { atomicJson, readJson, initialConfig, publicConfig, validateConfig, inWindow, chinaTime, chinaParts, inQuietHours, quietWindowKey, quietSummaryDue, quietSummaryWindowKey, renderTemplate, DEFINITIONS, DEFAULT_QUIET_HOURS } from './store.mjs';
import { queryRights, rightsMessages, queryHepingPrice, queryHepingPhones, loginHeping } from './sources.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const QUIET_SUMMARY_ID = 'quiet-summary';
// Only these two scheduled notifications are time-sensitive. Do not treat them as manual sends.
function immediateNotice(event) {
  return event.manual === true || (event.serviceId === 'cookie-events' && !event.recipientId &&
    (event.commandNotice === 'warmup' || event.commandNotice === 'result'));
}
const QUIET_SUMMARY_SERVICE = {
  id: QUIET_SUMMARY_ID, name: '夜间推送摘要', kind: 'event', enabled: true, recipientIds: [], template: 'markdown',
  titleTemplate: '{title}', contentTemplate: '{content}', pushMinutes: 0, messageTtlMinutes: 60,
  startHour: 0, endHour: 24, weekdays: [1, 2, 3, 4, 5, 6, 7],
};

function compactSummaryText(value, max = 220) {
  const text = String(value || '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function summaryContent(records, windowKey, summaryDate, quietHours) {
  const groups = new Map();
  for (const record of records) {
    const group = groups.get(record.serviceId) || { name: record.serviceName || record.serviceId, records: [] };
    group.records.push(record); groups.set(record.serviceId, group);
  }
  const start = `${String(quietHours.startHour).padStart(2, '0')}:00`;
  const end = `${String(quietHours.endHour % 24).padStart(2, '0')}:00`;
  const lines = [`免打扰通知摘要`, `汇总时间：${windowKey} ${start} 至 ${summaryDate} ${end}`, `共 ${records.length} 条通知`];
  let shown = 0;
  for (const group of groups.values()) {
    lines.push(`【${group.name}】${group.records.length} 条`);
    for (const record of group.records) {
      if (shown >= 90 && record.serviceId !== 'tariff-change') continue;
      const detail = record.serviceId === 'tariff-change' ? record.content : compactSummaryText(record.content);
      lines.push(`- ${record.title || group.name}${detail ? `：${detail}` : ''}`); shown++;
    }
  }
  if (records.length > shown) lines.push(`其余 ${records.length - shown} 条已保留在运行记录中。`);
  return lines.join('\n');
}

export class NotificationHub {
  constructor({ root, runtimeDir, request = fetch, now = Date.now }) {
    this.root = root; this.dir = path.join(runtimeDir, 'notifications'); this.request = request; this.now = now;
    this.chain = Promise.resolve(); this.running = false;
  }
  async init() {
    this.config = await readJson(path.join(this.dir, 'config.json'), null) || await initialConfig(this.root);
    this.config.quietHours = { ...DEFAULT_QUIET_HOURS, ...(this.config.quietHours || {}) };
    this.state = await readJson(path.join(this.dir, 'state.json'), { services: {}, deliveries: {}, queue: [], logs: [], daily: {} });
    this.state.services ||= {}; this.state.deliveries ||= {}; this.state.queue ||= []; this.state.logs ||= []; this.state.daily ||= {};
    this.state.quietRecords ||= []; this.state.quietSummaryDate ||= null;
    this.secret = await readJson(path.join(this.dir, 'bridge.json'), null) || { secret: randomBytes(32).toString('hex'), port: Number(process.env.PORT || 7800) };
    this.secret.port = Number(process.env.PORT || 7800);
    await atomicJson(path.join(this.dir, 'config.json'), this.config);
    await atomicJson(path.join(this.dir, 'bridge.json'), this.secret);
    return this;
  }
  async exclusive(fn) {
    const result = this.chain.then(fn); this.chain = result.catch(() => {}); return result;
  }
  saveState() { return atomicJson(path.join(this.dir, 'state.json'), this.state); }
  status(id) { return this.state.services[id] ||= {}; }
  log(serviceId, outcome, message, recipientId = null) {
    this.state.logs.unshift({ time: new Date(this.now()).toISOString(), serviceId, outcome, message, recipientId });
    this.state.logs = this.state.logs.slice(0, 200);
  }
  view() {
    return { config: publicConfig(this.config), status: { services: this.state.services, pending: this.state.queue.length, logs: this.state.logs,
      quietPending: this.state.quietRecords.length, quietSummaryDate: this.state.quietSummaryDate, running: this.running, timezone: 'Asia/Shanghai' } };
  }

  recordQuietEvent(event, service) {
    if (immediateNotice(event)) return;
    const windowKey = quietWindowKey(this.config.quietHours, event.createdAt);
    if (!windowKey) return;
    const recordKey = `${event.key}:${event.recipientId || '*'}`;
    if (this.state.quietRecords.some(record => record.key === recordKey)) return;
    const recipientIds = event.recipientId ? [event.recipientId] : service.recipientIds.filter(id => {
      const recipient = this.config.recipients.find(item => item.id === id);
      return recipient?.enabled && !recipient.subscriptionOnly;
    });
    this.state.quietRecords.push({ key: recordKey, eventKey: event.key, windowKey, serviceId: event.serviceId,
      serviceName: service.name, title: compactSummaryText(event.vars?.title || service.name, 300), content: event.serviceId === 'tariff-change' ? String(event.vars?.content || '') : compactSummaryText(event.vars?.content || '', 2000),
      createdAt: event.createdAt, recipientIds });
    this.log(event.serviceId, 'quiet-held', '免打扰时段暂缓推送，已纳入次日 07:30 摘要');
  }

  async prepareQuietSummary(now) {
    if (!quietSummaryDue(this.config.quietHours, now)) return;
    const summaryDate = chinaParts(now).date; const windowKey = quietSummaryWindowKey(now);
    await this.exclusive(async () => {
      if (this.state.quietSummaryDate === summaryDate) return;
      const records = this.state.quietRecords.filter(record => record.windowKey === windowKey);
      const recipientRecords = new Map();
      for (const record of records) for (const recipientId of record.recipientIds || []) {
        const list = recipientRecords.get(recipientId) || []; list.push(record); recipientRecords.set(recipientId, list);
      }
      this.state.quietSummaryDate = summaryDate;
      const eventKeys = new Set(records.map(record => record.eventKey));
      this.state.queue = this.state.queue.filter(event => !eventKeys.has(event.key));
      for (const [recipientId, list] of recipientRecords) {
        const recipient = this.config.recipients.find(item => item.id === recipientId);
        if (!recipient?.enabled) continue;
        const key = `${QUIET_SUMMARY_ID}:${summaryDate}:${recipientId}`;
        if (this.state.queue.some(event => event.key === key)) continue;
        this.state.queue.push({ key, serviceId: QUIET_SUMMARY_ID, recipientId, createdAt: now, expiresAt: now + 24 * 3600000, fullContent: list.some(record => record.serviceId === 'tariff-change'),
          vars: { title: `夜间推送摘要 ${summaryDate}`, content: summaryContent(list, windowKey, summaryDate, this.config.quietHours) } });
        this.log(QUIET_SUMMARY_ID, 'summary-created', `已汇总 ${list.length} 条免打扰通知`, recipientId);
      }
      if (!records.length) this.log(QUIET_SUMMARY_ID, 'summary-created', '免打扰时段无待推送通知');
      await this.saveState();
    });
  }
  async update(input) {
    return this.exclusive(async () => {
      const next = validateConfig(input, this.config);
      const previous = this.config;
      await atomicJson(path.join(this.dir, 'config.json'), next); this.config = next;
      for (const [id, s] of Object.entries(next.services)) {
        if (s.kind === 'poll' && (JSON.stringify(s) !== JSON.stringify(previous.services[id]) || JSON.stringify(next.sources) !== JSON.stringify(previous.sources))) {
          this.status(id).lastQueryAttemptAt = 0;
          this.state.queue = this.state.queue.filter(e => e.serviceId !== id);
          if (id === 'heping-ready') this.status(id).phones = [];
        }
      }
      await this.saveState();
      return this.view();
    });
  }
  authenticated(req) {
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) return false;
    const supplied = Buffer.from(String(req.headers['x-notification-secret'] || ''));
    const expected = Buffer.from(this.secret.secret);
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  }
  async enqueue(serviceId, event) {
    if (!DEFINITIONS[serviceId] || DEFINITIONS[serviceId].kind !== 'event') throw Object.assign(new Error('未知通知服务'), { statusCode: 400 });
    if (typeof event?.title !== 'string' || typeof event.content !== 'string' || event.title.length > 500 || (serviceId !== 'tariff-change' && Buffer.byteLength(event.content) > 24000)) throw Object.assign(new Error('通知内容格式不正确或过长'), { statusCode: 400 });
    if (event.manual !== undefined && typeof event.manual !== 'boolean') throw Object.assign(new Error('通知触发方式必须是布尔值'), { statusCode: 400 });
    // Optional explicit per-account subscriptions retain their audience and remain governed by the service switch/template/window.
    if (event.token !== undefined && (typeof event.token !== 'string' || !/^[a-zA-Z0-9_-]{6,256}$/.test(event.token))) throw Object.assign(new Error('账号专属推送凭据格式错误'), { statusCode: 400 });
    return this.exclusive(async () => {
      const s = this.config.services[serviceId];
      if (!s.enabled) return { accepted: false, skipped: 'disabled' };
      let recipientId;
      if (event.token) {
        const hash = digest(event.token);
        if (this.config.blockedSubscriptionHashes?.includes(hash)) return { accepted: false, skipped: 'recipient-deleted' };
        let person = this.config.recipients.find(r => r.token === event.token || r.aliases?.includes(hash));
        if (!person) {
          if (this.config.recipients.length >= 100) throw Object.assign(new Error('接收人数量已达上限'), { statusCode: 409 });
          person = { id: randomUUID(), name: `账号专属订阅 ${hash.slice(0, 6)}`, token: event.token, aliases: [hash], subscriptionOnly: true, enabled: true, channel: event.channel || 'wechat', dailyLimit: 200 };
          this.config.recipients.push(person); s.recipientIds.push(person.id);
          this.config.revision++; await atomicJson(path.join(this.dir, 'config.json'), this.config);
        }
        if (!person.enabled || !s.recipientIds.includes(person.id)) return { accepted: false, skipped: 'recipient-disabled' };
        recipientId = person.id;
      }
      if (!event.token && !s.recipientIds.some(id => this.config.recipients.some(r => r.id === id && r.enabled))) return { accepted: false, skipped: 'no-recipient' };
      if (this.state.queue.length >= 1000) throw Object.assign(new Error('通知队列已满'), { statusCode: 503 });
      const key = `${serviceId}:${digest(String(event.id || `${event.title}:${event.content}`) + String(event.token || ''))}`;
      if (this.state.queue.some(e => e.key === key) || this.state.deliveries[`done:${key}`]) return { accepted: true, duplicate: true };
      const queued = { key, serviceId, createdAt: this.now(), vars: { title: event.title, content: event.content }, ...(event.manual === true ? { manual: true } : {}), ...(recipientId ? { recipientId } : {}) };
      if (serviceId === 'cookie-events' && !recipientId && ['warmup', 'result'].includes(event.commandNotice)) {
        queued.commandNotice = event.commandNotice;
      }
      this.state.queue.push(queued); this.recordQuietEvent(queued, s);
      await this.saveState(); return { accepted: true };
    });
  }
  async refreshHepingToken(config, settings) {
    const credentials = config.sources.hepingLogin;
    if (!credentials?.username || !credentials.password) throw new Error('请配置和平精英自动登录：导入和平精英登录 HAR');
    const token = config.sources.hepingToken;
    const hasSameCredentials = () => this.config.sources.hepingLogin?.username === credentials.username && this.config.sources.hepingLogin?.password === credentials.password;
    if (!hasSameCredentials()) throw new Error('和平精英登录配置已变更，请等待下轮查询');
    if (this.config.sources.hepingToken !== token) {
      if (!this.config.sources.hepingToken) throw new Error('和平精英查询凭据已清除，请等待下轮查询');
      return this.config.sources.hepingToken;
    }
    const previous = this.hepingLoginAttempt;
    if (previous && previous.username === credentials.username && previous.password === credentials.password && previous.token === token
      && (!previous.finishedAt || this.now() - previous.finishedAt < 60000)) return previous.promise;
    const attempt = { username: credentials.username, password: credentials.password, token, finishedAt: 0 };
    attempt.promise = (async () => {
      const refreshedToken = await loginHeping(credentials, settings, this.request);
      return this.exclusive(async () => {
        if (!hasSameCredentials()) throw new Error('和平精英登录配置已变更，请等待下轮查询');
        if (this.config.sources.hepingToken !== token) {
          if (!this.config.sources.hepingToken) throw new Error('和平精英查询凭据已清除，请等待下轮查询');
          return this.config.sources.hepingToken;
        }
        const next = { ...this.config, revision: this.config.revision + 1, sources: { ...this.config.sources, hepingToken: refreshedToken } };
        await atomicJson(path.join(this.dir, 'config.json'), next);
        this.config = next;
        this.log('heping-price', 'auth-refreshed', '和平精英已自动登录并保存查询凭据');
        await this.saveState();
        return refreshedToken;
      });
    })().finally(() => { attempt.finishedAt = this.now(); });
    this.hepingLoginAttempt = attempt;
    return attempt.promise;
  }
  async queryHeping(config, settings, query) {
    const run = token => query({ ...config, sources: { ...config.sources, hepingToken: token } }, settings, this.request);
    if (!config.sources.hepingToken) return run(await this.refreshHepingToken(config, settings));
    try { return await run(config.sources.hepingToken); }
    catch (error) {
      if (error.upstreamStatus !== 401) throw error;
      return run(await this.refreshHepingToken(config, settings));
    }
  }
  async query(id) {
    const config = this.config; const s = config.services[id]; const time = this.now();
    await this.exclusive(async () => { this.status(id).lastQueryAttemptAt = time; await this.saveState(); });
    try {
      let data;
      if (id === 'rights-price' || id === 'starbucks-price') data = await queryRights(config, s, this.request);
      else data = await this.queryHeping(config, s, id === 'heping-price' ? queryHepingPrice : queryHepingPhones);
      await this.exclusive(async () => {
        const st = this.status(id); st.lastQueryAt = this.now(); st.error = null;
        const current = this.config.services[id];
        // A configuration change during a query takes effect before any delivery.
        if (current !== s) { await this.saveState(); return; }
        if (id === 'heping-ready') { st.phones = data; }
        else {
          const price = id === 'starbucks-price' ? data.find(p => p.id === 473 && /星巴克30元/.test(p.name.replaceAll(' ', '')))?.price : data.price;
          if (id === 'starbucks-price' && (!Number.isFinite(price) || price > 30)) throw new Error('星巴克商品或面值校验失败');
          st.price = price; st.productCount = Array.isArray(data) ? data.length : undefined;
          // Poll notifications use only the latest successful sample; stale queued prices are discarded.
          this.state.queue = this.state.queue.filter(e => e.serviceId !== id);
          let messages = [];
          if (id === 'rights-price') messages = rightsMessages(data, s, time);
          else if (price > s.threshold) messages = [{ key: `${id}:${time}`, title: `¥${price.toFixed(2)} ${s.name}`, price: price.toFixed(2),
            content: id === 'heping-price' ? `和平精英提交奖励\n黑色：${data.black ?? '未知'}\n蓝色：${data.blue ?? '未知'}\n查询时间：${chinaTime(time)}` : `星巴克30元券回收价格：¥${price.toFixed(2)}\n查询时间：${chinaTime(time)}` }];
          for (const m of messages) {
            const queued = { key: m.key, serviceId: id, createdAt: time, expiresAt: time + s.pollMinutes * 60000, vars: m };
            this.state.queue.push(queued); this.recordQuietEvent(queued, s);
          }
        }
        await this.saveState();
      });
    } catch (error) {
      await this.exclusive(async () => {
        const st = this.status(id); st.error = /^查询|^请配置|^和平精英|^星巴克|^权益|^未查询/.test(error.message) ? error.message : '查询未成功，请检查凭据及网络';
        this.log(id, 'query-failed', st.error);
        // A failed sample must never permit a queued stale price to be sent.
        if (id !== 'heping-ready') this.state.queue = this.state.queue.filter(e => e.serviceId !== id);
        await this.saveState();
      });
    }
  }
  async collectReady() {
    return this.exclusive(async () => {
      const id = 'heping-ready'; const s = this.config.services[id]; const st = this.status(id); const time = this.now();
      if (!s.enabled || st.error || !st.lastQueryAt || time - st.lastQueryAt > s.pollMinutes * 60000 + 60000) return;
      const keys = new Set(this.state.queue.map(e => e.key));
      for (const phone of st.phones || []) {
        if (!phone.canResubmit || phone.pending || phone.nextAt > time || (s.phoneFilter.length && !s.phoneFilter.includes(phone.phone))) continue;
        const key = `ready:${phone.phone}:${phone.nextAt}`;
        if (keys.has(key) || this.state.deliveries[`done:${key}`]) continue;
        if (this.state.queue.length >= 1000) break;
        const queued = { key, serviceId: id, createdAt: time, vars: { title: `${phone.phone} 可提交`, phone: phone.phone, submitTime: chinaTime(phone.nextAt), content: `${phone.phone} ${chinaTime(phone.nextAt)}` } };
        this.state.queue.push(queued); this.recordQuietEvent(queued, s);
      }
      // Superseded/withdrawn eligibility must not send from an old queued snapshot.
      this.state.queue = this.state.queue.filter(e => e.serviceId !== id || (st.phones || []).some(p => p.canResubmit && !p.pending && e.key === `ready:${p.phone}:${p.nextAt}`));
      await this.saveState();
    });
  }
  async deliver(event, serviceOverride = null) {
    const service = serviceOverride || this.config.services[event.serviceId];
    const summary = event.serviceId === QUIET_SUMMARY_ID;
    const serviceRecipientIds = event.recipientId ? [event.recipientId] : service.recipientIds;
    let recipients;
    await this.exclusive(() => {
      recipients = this.config.recipients.filter(r => serviceRecipientIds.includes(r.id) && r.enabled && (event.recipientId ? event.recipientId === r.id : !r.subscriptionOnly));
    });
    if (!recipients.length) return;
    let complete = true;
    for (const r of recipients) {
      let payload; let reserved = false; const tokenHash = digest(r.token); const key = `${event.key}:${tokenHash}`;
      await this.exclusive(async () => {
        const s = serviceOverride || this.config.services[event.serviceId]; const now = this.now();
        if (!this.config.recipients.some(current => current.id === r.id && current.enabled && current.token === r.token && serviceRecipientIds.includes(r.id))) return;
        if (this.state.deliveries[key]) return;
        const heldForSummary = !summary && this.state.quietRecords.some(record => record.eventKey === event.key);
        if (!s.enabled || !inWindow(s, now) || (!summary && !immediateNotice(event) && (inQuietHours(this.config.quietHours, now) || heldForSummary)) || !this.state.queue.some(e => e.key === event.key)) { complete = false; return; }
        const throttle = `${event.serviceId}:${tokenHash}`;
        const previous = this.state.deliveries[`last:${throttle}`];
        const minuteKey = `${tokenHash}:${Math.floor(now / 60000)}`;
        const dayKey = `${tokenHash}:${new Date(now + 8 * 3600000).toISOString().slice(0, 10)}`;
        if ((previous !== undefined && now - previous >= 0 && now - previous < s.pushMinutes * 60000 && this.state.deliveries[`batch:${throttle}`] !== event.createdAt) || (this.state.daily[dayKey] || 0) >= r.dailyLimit || (this.state.daily[minuteKey] || 0) >= 5) { complete = false; return; }
        const vars = { ...event.vars, service: s.name, time: chinaTime(now) };
        const content = renderTemplate(s.contentTemplate, vars, s.template);
        if (s.template === 'json') { try { JSON.parse(content); } catch { this.log(event.serviceId, 'rejected', 'JSON 消息模板渲染后无效', r.id); this.state.deliveries[key] = now; await this.saveState(); return; } }
        payload = { token: r.token, channel: r.channel, title: renderTemplate(s.titleTemplate, vars).slice(0, 100), content, template: s.template,
          timestamp: now + s.messageTtlMinutes * 60000 };
        for (const field of ['topic', 'to', 'webhook']) if (r[field]) payload[field] = r[field];
        if (event.serviceId !== 'tariff-change' && !(summary && event.fullContent === true) && Buffer.byteLength(content) > 20000) { this.log(event.serviceId, 'rejected', '渲染后的消息超过 20KB，请缩短模板', r.id); this.state.deliveries[key] = now; await this.saveState(); return; }
        // Reserve before sending. Ambiguous network results are never immediately retried.
        this.state.deliveries[key] = now; this.state.deliveries[`last:${throttle}`] = now; this.state.deliveries[`batch:${throttle}`] = event.createdAt;
        this.state.daily[dayKey] = (this.state.daily[dayKey] || 0) + 1; this.state.daily[minuteKey] = (this.state.daily[minuteKey] || 0) + 1;
        this.status(event.serviceId).lastPushAttemptAt = now;
        await this.saveState(); reserved = true;
      });
      if (!reserved) continue;
      let outcome = 'unknown'; let message = '发送超时或响应异常，结果不确定，本条不自动重试';
      try {
        const res = await this.request('https://www.pushplus.plus/send', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), redirect: 'error', signal: AbortSignal.timeout(15000) });
        const body = await res.json();
        if (res.ok && Number(body.code) === 200) { outcome = 'accepted'; message = 'PushPlus 已受理'; }
        else { outcome = 'rejected'; message = `PushPlus 未受理（HTTP ${res.status}，业务码 ${Number(body.code) || '未知'}）`; }
      } catch { /* Do not log upstream content or credentials. */ }
      await this.exclusive(async () => {
        if (outcome === 'accepted') this.status(event.serviceId).lastPushAt = this.now();
        this.log(event.serviceId, outcome, message, r.id); await this.saveState();
      });
    }
    if (complete) await this.exclusive(async () => {
      this.state.deliveries[`done:${event.key}`] = this.now();
      this.state.queue = this.state.queue.filter(e => e.key !== event.key); await this.saveState();
    });
  }
  async tick() {
    if (this.running) return; this.running = true;
    try {
      await this.drainInbox();
      const now = this.now();
      await Promise.allSettled(Object.values(this.config.services).filter(s => s.enabled && s.kind === 'poll' && (!this.status(s.id).lastQueryAttemptAt || now < this.status(s.id).lastQueryAttemptAt || now - this.status(s.id).lastQueryAttemptAt >= s.pollMinutes * 60000 || (s.id === 'heping-ready' && !this.status(s.id).error && now - this.status(s.id).lastQueryAttemptAt >= 60000 && (this.status(s.id).phones || []).some(p => !p.canResubmit && !p.pending && p.nextAt > this.status(s.id).lastQueryAt && p.nextAt <= now && !this.state.deliveries[`done:ready:${p.phone}:${p.nextAt}`])))).map(s => this.query(s.id)));
      await this.collectReady();
      await this.prepareQuietSummary(this.now());
      await this.exclusive(async () => {
        this.state.queue = this.state.queue.filter(e => (!e.expiresAt || e.expiresAt > this.now()) && this.now() - e.createdAt < 7 * 86400000);
        this.state.quietRecords = this.state.quietRecords.filter(record => this.now() - record.createdAt < 7 * 86400000);
        for (const [key, time] of Object.entries(this.state.deliveries)) {
          if (!key.startsWith('done:ready:') && !key.startsWith('last:') && !key.startsWith('batch:') && this.now() - time > 7 * 86400000) delete this.state.deliveries[key];
        }
        const today = new Date(this.now() + 8 * 3600000).toISOString().slice(0, 10);
        for (const key of Object.keys(this.state.daily)) if (!key.endsWith(today) && !key.endsWith(`:${Math.floor(this.now() / 60000)}`)) delete this.state.daily[key];
        await this.saveState();
      });
      for (const event of [...this.state.queue]) await this.deliver(event, event.serviceId === QUIET_SUMMARY_ID ? QUIET_SUMMARY_SERVICE : null);
    } finally { this.running = false; }
  }
  async drainInbox() {
    const inbox = path.join(this.dir, 'inbox');
    let names; try { names = await readdir(inbox); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
    for (const name of names.filter(n => /^[a-f0-9-]+\.json$/.test(n)).slice(0, 100)) {
      const file = path.join(inbox, name);
      try {
        const record = await readJson(file, null);
        if (record && Number.isFinite(record.queuedAt) && this.now() - record.queuedAt < 7 * 86400000) await this.enqueue(record.serviceId, record.event);
        await unlink(file);
      } catch (e) {
        if (e.statusCode === 503) break;
        await this.exclusive(async () => { this.log('cookie-events', 'rejected', '待处理通知格式异常，已隔离'); await this.saveState(); });
        // Retain the rejected source for local diagnosis, outside the incoming queue.
        const { rename } = await import('node:fs/promises'); await rename(file, `${file}.rejected`);
      }
    }
  }
  start() {
    const run = () => this.tick().catch(() => console.error('[notifications] 推送调度失败，请检查运行状态'));
    this.timer = setInterval(run, 15000); this.timer.unref(); void run();
  }
  stop() { clearInterval(this.timer); }
}
