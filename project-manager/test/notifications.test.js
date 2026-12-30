import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { NotificationHub } from '../notifications/hub.mjs';
import { publicConfig, validateConfig, inWindow, inQuietHours, quietWindowKey, quietSummaryDue, renderTemplate } from '../notifications/store.mjs';
import { latestPhones, parseChinaDate, queryHepingPhones, rightsMessages, parseProducts } from '../notifications/sources.mjs';

async function harness(t, ids = ['heping-price']) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cmcc-notifications-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let time = Date.parse('2026-11-18T10:00:00Z'); let price = 19; let starPrice = 27; let failToken = ''; let queryFail = false; let rows = [];
  const sent = []; const requests = [];
  const request = async (url, options) => {
    requests.push(url);
    if (url.includes('pushplus')) {
      const payload = JSON.parse(options.body); sent.push(payload);
      if (payload.token === failToken) throw new Error('ambiguous network result with secret');
      return new Response(JSON.stringify({ code: 200 }));
    }
    if (queryFail) throw new Error('raw secret MUST NOT be logged');
    let data = { submit_reward: price, special_submit_reward_blue: 20 };
    if (url.includes('my-history')) data = { list: rows, total: rows.length };
    if (url.includes('getProductList')) data = [{ id:473,productCateId:1,productCateName:'券',productName:'星巴克30元代金券',recoveryPrice:starPrice,status:0,isDeleted:0 }];
    return new Response(JSON.stringify({ code:0, data }));
  };
  const hub = await new NotificationHub({ root, runtimeDir:path.join(root,'runtime'), now:()=>time, request }).init();
  for (const s of Object.values(hub.config.services)) { s.enabled = ids.includes(s.id); s.recipientIds = ['r1','r2']; }
  hub.config.recipients = ['r1','r2'].map(id=>({ id,name:id,token:`test-token-${id}`,enabled:true,channel:'wechat',dailyLimit:200 }));
  hub.config.sources.hepingToken = 'test-only-query-token';
  return { hub, sent, requests, setPrice:p=>{price=p;}, setStar:p=>{starPrice=p;}, advance:ms=>{time+=ms;}, fail:t=>{failToken=t;}, queryFail:v=>{queryFail=v;}, rows:r=>{rows=r;}, root };
}

