import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { NotificationHub } from '../notifications/hub.mjs';
import { atomicJson, publicConfig } from '../notifications/store.mjs';
import { hepingLoginFromHar, queryTokenFromHar } from '../notifications/import-har.mjs';

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};
const price = { submit_reward: 19, special_submit_reward_blue: 20 };
const credentials = { username: 'test-login-account', password: 'test-login-password' };

async function harness(t, request) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cmcc-heping-auth-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let time = Date.parse('2026-11-26T04:00:00Z');
  const hub = await new NotificationHub({ root, runtimeDir: path.join(root, 'runtime'), request, now: () => time }).init();
  hub.config.sources = { hepingToken: 'expired-query-token', hepingLogin: { ...credentials }, rightsToken: 'unrelated-rights-token' };
  await atomicJson(path.join(hub.dir, 'config.json'), hub.config);
  return { hub, advance: ms => { time += ms; } };
}

test('401 后按 HAR 协议登录并保存 Token，重启使用新凭据，公开接口和状态不泄密', async t => {
  const calls = [];
  const request = async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith('/api/auth/login')) {
      assert.equal(options.method, 'POST');
      assert.deepEqual(JSON.parse(options.body), credentials);
      assert.equal(options.headers.origin, 'https://0530.pro');
      assert.equal(options.headers['x-yidong-session-mode'], 'browser');
      assert.equal(options.redirect, 'error');
      return json({ code: 0, token: 'refreshed-query-token' });
    }
    return options.headers.authorization === 'Bearer expired-query-token' ? json({ message: 'expired' }, 401) : json({ code: 0, data: price });
  };
  const { hub } = await harness(t, request);
  const revision = hub.config.revision;
  await hub.query('heping-price');
  assert.deepEqual(calls.map(call => new URL(call.url).pathname), ['/api/submitter/my-points', '/api/auth/login', '/api/submitter/my-points']);
  assert.equal(hub.status('heping-price').price, 19);
  assert.equal(hub.status('heping-price').error, null);
  assert.equal(hub.config.revision, revision + 1);
  const file = path.join(hub.dir, 'config.json');
  assert.equal(JSON.parse(await readFile(file)).sources.hepingToken, 'refreshed-query-token');
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal(hub.view().config.sources.hepingLoginConfigured, true);
  for (const secret of [...Object.values(credentials), 'refreshed-query-token']) {
    assert.equal(JSON.stringify(hub.view()).includes(secret), false);
    assert.equal(JSON.stringify(hub.state).includes(secret), false);
  }
  const restored = await new NotificationHub({ root: hub.root, runtimeDir: path.dirname(hub.dir), request }).init();
  await restored.query('heping-price');
  assert.equal(restored.status('heping-price').price, 19);
  assert.equal(calls.filter(call => call.url.endsWith('/api/auth/login')).length, 1);
});

test('价格和历史并发 401 共用一次登录', async t => {
  const loginGate = deferred();
  let loginCalls = 0; let expiredQueries = 0;
  const { hub } = await harness(t, async (url, options) => {
    if (url.endsWith('/api/auth/login')) {
      loginCalls++; await loginGate.promise;
      return json({ code: 0, token: 'shared-query-token' });
    }
    if (options.headers.authorization === 'Bearer expired-query-token') {
      if (++expiredQueries === 2) loginGate.resolve();
      return json({}, 401);
    }
    return json({ code: 0, data: url.includes('my-history') ? { list: [], total: 0 } : price });
  });
  await Promise.all([hub.query('heping-price'), hub.query('heping-ready')]);
  assert.equal(loginCalls, 1);
  assert.equal(hub.status('heping-price').price, 19);
  assert.deepEqual(hub.status('heping-ready').phones, []);
  assert.equal(hub.status('heping-ready').error, null);
});

test('另一查询迟到的旧 Token 401 复用已保存的新 Token', async t => {
  const late = deferred(); let loginCalls = 0;
  const { hub } = await harness(t, async (url, options) => {
    if (url.endsWith('/api/auth/login')) { loginCalls++; return json({ code: 0, token: 'shared-query-token' }); }
    if (options.headers.authorization === 'Bearer expired-query-token') {
      if (url.includes('my-history')) await late.promise;
      return json({}, 401);
    }
    late.resolve();
    return json({ code: 0, data: url.includes('my-history') ? { list: [], total: 0 } : price });
  });
  await Promise.all([hub.query('heping-price'), hub.query('heping-ready')]);
  assert.equal(loginCalls, 1);
  assert.equal(hub.status('heping-ready').error, null);
});

test('登录失败有冷却时间，不清除旧 Token，不记录上游敏感原文', async t => {
  let loginCalls = 0;
  const { hub, advance } = await harness(t, async url => {
    if (url.endsWith('/api/auth/login')) { loginCalls++; return json({ message: credentials.password }, 403); }
    return json({}, 401);
  });
  await Promise.all([hub.query('heping-price'), hub.query('heping-ready')]);
  await hub.query('heping-price');
  assert.equal(loginCalls, 1);
  assert.match(hub.status('heping-price').error, /自动登录未成功/);
  assert.equal(hub.config.sources.hepingToken, 'expired-query-token');
  assert.equal(JSON.stringify(hub.view()).includes(credentials.password), false);
  advance(60000); await hub.query('heping-price');
  assert.equal(loginCalls, 2);
});

