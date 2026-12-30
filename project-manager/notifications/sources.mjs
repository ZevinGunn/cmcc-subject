import { chinaTime } from './store.mjs';

async function jsonEnvelope(url, options = {}, settings = {}, request = fetch) {
  const attempts = settings.queryAttempts || 1;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await request(url, { ...options, redirect: 'error', signal: AbortSignal.timeout((settings.timeoutSeconds || 15) * 1000) });
      if (!res.ok) throw Object.assign(new Error(`查询接口 HTTP ${res.status}`), { upstreamStatus: res.status });
      const raw = await res.text();
      if (Buffer.byteLength(raw) > 5 * 1024 * 1024) throw new Error('查询响应过大');
      const data = JSON.parse(raw);
      if (Number(data.code) !== 0) throw Object.assign(new Error('查询凭据已失效或接口业务状态异常'), { upstreamStatus: Number(data.code) === 401 ? 401 : undefined });
      return data;
    } catch (e) {
      if (e.upstreamStatus === 401 || i + 1 === attempts) {
        throw Object.assign(new Error(/^查询/.test(e.message) ? e.message : '查询连接失败或响应格式异常'), { upstreamStatus: e.upstreamStatus });
      }
    }
  }
}
export async function jsonRequest(url, options = {}, settings = {}, request = fetch) {
  return (await jsonEnvelope(url, options, settings, request)).data;
}
export async function loginHeping(credentials, settings, request) {
  try {
    const response = await jsonEnvelope('https://0530.pro/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://0530.pro', referer: 'https://0530.pro/', 'x-yidong-session-mode': 'browser' },
      body: JSON.stringify({ username: credentials.username, password: credentials.password }),
    }, { ...settings, queryAttempts: 1 }, request);
    if (typeof response.token !== 'string' || !response.token || response.token.length > 4096 || /\s/.test(response.token)) throw new Error('invalid login token');
    return response.token;
  } catch (error) {
    const status = error.upstreamStatus ? `（HTTP/业务码 ${error.upstreamStatus}）` : '';
    throw new Error(`和平精英自动登录未成功${status}，请检查登录凭据或上游服务`);
  }
}
export function parseProducts(data) {
  if (!Array.isArray(data)) throw new Error('权益商品列表结构异常');
  const products = data.filter(p => Number(p.status) === 0 && Number(p.isDeleted) === 0 && typeof p.productName === 'string' && p.recoveryPrice !== null && Number.isFinite(Number(p.recoveryPrice)) && Number(p.recoveryPrice) > 0);
  if (!products.length) throw new Error('未查询到有效权益价格');
  return products.map(p => ({ id: Number(p.id), categoryId: Number(p.productCateId), category: String(p.productCateName || '其他'), name: p.productName, price: Number(p.recoveryPrice) }));
}
export async function queryRights(config, settings, request) {
  const headers = { 'content-type': 'application/json', ...(config.sources.rightsToken ? { token: config.sources.rightsToken } : {}) };
  return parseProducts(await jsonRequest('http://meitianwx.kaquan88.cn/ticket/product/getProductList', { method: 'POST', headers, body: '{"productName":""}' }, settings, request));
}
export function rightsMessages(products, settings, time) {
  const selected = products.filter(p => (!settings.productIds.length || settings.productIds.includes(p.id)) && (!settings.categoryIds.length || settings.categoryIds.includes(p.categoryId)));
  if (!selected.length) return [];
  const groups = new Map();
  for (const p of selected) { if (!groups.has(p.category)) groups.set(p.category, []); groups.get(p.category).push(p); }
  const sections = [...groups].map(([category, items]) => `【${category}】\n${items.map(p => `${p.name}：¥${p.price.toFixed(2)}`).join('\n')}`);
  // Every selected product is retained, with bounded messages for PushPlus.
  const chunks = []; let current = '';
  for (const section of sections) {
    for (const line of section.split('\n')) {
      if (Buffer.byteLength(current + '\n' + line) > 6500 && current) { chunks.push(current); current = ''; }
      current += (current ? '\n' : '') + line;
    }
    current += '\n';
  }
  if (current) chunks.push(current.trimEnd());
  return chunks.map((content, index) => ({ title: `各权益回收价格${chunks.length > 1 ? `（${index + 1}/${chunks.length}）` : ''}`, content: `${content}\n\n查询时间：${chinaTime(time)}`, key: `rights:${time}:${index}` }));
}
export async function queryHepingPrice(config, settings, request) {
  if (!config.sources.hepingToken) throw new Error('请配置和平精英查询 Token');
  const data = await jsonRequest('https://0530.pro/api/submitter/my-points', { headers: { authorization: `Bearer ${config.sources.hepingToken}` } }, settings, request);
  const field = settings.priceField || 'submit_reward';
  const raw = data?.[field];
  if (raw === null || raw === '' || typeof raw === 'boolean' || !Number.isFinite(Number(raw)) || Number(raw) < 0) throw new Error('和平精英提交价格字段异常');
  return { price: Number(raw), black: data.submit_reward, blue: data.special_submit_reward_blue };
}
export function parseChinaDate(value) {
  if (typeof value !== 'string' || !value.trim()) return NaN;
  const text = value.trim().replace(' ', 'T');
  return Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(text) ? text : `${text}+08:00`);
}
export function latestPhones(rows) {
  const latest = new Map();
  for (const r of rows) {
    if (!/^1\d{10}$/.test(String(r.mobile))) continue;
    const previous = latest.get(r.mobile);
    if (previous && (parseChinaDate(previous.submitted_at) > parseChinaDate(r.submitted_at) || (previous.submitted_at === r.submitted_at && Number(previous.id) >= Number(r.id)))) continue;
    // No submitted Token, account name or unrelated personal data is persisted.
    latest.set(r.mobile, { id: Number(r.id), phone: r.mobile, submitted_at: r.submitted_at,
      nextAt: parseChinaDate(r.next_submit_at), canResubmit: r.can_resubmit === true || r.can_resubmit === 1,
      pending: r.status === 'pending' || r.status === 'processing',
    });
  }
  return [...latest.values()].filter(r => Number.isFinite(r.nextAt));
}
export async function queryHepingPhones(config, settings, request) {
  if (!config.sources.hepingToken) throw new Error('请配置和平精英查询 Token');
  const rows = []; let total = Infinity;
  for (let page = 1; rows.length < total && page <= 100; page++) {
    const data = await jsonRequest(`https://0530.pro/api/submitter/my-history-mixed?page=${page}&limit=100`, { headers: { authorization: `Bearer ${config.sources.hepingToken}` } }, settings, request);
    if (!Array.isArray(data?.list) || !Number.isInteger(Number(data.total)) || Number(data.total) < 0) throw new Error('和平精英提交历史结构异常');
    total = Number(data.total);
    if (!data.list.length && rows.length < total) throw new Error('和平精英提交历史分页不完整');
    rows.push(...data.list);
  }
  if (rows.length < total) throw new Error('和平精英历史超过查询上限，未使用不完整结果');
  return latestPhones(rows);
}