test('和平精英：严格大于18才发，每小时查询和推送，跨重启去重',async t=>{
  const h=await harness(t); h.setPrice(18); await h.hub.tick(); assert.equal(h.sent.length,0);
  h.advance(30*60000);h.setPrice(18.01);await h.hub.tick();assert.equal(h.sent.length,0);
  h.advance(30*60000);await h.hub.tick();assert.equal(h.sent.length,2);
  h.advance(60*60000);await h.hub.tick();assert.equal(h.sent.length,4);
  const state=JSON.parse(await readFile(path.join(h.root,'runtime/notifications/state.json')));
  h.hub.state=state;await h.hub.tick();assert.equal(h.sent.length,4);
  h.advance(60*60000);h.setPrice(18);await h.hub.tick();assert.equal(h.sent.length,4);
  assert.equal(h.requests.filter(u=>u.includes('my-points')).length,4);
});
test('星巴克：26.5不发，26.51开始发送，降价不补发旧报价',async t=>{
  const h=await harness(t,['starbucks-price']);h.setStar(26.5);await h.hub.tick();assert.equal(h.sent.length,0);
  h.advance(30*60000);h.setStar(26.51);await h.hub.tick();assert.equal(h.sent.length,2);
  h.advance(30*60000);await h.hub.tick();assert.equal(h.sent.length,2);
  h.advance(30*60000);h.setStar(25);await h.hub.tick();assert.equal(h.sent.length,2);assert.equal(h.hub.state.queue.length,0);
});
test('各权益两小时一轮，不局限星巴克',async t=>{
  const h=await harness(t,['rights-price']);await h.hub.tick();assert.equal(h.sent.length,2);
  h.advance(119*60000);await h.hub.tick();assert.equal(h.sent.length,2);
  h.advance(60000);await h.hub.tick();assert.equal(h.sent.length,4);
  const products=parseProducts([{id:1,productName:'权益甲',productCateName:'类目',productCateId:1,recoveryPrice:10,status:0,isDeleted:0},{id:2,productName:'权益乙',recoveryPrice:20,status:0,isDeleted:0}]);
  const messages=rightsMessages(products,h.hub.config.services['rights-price'],Date.now());assert.match(messages[0].content,/权益甲/);assert.match(messages[0].content,/权益乙/);
});
test('一个接收人发送异常不影响其他人；失败记录无敏感原文，不立即重试',async t=>{
  const h=await harness(t);h.fail('test-token-r1');await h.hub.tick();assert.equal(h.sent.length,2);
  assert.equal(h.hub.state.logs.some(l=>l.outcome==='accepted'),true);assert.equal(h.hub.state.logs.some(l=>l.outcome==='unknown'),true);
  await h.hub.tick();assert.equal(h.sent.length,2);assert.equal(JSON.stringify(h.hub.view()).includes('secret'),false);
});
test('查询失败不发送缓存报价，保存脱敏错误',async t=>{
  const h=await harness(t);await h.hub.tick();h.advance(60*60000);h.queryFail(true);await h.hub.tick();assert.equal(h.sent.length,2);assert.ok(h.hub.status('heping-price').error);assert.equal(JSON.stringify(h.hub.view()).includes('MUST NOT'),false);
});
test('到期核实后提醒一次，重新提交产生新周期才再次通知',async t=>{
  const h=await harness(t,['heping-ready']);const time='2026-11-18 18:00:00';
  h.rows([{id:2,mobile:'13800000000',submitted_at:'2026-11-10 00:00:00',next_submit_at:time,can_resubmit:1,status:'claimed',token_full:'never-persist-this-token'}]);
  await h.hub.tick();assert.equal(h.sent.length,2);assert.equal(h.sent[0].content,'13800000000 2026/11/18 18:00:00');
  h.advance(30*60000);await h.hub.tick();assert.equal(h.sent.length,2);
  assert.equal(JSON.stringify(h.hub.state).includes('never-persist'),false);
  h.rows([{id:3,mobile:'13800000000',submitted_at:'2026-11-18 18:01:00',next_submit_at:'2026-11-18 19:00:00',can_resubmit:0,status:'claimed'}]);
  h.advance(30*60000);await h.hub.tick();assert.equal(h.sent.length,2);
  h.rows([{id:3,mobile:'13800000000',submitted_at:'2026-11-18 18:01:00',next_submit_at:'2026-11-18 19:00:00',can_resubmit:1,status:'claimed'}]);
  h.advance(60000);await h.hub.tick(); // periodic refresh is still 30min, no unverified eligibility inference.
  h.advance(29*60000);await h.hub.tick();assert.equal(h.sent.length,4);
});
test('手机号取最新提交记录，避免旧周期发出错误提醒',()=>{
  const result=latestPhones([{id:1,mobile:'13800000000',submitted_at:'2026-11-01 10:00:00',next_submit_at:'2026-11-08 10:00:00',can_resubmit:1},{id:2,mobile:'13800000000',submitted_at:'2026-11-18 10:00:00',next_submit_at:'2026-11-25 10:00:00',can_resubmit:0}]);
  assert.equal(result.length,1);assert.equal(result[0].canResubmit,false);assert.equal(result[0].nextAt,Date.parse('2026-11-25T02:00:00Z'));
});
test('历史分页完整获取，不能只处理第一页',async()=>{
  const calls=[];const row=(id)=>({id,mobile:`1380000${String(id).padStart(4,'0')}`,submitted_at:'2026-11-01 00:00:00',next_submit_at:'2026-11-18 00:00:00',can_resubmit:1});
  const request=async url=>{calls.push(url);return new Response(JSON.stringify({code:0,data:{total:3,list:calls.length===1?[row(1),row(2)]:[row(3)]}}));};
  const data=await queryHepingPhones({sources:{hepingToken:'test'}},{queryAttempts:1},request);assert.equal(data.length,3);assert.equal(calls.length,2);
});
test('配置更新保留未重填凭据，校验引用和并发版本，公开响应不返回token',async t=>{
  const h=await harness(t);const input=publicConfig(h.hub.config);input.recipients[0].name='改名';await h.hub.update(input);
  assert.equal(h.hub.config.recipients[0].token,'test-token-r1');assert.equal(h.hub.config.sources.hepingToken,'test-only-query-token');
  assert.equal(JSON.stringify(h.hub.view()).includes('test-token'),false);assert.equal(JSON.stringify(h.hub.view()).includes('test-only-query-token'),false);
  await assert.rejects(h.hub.update(input),/已被更新/);
  const invalid=publicConfig(h.hub.config);invalid.services['heping-price'].recipientIds=['missing'];assert.throws(()=>validateConfig(invalid,h.hub.config),/不存在/);
});
test('暂停、时段、日额度均限制发送；多接收人独立计数',async t=>{
  const h=await harness(t,['qqt-rush']);h.hub.config.recipients[0].dailyLimit=0;
  await h.hub.enqueue('qqt-rush',{id:'one',title:'结果',content:'内容'});await h.hub.tick();assert.equal(h.sent.length,1);
  h.hub.config.recipients[0].dailyLimit=200;await h.hub.tick();assert.equal(h.sent.length,2);
  h.hub.config.services['qqt-rush'].enabled=false;assert.equal((await h.hub.enqueue('qqt-rush',{title:'停用',content:'内容'})).skipped,'disabled');
});
test('事件在最短推送间隔内排队，保留每条变更，事件ID去重',async t=>{
  const h=await harness(t,['tariff-change']);h.hub.config.services['tariff-change'].pushMinutes=60;
  const e={id:'one',title:'新增',content:'一'};await h.hub.enqueue('tariff-change',e);await h.hub.enqueue('tariff-change',e);await h.hub.tick();assert.equal(h.sent.length,2);
  h.advance(60000);await h.hub.enqueue('tariff-change',{id:'two',title:'下架',content:'二'});await h.hub.tick();assert.equal(h.sent.length,2);assert.equal(h.hub.state.queue.length,1);
  h.advance(59*60000);await h.hub.tick();assert.equal(h.sent.length,4);assert.equal(h.hub.state.queue.length,0);
});
test('免打扰时段暂缓自动通知，次日七点半按接收人发送摘要',async t=>{
  const h=await harness(t,['tariff-change']);
  const quiet={enabled:true,startHour:22,endHour:7};
  assert.equal(inQuietHours(quiet,Date.parse('2026-11-18T14:00:00Z')),true);
  assert.equal(quietWindowKey(quiet,Date.parse('2026-11-18T14:00:00Z')),'2026-11-18');
  assert.equal(quietSummaryDue(quiet,Date.parse('2026-11-18T23:30:00Z')),true);
  h.advance(4*60000*60);
  await h.hub.enqueue('tariff-change',{id:'quiet-event',title:'夜间变更',content:'新增内容'});
  await h.hub.tick();
  assert.equal(h.sent.length,0);assert.equal(h.hub.state.quietRecords.length,1);assert.equal(h.hub.state.queue.length,1);
  h.advance(9*60000*60+15*60000);await h.hub.tick();
  assert.equal(h.sent.length,0);assert.equal(h.hub.state.queue.length,1);
  h.advance(15*60000);await h.hub.tick();
  assert.equal(h.sent.length,2);assert.match(h.sent[0].content,/免打扰通知摘要/);assert.match(h.sent[0].content,/夜间变更/);
  assert.equal(h.hub.state.queue.length,0);assert.equal(h.hub.state.quietSummaryDate,'2026-11-19');
  await h.hub.tick();assert.equal(h.sent.length,2);
  assert.equal(h.hub.state.logs.some(l=>l.outcome==='quiet-held'),true);assert.equal(h.hub.state.logs.some(l=>l.outcome==='summary-created'),true);
});
test('夜间手动推送保留来源、专属接收人与去重，自动通知仍进入摘要',async t=>{
  const h=await harness(t,['cookie-events']);h.advance(4*3600000);
  await h.hub.enqueue('cookie-events',{id:'automatic',title:'自动检测',content:'自动结果'});
  const event={id:'manual',title:'手动测试',content:'手动结果',manual:true,token:'subscription-token'};
  await h.hub.enqueue('cookie-events',event);
  const restored=new NotificationHub({root:h.root,runtimeDir:path.join(h.root,'runtime'),now:()=>Date.parse('2026-11-18T14:00:00Z'),request:h.hub.request});
  await restored.init();await restored.tick();
  assert.equal(h.sent.length,1);assert.equal(h.sent[0].token,'subscription-token');
  assert.equal(restored.state.queue.length,1);assert.equal(restored.state.quietRecords.length,1);
  assert.equal(restored.state.quietRecords[0].title,'自动检测');
  assert.equal((await restored.enqueue('cookie-events',event)).duplicate,true);
  await restored.tick();assert.equal(h.sent.length,1);
  await assert.rejects(restored.enqueue('cookie-events',{title:'错误标记',content:'内容',manual:'true'}),/布尔值/);
});
test('仅口令预热和正式结果夜间即时送达，重启保留类型且不重复纳入晨报', async t => {
  const h = await harness(t, ['cookie-events', 'tariff-change']);
  h.advance(4 * 3600000);
  await writeFile(path.join(h.root, 'runtime/notifications/config.json'), JSON.stringify(h.hub.config));
  for (const commandNotice of ['warmup', 'result', 'plan', 'test']) {
    await h.hub.enqueue('cookie-events', { id: commandNotice, title: commandNotice, content: '测试', commandNotice });
  }
  await h.hub.enqueue('tariff-change', { id: 'other', title: 'other', content: '测试', commandNotice: 'result' });
  const restored = await new NotificationHub({ root: h.root, runtimeDir: path.join(h.root, 'runtime'),
    now: () => Date.parse('2026-11-18T15:49:57Z'), request: h.hub.request }).init();
  await restored.tick();
  assert.deepEqual(h.sent.map(s => s.title), ['warmup', 'warmup', 'result', 'result']);
  assert.deepEqual(restored.state.quietRecords.map(r => r.title), ['plan', 'test', 'other']);
  await restored.tick();
  assert.equal(h.sent.length, 4);
});