test('非 401 错误沿用查询重试，不触发登录', async t => {
  let queryCalls = 0;
  const { hub } = await harness(t, async url => {
    assert.equal(url.includes('/api/auth/login'), false);
    queryCalls++; return json({}, 500);
  });
  await hub.query('heping-price');
  assert.equal(queryCalls, 2);
  assert.match(hub.status('heping-price').error, /HTTP 500/);
});

test('重登后的查询仍为 401 时结束，不循环登录或发送旧报价', async t => {
  let loginCalls = 0; let queryCalls = 0;
  const { hub } = await harness(t, async url => {
    if (url.endsWith('/api/auth/login')) { loginCalls++; return json({ code: 0, token: 'still-invalid-token' }); }
    queryCalls++; return json({}, 401);
  });
  hub.state.queue.push({ key: 'old-price', serviceId: 'heping-price' });
  await hub.query('heping-price');
  assert.equal(loginCalls, 1); assert.equal(queryCalls, 2);
  assert.match(hub.status('heping-price').error, /401/);
  assert.deepEqual(hub.state.queue, []);
});

test('缺少 Token 时可直接登录，缺少登录凭据时明确提示导入', async t => {
  let loginCalls = 0;
  const { hub } = await harness(t, async url => {
    if (url.endsWith('/api/auth/login')) { loginCalls++; return json({ code: 0, token: 'first-query-token' }); }
    return json({ code: 0, data: price });
  });
  hub.config.sources.hepingToken = '';
  await hub.query('heping-price');
  assert.equal(loginCalls, 1); assert.equal(hub.status('heping-price').price, 19);
  delete hub.config.sources.hepingLogin; hub.config.sources.hepingToken = '';
  await hub.query('heping-price');
  assert.equal(loginCalls, 1); assert.match(hub.status('heping-price').error, /导入和平精英登录 HAR/);
});

test('登录期间修改其他设置会保留，新 Token 不覆盖用户刚更新的凭据', async t => {
  for (const replaceToken of [false, true]) {
    const started = deferred(); const finish = deferred();
    const { hub } = await harness(t, async (url, options) => {
      if (url.endsWith('/api/auth/login')) { started.resolve(); await finish.promise; return json({ code: 0, token: 'automatic-query-token' }); }
      return options.headers.authorization === 'Bearer expired-query-token' ? json({}, 401) : json({ code: 0, data: price });
    });
    const query = hub.query('heping-price'); await started.promise;
    const input = publicConfig(hub.config); input.services['heping-price'].threshold = 25;
    if (replaceToken) input.sources.hepingToken = 'manual-query-token';
    await hub.update(input); finish.resolve(); await query;
    assert.equal(hub.config.services['heping-price'].threshold, 25);
    assert.equal(hub.config.sources.hepingToken, replaceToken ? 'manual-query-token' : 'automatic-query-token');
    assert.deepEqual(hub.config.sources.hepingLogin, credentials);
    assert.equal(hub.config.sources.rightsToken, 'unrelated-rights-token');
    assert.equal(hub.state.queue.length, 0);
  }
});

test('历史分页中途失效后从第一页重新获取完整结果', async t => {
  const pages = []; const phones = ['13800000001', '13800000002'];
  const { hub } = await harness(t, async (url, options) => {
    if (url.endsWith('/api/auth/login')) return json({ code: 0, token: 'history-query-token' });
    const page = Number(new URL(url).searchParams.get('page')); pages.push(page);
    if (page === 2 && options.headers.authorization === 'Bearer expired-query-token') return json({ code: 401 });
    return json({ code: 0, data: { total: 2, list: [{ id: page, mobile: phones[page - 1], submitted_at: '2026-11-01 00:00:00', next_submit_at: '2026-11-26 12:00:00', can_resubmit: 1 }] } });
  });
  await hub.query('heping-ready');
  assert.deepEqual(pages, [1, 2, 1, 2]);
  assert.deepEqual(hub.status('heping-ready').phones.map(phone => phone.phone), phones);
});

test('登录响应缺少有效 Token 时保留原凭据', async t => {
  const { hub } = await harness(t, async url => url.endsWith('/api/auth/login') ? json({ code: 0, token: 'bad\ntoken' }) : json({}, 401));
  await hub.query('heping-price');
  assert.equal(hub.config.sources.hepingToken, 'expired-query-token');
  assert.match(hub.status('heping-price').error, /自动登录未成功/);
});

test('HAR 只提取固定站点的登录字段和查询凭据，密码空格原样保留', () => {
  const entry = { request: { method: 'POST', url: 'https://0530.pro/api/auth/login', postData: { text: JSON.stringify({ ...credentials, password: ' password ', ignored: 'untrusted text' }) } }, response: { status: 200 } };
  const har = { log: { entries: [entry] } };
  assert.deepEqual(hepingLoginFromHar(har), { username: credentials.username, password: ' password ' });
  assert.throws(() => hepingLoginFromHar({ log: { entries: [{ ...entry, request: { ...entry.request, url: 'https://other.example/api/auth/login' } }] } }), /未找到/);
  entry.request = { method: 'GET', url: 'https://0530.pro/api/submitter/my-points', headers: [{ name: 'Authorization', value: 'Bearer har-query-token' }] };
  assert.equal(queryTokenFromHar(har, '/api/submitter/my-points', 'authorization', 'https://0530.pro'), 'har-query-token');
});
