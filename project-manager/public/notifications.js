'use strict';
const root = document.querySelector('#push-app');
const message = document.querySelector('#push-message');
const fromHome = new URLSearchParams(location.search).get('from') === 'home';
const returnPath = fromHome ? '/home' : '/v2';
let config, status, tab = 'services', selected = 'rights-price', dirty = false, busy = false, loadError = '', messageTimer;
const esc = v => String(v ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#039;');
const date = t => t ? new Date(t).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '尚未执行';
function notify(text) { message.textContent = text; clearTimeout(messageTimer); messageTimer = setTimeout(() => { message.textContent = ''; }, 7000); }
async function api(method = 'GET', body) {
  const response = await fetch('/api/v2/notifications', { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  if (response.status === 401) { location.assign('/login?next=' + encodeURIComponent(location.pathname + location.search)); throw new Error('登录已过期'); }
  const data = await response.json();
  if (!response.ok) throw new Error(response.status === 403 ? '仅系统所有者可管理消息推送配置。' : data.error || '请求未成功');
  return data;
}
async function load() {
  busy = true; loadError = ''; render();
  try { const data = await api(); config = data.config; status = data.status; dirty = false; }
  catch (e) { loadError = e.message; }
  finally { busy = false; render(); }
}
const check = checked => checked ? ' checked' : '';
const options = (values, current) => values.map(([v,l]) => `<option value="${esc(v)}"${String(v) === String(current) ? ' selected' : ''}>${esc(l)}</option>`).join('');
function input(label, field, value, type = 'number', extra = '') {
  return `<label class="field"><span>${esc(label)}</span><input data-field="${field}" type="${type}" value="${esc(value)}" ${extra}></label>`;
}
function schedule(s) {
  if (s.id === 'heping-ready') return `每 ${s.pollMinutes} 分钟查询 · 到期提醒一次`;
  return `${s.threshold !== undefined ? `价格 > ${s.threshold} 元 · ` : ''}${s.kind === 'poll' ? `查询 ${s.pollMinutes} 分钟 · ` : ''}${s.pushMinutes ? `推送间隔 ${s.pushMinutes} 分钟` : '事件触发'}`;
}
function quietSettings() {
  const q = config.quietHours || { enabled: true, startHour: 22, endHour: 7 };
  const hours = Array.from({ length: 24 }, (_, i) => [i, `${String(i).padStart(2, '0')}:00`]);
  const endHours = [...hours, [24, '24:00']];
  return `<section class="editor quiet-settings"><div class="editor-title"><div><h2>免打扰设置</h2><p class="muted">北京时间 ${q.enabled ? `${String(q.startHour).padStart(2, '0')}:00 至 ${String(q.endHour % 24).padStart(2, '0')}:00 暂停自动推送，次日 07:30 汇总。手动推送、灵犀口令预热和正式执行结果仍即时发送。` : '当前关闭免打扰。'}</p></div><label class="check"><input type="checkbox" data-quiet-field="enabled"${check(q.enabled)}>启用免打扰</label></div><div class="fields quiet-fields"><label class="field"><span>开始时间</span><select data-quiet-field="startHour">${options(hours, q.startHour)}</select></label><label class="field"><span>结束时间（次日）</span><select data-quiet-field="endHour">${options(endHours, q.endHour)}</select></label><p class="muted quiet-note">免打扰期间仅保留通知摘要和运行记录，单条消息不会发送。</p></div></section>`;
}
function serviceEditor(s) {
  const st = status.services[s.id] || {};
  const threshold = s.threshold !== undefined;
  const filters = s.id === 'rights-price' ? `${input('商品 ID（逗号分隔，留空为全部）','productIds',s.productIds.join(','),'text')}${input('分类 ID（逗号分隔，留空为全部）','categoryIds',s.categoryIds.join(','),'text')}` : '';
  return `<form id="service-form" class="editor"><div class="editor-title"><h2>${esc(s.name)}</h2><label class="check"><input type="checkbox" data-field="enabled"${check(s.enabled)}>启用服务</label></div>
    <div class="status-strip"><span>最近查询：${date(st.lastQueryAt)}</span><span>最近受理：${date(st.lastPushAt)}</span>${st.price !== undefined ? `<span>当前价格：¥${esc(st.price)}</span>` : ''}${st.productCount ? `<span>商品：${st.productCount} 项</span>` : ''}</div>
    ${st.error ? `<p class="notice error">${esc(st.error)}</p>` : ''}
    <div class="fields">${s.pollMinutes > 0 ? input(s.kind === 'poll' ? '查询间隔（分钟）' : '上游查询间隔（分钟）','pollMinutes',s.pollMinutes,'number','min="1" max="10080" required') : ''}
      ${s.id !== 'heping-ready' ? input('最短推送间隔（分钟，0 为每次事件）','pushMinutes',s.pushMinutes,'number',`min="${threshold ? 1 : 0}" max="10080" required`) : ''}
      ${threshold ? input('仅价格大于此金额时推送（元）','threshold',s.threshold,'number','min="0" max="100000" step="0.01" required') : ''}
      ${s.id === 'heping-price' ? `<label class="field"><span>用于阈值判断的价格</span><select data-field="priceField">${options([['submit_reward','黑色提交奖励'],['special_submit_reward_blue','蓝色提交奖励']],s.priceField)}</select></label>` : ''}
      ${s.id === 'heping-ready' ? input('号码筛选（逗号分隔，留空为全部号码）','phoneFilter',s.phoneFilter.join(','),'text') : ''}</div>
    <section class="section"><h3>接收人</h3><div class="choices">${config.recipients.map(r => `<label><input type="checkbox" data-recipient="${esc(r.id)}"${check(s.recipientIds.includes(r.id))}>${esc(r.name)}${r.enabled ? '' : '（已停用）'}</label>`).join('') || '<span class="muted">尚无接收人，请先在“接收人”中添加。</span>'}</div>${s.id === 'cookie-events' ? '<p class="muted">账号专属订阅只接收所属账号的通知，可在“接收人”中修改或停用。</p>' : ''}</section>
    <section class="section"><h3>消息格式</h3><div class="fields"><label class="field"><span>消息格式</span><select data-field="template">${options([['markdown','Markdown'],['txt','纯文本'],['html','HTML'],['json','JSON']],s.template)}</select></label>${input('标题模板','titleTemplate',s.titleTemplate,'text','maxlength="200" required')}
      <label class="field full"><span>正文模板</span><textarea data-field="contentTemplate" rows="5" maxlength="10000" required>${esc(s.contentTemplate)}</textarea><small class="vars">可用变量：{title} {content} {service} {time}${threshold ? ' {price}' : ''}${s.id === 'heping-ready' ? ' {phone} {submitTime}' : ''}</small></label>
      <div class="field full"><span>格式预览 · 示例数据</span><div class="preview"><div class="preview-title" id="preview-title"></div><div id="preview-content"></div></div></div></div></section>
    <section class="section"><h3>生效时段 · 北京时间</h3><div class="fields"><label class="field"><span>开始时间</span><select data-field="startHour">${options(Array.from({length:24},(_,i) => [i,`${String(i).padStart(2,'0')}:00`]),s.startHour)}</select></label><label class="field"><span>结束时间（不含）</span><select data-field="endHour">${options(Array.from({length:24},(_,i) => [i+1,`${String(i+1).padStart(2,'0')}:00`]),s.endHour)}</select></label><div class="field full"><span>生效星期</span><div class="choices">${['一','二','三','四','五','六','日'].map((d,i) => `<label><input type="checkbox" data-weekday="${i+1}"${check(s.weekdays.includes(i+1))}>周${d}</label>`).join('')}</div></div></div></section>
    <details class="section"><summary>高级选项</summary><div class="fields">${input('消息有效期（分钟）','messageTtlMinutes',s.messageTtlMinutes,'number','min="1" max="10080" required')}${s.kind === 'poll' ? `${input('请求超时（秒）','timeoutSeconds',s.timeoutSeconds,'number','min="3" max="60" required')}${input('查询最多尝试次数','queryAttempts',s.queryAttempts,'number','min="1" max="3" required')}${filters}` : ''}</div></details>
    ${s.id === 'heping-ready' ? phoneTable(st.phones || []) : ''}
    <div class="footer"><small>${dirty ? '有未保存的更改' : `配置版本 ${config.revision}`}</small><button type="submit" class="primary"${busy ? ' disabled' : ''}>${busy ? '正在保存…' : '保存全部配置'}</button></div></form>`;
}
function phoneTable(phones) {
  return `<section class="section"><h3>号码下次可提交时间</h3><div class="phone-table"><table><thead><tr><th>号码</th><th>可提交时间</th><th>状态</th></tr></thead><tbody>${phones.map(p => `<tr><td>${esc(p.phone)}</td><td>${date(p.nextAt)}</td><td>${p.canResubmit ? '可提交' : '等待上游确认'}</td></tr>`).join('')}</tbody></table>${phones.length ? '' : '<p class="empty">查询后显示号码与下次可提交时间。</p>'}</div></section>`;
}
function recipientsEditor() {
  return `<section class="editor"><div class="editor-title"><h2>接收人 <span class="muted count">${config.recipients.length}</span></h2><button type="button" data-action="add-recipient">新增接收人</button></div><div class="recipients">${config.recipients.map(r => `<div class="recipient" data-person="${esc(r.id)}"><label class="field"><span>名称</span><input data-person-field="name" value="${esc(r.name)}" maxlength="60" required></label><label class="field"><span>PushPlus Token</span><input data-person-field="token" type="password" autocomplete="new-password" value="${esc(r.token || '')}" placeholder="${r.tokenConfigured ? '已设置，留空保留' : '请输入接收人的 Token'}" maxlength="256"></label><label class="field"><span>通道</span><select data-person-field="channel">${options([['wechat','微信'],['mail','邮件'],['cp','企业微信'],['webhook','Webhook'],['sms','短信']],r.channel)}</select></label><label class="field"><span>每日发送上限</span><input data-person-field="dailyLimit" type="number" min="0" max="2000" value="${r.dailyLimit}"></label><div class="recipient-tools"><label class="check"><input data-person-field="enabled" type="checkbox"${check(r.enabled)}>启用</label><button type="button" class="danger" data-remove-person="${esc(r.id)}">删除</button></div><details class="recipient-extra"><summary>投递目标（选填）</summary><div class="fields">${[['topic','群组编码'],['to','好友令牌 / 企业微信用户 ID'],['webhook','Webhook 编码']].map(([field,label])=>`<label class="field"><span>${label}</span><input data-person-field="${field}" value="${esc(r[field] || '')}" maxlength="256"></label>`).join('')}</div></details></div>`).join('') || '<p class="empty">添加接收人后，在服务配置中选择其订阅的通知。</p>'}</div><div class="footer"><button data-action="save" class="primary"${busy ? ' disabled' : ''}>保存全部配置</button></div></section>`;
}
function sourcesEditor() {
  return `<section class="editor query-sources"><h2>查询凭据</h2><p class="muted">凭据仅用于查询；留空保留已保存的值。</p>${[['hepingToken','和平精英查询 Token'],['rightsToken','权益回收平台 Token']].map(([key,label]) => `<label class="field"><span>${label} <small class="token-status">${config.sources[`${key}Configured`] ? '已配置' : '未配置'}</small></span><input type="password" data-source="${key}" value="${esc(config.sources[key] || '')}" autocomplete="new-password" placeholder="${config.sources[key] === null ? '保存后将清除' : '填写新 Token 以替换'}" maxlength="4096"></label><button type="button" class="danger" data-clear-source="${key}">清除${key === 'hepingToken' ? '和平精英' : '权益平台'}凭据</button>`).join('')}<div class="footer"><button data-action="save" class="primary"${busy ? ' disabled' : ''}>保存全部配置</button></div></section>`;
}
const outcomes = { accepted:'已受理',rejected:'未受理',unknown:'结果不确定','query-failed':'查询失败','quiet-held':'免打扰暂缓','summary-created':'已生成摘要' };
function logsEditor() {
  return `<section class="editor"><div class="editor-title"><h2>运行记录</h2><span class="muted">待处理 ${status.pending} 条 · 免打扰摘要 ${status.quietPending || 0} 条 · 北京时间</span></div><div class="log-wrap"><table><thead><tr><th>时间</th><th>服务</th><th>接收人</th><th>状态</th><th>结果</th></tr></thead><tbody>${status.logs.map(l => `<tr><td>${date(l.time)}</td><td>${esc(config.services[l.serviceId]?.name || (l.serviceId === 'quiet-summary' ? '夜间推送摘要' : l.serviceId))}</td><td>${esc(config.recipients.find(r => r.id === l.recipientId)?.name || (l.recipientId === 'subscription' ? '账号专属订阅' : '—'))}</td><td>${esc(outcomes[l.outcome] || l.outcome)}</td><td>${esc(l.message)}</td></tr>`).join('')}</tbody></table>${status.logs.length ? '' : '<p class="empty">尚无运行记录。</p>'}</div></section>`;
}
function preview() {
  if (!config || tab !== 'services') return;
  const s = config.services[selected];
  const vars = {title:`${s.name} · 示例`,service:s.name,content:'示例商品：¥27.00\n查询时间：2026/11/18 18:00:00',price:'27.00',phone:'13800000000',submitTime:'2026/11/18 18:00:00',time:'2026/11/18 18:00:00'};
  const render = t => t.replace(/\{(\w+)\}/g,(_,k) => vars[k] ?? `{${k}}`);
  document.querySelector('#preview-title').textContent = render(s.titleTemplate);
  document.querySelector('#preview-content').textContent = render(s.contentTemplate);
}
function render() {
  root.innerHTML = `<div class="workspace"><header class="header"><div class="header-copy"><a href="${returnPath}" data-back>← 返回${fromHome ? '项目管理' : '工作台'}</a><h1>消息推送配置</h1><p class="muted">${config ? `${Object.values(config.services).filter(s => s.enabled).length} 项服务已启用 · ${config.recipients.filter(r => r.enabled).length} 位接收人` : 'PushPlus 通知服务'}</p></div><div class="actions"><span id="save-state" class="muted">${dirty ? '有未保存的更改' : '北京时间'}</span><button data-action="refresh"${busy ? ' disabled' : ''}>${busy ? '正在读取…' : '刷新状态'}</button></div></header>
    ${loadError ? `<div class="notice error" role="alert">${esc(loadError)}</div>` : ''}
    ${config ? `<div class="tabs" role="tablist" aria-label="推送配置分类">${[['services','服务配置'],['recipients','接收人'],['sources','查询凭据'],['logs','运行记录']].map(([id,label]) => `<button role="tab" aria-selected="${tab === id}" data-tab="${id}">${label}</button>`).join('')}</div>${tab === 'services' ? `${quietSettings()}<div class="layout"><nav class="service-list" aria-label="通知服务">${Object.values(config.services).map(s => `<button data-service="${s.id}" aria-current="${s.id === selected}"><span>${esc(s.name)}</span><span class="dot ${s.enabled ? 'on' : ''}" aria-label="${s.enabled ? '已启用' : '已停用'}"></span><small>${esc(schedule(s))}</small></button>`).join('')}</nav>${serviceEditor(config.services[selected])}</div>` : tab === 'recipients' ? recipientsEditor() : tab === 'sources' ? sourcesEditor() : logsEditor()}` : !loadError ? '<p class="initial">正在读取推送配置…</p>' : ''}</div>`;
  root.setAttribute('aria-busy', String(busy));
  if (busy) root.querySelectorAll('button,input,textarea,select').forEach(el => { el.disabled = true; });
  preview();
}
function edited() { dirty = true; const node = document.querySelector('#save-state'); if (node) node.textContent = '有未保存的更改'; }
root.addEventListener('input',e => {
  const el = e.target;
  if (el.dataset.field) {
    const field = el.dataset.field; let value;
    if (el.type === 'checkbox') value = el.checked;
    else if (['productIds','categoryIds','phoneFilter'].includes(field)) value = el.value.split(/[,，\s]+/).filter(Boolean).map(v => field === 'phoneFilter' ? v : Number(v));
    else if (el.type === 'number' || ['startHour','endHour'].includes(field)) value = el.value === '' ? null : Number(el.value);
    else value = el.value;
    config.services[selected][field] = value; edited(); preview();
  }
  if (el.dataset.recipient) { const s = config.services[selected]; s.recipientIds = el.checked ? [...new Set([...s.recipientIds,el.dataset.recipient])] : s.recipientIds.filter(id => id !== el.dataset.recipient); edited(); }
  if (el.dataset.weekday) { const s = config.services[selected]; const d = Number(el.dataset.weekday); s.weekdays = el.checked ? [...s.weekdays,d] : s.weekdays.filter(v => v !== d); edited(); }
  if (el.dataset.personField) { const p = config.recipients.find(r => r.id === el.closest('[data-person]').dataset.person); p[el.dataset.personField] = el.type === 'checkbox' ? el.checked : el.type === 'number' ? Number(el.value) : el.value; edited(); }
  if (el.dataset.source) { config.sources[el.dataset.source] = el.value; edited(); }
  if (el.dataset.quietField) { const field = el.dataset.quietField; config.quietHours[field] = el.type === 'checkbox' ? el.checked : Number(el.value); edited(); }
});
async function save() {
  if (busy) return;
  const form = document.querySelector('#service-form'); if (form && !form.reportValidity()) return;
  busy = true; render();
  try { const data = await api('PUT',config); config = data.config; status = data.status; dirty = false; loadError = ''; notify('配置已保存，后续查询和通知将使用新配置。'); }
  catch (e) { loadError = e.message; notify(e.message); }
  finally { busy = false; render(); }
}
root.addEventListener('submit',e => { if (e.target.id === 'service-form') { e.preventDefault(); void save(); } });
root.addEventListener('click',e => {
  const el = e.target.closest('button,[data-back]'); if (!el || busy) return;
  if (el.dataset.tab) { tab = el.dataset.tab; render(); }
  if (el.dataset.service) { selected = el.dataset.service; render(); }
  if (el.dataset.action === 'add-recipient') { config.recipients.push({id:crypto.randomUUID(),name:'',token:'',enabled:true,channel:'wechat',dailyLimit:200}); edited(); render(); root.querySelector('.recipient:last-child input').focus(); }
  if (el.dataset.removePerson && confirm('删除此接收人并取消其全部服务订阅？保存后生效。')) { const id = el.dataset.removePerson; config.recipients = config.recipients.filter(r => r.id !== id); Object.values(config.services).forEach(s => { s.recipientIds = s.recipientIds.filter(v => v !== id); }); edited(); render(); }
  if (el.dataset.clearSource && confirm('确认清除该查询凭据？保存后相关查询可能暂停。')) { config.sources[el.dataset.clearSource] = null; edited(); render(); }
  if (el.dataset.action === 'save') void save();
  if (el.dataset.action === 'refresh' && (!dirty || confirm('刷新将丢弃未保存的更改，是否继续？'))) void load();
  if (el.hasAttribute('data-back') && dirty && !confirm('尚有未保存的更改，确认返回？')) e.preventDefault();
});
window.addEventListener('beforeunload',e => { if (dirty) { e.preventDefault(); e.returnValue = ''; } });
void load();