test('夜间手动推送仍遵守停用、接收人和日额度限制',async t=>{
  const h=await harness(t,['cookie-events']);h.advance(4*3600000);
  h.hub.config.recipients[0].dailyLimit=0;h.hub.config.recipients[1].enabled=false;
  await h.hub.enqueue('cookie-events',{id:'manual-limited',title:'手动',content:'内容',manual:true});
  await h.hub.tick();assert.equal(h.sent.length,0);assert.equal(h.hub.state.quietRecords.length,0);
  h.hub.config.recipients[0].dailyLimit=200;
  await h.hub.tick();assert.equal(h.sent.length,1);
  h.hub.config.services['cookie-events'].enabled=false;
  assert.equal((await h.hub.enqueue('cookie-events',{title:'手动停用',content:'内容',manual:true})).skipped,'disabled');
});
test('专属订阅不广播给其他接收人，改token及删除后旧凭据映射受控',async t=>{
  const h=await harness(t,['cookie-events']);const event={title:'登录',content:'账号信息',token:'subscription-token',id:'one'};
  await h.hub.enqueue('cookie-events',event);await h.hub.tick();assert.equal(h.sent.length,1);assert.equal(h.sent[0].token,'subscription-token');
  let input=publicConfig(h.hub.config);input.recipients.find(r=>r.subscription).token='replacement-token';await h.hub.update(input);
  await h.hub.enqueue('cookie-events',{...event,id:'two'});await h.hub.tick();assert.equal(h.sent.at(-1).token,'replacement-token');
  input=publicConfig(h.hub.config);const id=input.recipients.find(r=>r.subscription).id;input.recipients=input.recipients.filter(r=>r.id!==id);for(const s of Object.values(input.services))s.recipientIds=s.recipientIds.filter(r=>r!==id);await h.hub.update(input);
  assert.equal((await h.hub.enqueue('cookie-events',{...event,id:'three'})).skipped,'recipient-deleted');
});
test('北京时间跨夜时段和模板编码',()=>{
  const s={weekdays:[3],startHour:22,endHour:6};assert.equal(inWindow(s,Date.parse('2026-11-18T15:00:00Z')),true);assert.equal(inWindow(s,Date.parse('2026-11-18T05:00:00Z')),false);
  assert.equal(parseChinaDate('2026-11-18 18:00:00'),Date.parse('2026-11-18T10:00:00Z'));
  assert.equal(renderTemplate('{content}',{content:'<script>\n152****4812'},'html'),'&lt;script&gt;<br>152****4812');
  assert.deepEqual(JSON.parse(renderTemplate('{"text":"{content}"}',{content:'a\n"b"'},'json')),{text:'a\n"b"'});
});
test('本机待发队列持久化，恢复后只发送一次，内部接口拒绝外部或错误凭据',async t=>{
  const h=await harness(t,['qqt-rush']);await h.hub.update(publicConfig(h.hub.config));
  const previous=process.env.NOTIFICATION_HUB_DIR;process.env.NOTIFICATION_HUB_DIR=h.hub.dir;
  t.after(()=>{if(previous===undefined)delete process.env.NOTIFICATION_HUB_DIR;else process.env.NOTIFICATION_HUB_DIR=previous;});
  const bridge=createRequire(import.meta.url)('../notification-bridge.cjs');
  await bridge.sendEvent('qqt-rush',{id:'persisted-id',title:'任务完成',content:'结果'});
  const inbox=path.join(h.hub.dir,'inbox');const [file]=await readdir(inbox);const full=path.join(inbox,file);
  const record=await readFile(full,'utf8');assert.equal((await stat(full)).mode & 0o777,0o600);
  await h.hub.tick();assert.equal(h.sent.length,2);assert.equal((await readdir(inbox)).length,0);
  assert.ok(h.sent[0].timestamp > 1e12,'PushPlus 有效期必须使用毫秒时间戳');
  await writeFile(full,record);await h.hub.tick();assert.equal(h.sent.length,2);
  const req=(ip,secret)=>({socket:{remoteAddress:ip},headers:{'x-notification-secret':secret}});
  assert.equal(h.hub.authenticated(req('127.0.0.1',h.hub.secret.secret)),true);
  assert.equal(h.hub.authenticated(req('198.51.100.1',h.hub.secret.secret)),false);
  assert.equal(h.hub.authenticated(req('127.0.0.1','bad')),false);
});
test('更改阈值立即丢弃旧待发价格，下轮重新查询',async t=>{
  const h=await harness(t);h.hub.config.services['heping-price'].startHour=20;await h.hub.tick();assert.equal(h.sent.length,0);assert.ok(h.hub.state.queue.length);
  const input=publicConfig(h.hub.config);input.services['heping-price'].threshold=100;input.services['heping-price'].startHour=0;
  await h.hub.update(input);assert.equal(h.hub.state.queue.length,0);await h.hub.tick();assert.equal(h.sent.length,0);
});

test('资费通知超过旧正文上限仍按原文完整交付，其他服务维持原校验', async t => {
  const h = await harness(t, ['tariff-change', 'cookie-events']);
  const content = '完整资费正文\n' + '长文本内容'.repeat(6000) + '\n全文末尾';
  await assert.rejects(h.hub.enqueue('cookie-events', { title: '其他服务', content }), /过长/);
  await h.hub.enqueue('tariff-change', { id: 'full-tariff', title: '资费变更', content });
  await h.hub.tick();
  assert.equal(h.sent.length, 2);
  assert.equal(h.hub.state.queue.length, 0);
  for (const sent of h.sent) assert.equal(sent.content, content);
});

test('夜间摘要完整保留资费全文和第九十条之后的资费通知', async t => {
  const h = await harness(t, ['tariff-change']);
  h.advance(4 * 3600000);
  for (let index = 0; index < 91; index++) {
    await h.hub.enqueue('tariff-change', { id: 'night-' + index, title: '夜间资费' + index, content: '完整变更-' + index });
  }
  const content = '全文开头\n' + '资费正文'.repeat(8000) + '\n全文末尾';
  await h.hub.enqueue('tariff-change', { id: 'night-full', title: '长通知', content });
  assert.equal(h.hub.state.quietRecords.at(-1).content, content);
  await h.hub.tick();
  assert.equal(h.sent.length, 0);
  h.advance(9.5 * 3600000);
  await h.hub.tick();
  assert.equal(h.sent.length, 2);
  for (const sent of h.sent) {
    assert.ok(sent.content.includes(content));
    for (let index = 0; index < 91; index++) assert.ok(sent.content.includes('完整变更-' + index));
    assert.doesNotMatch(sent.content, /其余.*保留在运行记录|…/);
  }
});
