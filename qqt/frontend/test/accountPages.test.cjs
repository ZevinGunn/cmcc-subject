const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { parse, compileScript } = require('vue/compiler-sfc');
const vue = require('vue');
const dayjs = require('dayjs');

// 编译真实页面的 setup。只允许本地 TS 模块和明确的替身，不挂载网络客户端。
const scripts = new Map();
function compile(file) {
  if (!scripts.has(file)) {
    const raw = readFileSync(join(__dirname, '../src', file), 'utf8');
    const source = file.endsWith('.vue')
      ? compileScript(parse(raw, { filename: file }).descriptor, { id: 'fixture' }).content : raw;
    scripts.set(file, new vm.Script(ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    }).outputText, { filename: file }));
  }
  return scripts.get(file);
}

const flush = () => new Promise(resolve => setImmediate(resolve));
const ok = (data = {}) => ({ data: { status: 1, data } });
const failure = () => { throw Error('synthetic failure'); };

function load(t, name, day = 2, legacyDocument) {
  const mounted = [], clipboard = [];
  const calls = [], alerts = [], dialogs = [], delays = [], data = new Map();
  const responses = { fetchUserProfile: () => ok(), fetchProducts: () => ok({ prodList: [] }) };
  const api = { PRODUCT_PHASE_LIST: [], PRODUCT_PHASE_LABEL: {} };
  for (const key of ['fetchUserProfile', 'fetchProducts', 'fetchFamilyMembers', 'redeemProduct',
    'redeemStarDayProduct', 'sendSmsCode', 'smsLogin', 'applyManualToken']) {
    api[key] = async (...args) => {
      calls.push({ key, args });
      return (responses[key] ?? failure)(...args);
    };
  }
  const message = new Proxy({}, { get: (_, method) => text => alerts.push([method, text]) });
  const modules = {
    vue: { ...vue, onMounted(fn) { mounted.push(fn); }, onUnmounted() {} },
    'vue-router': { useRoute: () => ({ query: {} }) },
    'ant-design-vue': { message, Modal: { confirm: dialog => dialogs.push(dialog) } },
    dayjs: () => dayjs(new Date(2026, 0, day)),
    '@/services/auth': api,
    '@/components/accountControls': {},
  };
  const localStorage = { getItem: key => data.get(key), setItem: (key, value) => data.set(key, value),
    removeItem: key => data.delete(key) };
  const context = vm.createContext({
    console: { log() {}, warn() {}, error() {} }, localStorage,
    setTimeout(resolve, ms) { delays.push(ms); resolve(); },
    navigator: { clipboard: { writeText: value => clipboard.push(value) } },
    document: legacyDocument,
    window: { isSecureContext: !legacyDocument, setInterval: () => 1 }, clearInterval() {},
  });
  function loadModule(key) {
    if (Object.hasOwn(modules, key)) return modules[key];
    assert.match(key, /^@\/(composables|utils|views)\/[\w-]+(?:\.vue)?$/);
    const file = key.slice(2) + (key.endsWith('.vue') ? '' : '.ts');
    const exports = modules[key] = {};
    const isolated = vm.createContext({ ...context, exports, require: loadModule });
    compile(file).runInContext(isolated);
    return exports;
  }
  const scope = vue.effectScope();
  t.after(() => scope.stop());
  const page = scope.run(() => loadModule('@/views/' + name + '.vue').default.setup({}, { expose() {} }));
  const row = page.accounts.value[0];
  const history = () => calls.map(r => r.key);
  async function prepare() {
    row.cookies = [{ access_token: 'fixture' }];
    await flush();
    page.products.value = [{ id: 7, qyName: '示例商品' }];
    await flush();
    row.selectedProductId = 7;
    calls.length = 0;
  }
  return { mounted, clipboard, page, row, responses, data, calls, alerts, dialogs, delays, history, prepare };
}

for (const name of ['Home', 'DesktopView', 'Token']) {
  test(name + ' 不满足条件和取消时零提交，确认后保留各页商品映射', async t => {
    const { page, row, dialogs, calls, responses, prepare, history } = load(t, name);
    await page.handleRedeem(row);
    await page.handleBulkRedeem();
    assert.deepEqual(history(), []);
    assert.equal(dialogs.length, 0);
    await prepare();
    const single = page.handleRedeem(row);
    dialogs.shift().onCancel();
    await single;
    const batch = page.handleBulkRedeem();
    dialogs.shift().onCancel();
    await batch;
    assert.deepEqual(history(), []);
    assert.equal(page.redeemLogs.value.length, 0);
    responses.redeemProduct = () => ok();
    const confirmed = page.handleRedeem(row);
    dialogs.shift().onOk();
    await confirmed;
    assert.deepEqual(history(), ['redeemProduct']);
    assert.equal(calls[0].args[0].productId, name === 'Home' ? 7 : 3442);
    assert.equal(page.redeemLogs.value.length, 1);
    assert.equal(row.redeeming, false);
  });

  test(name + ' 网络异常含既有重试提示，只记一次失败且恢复状态', async t => {
    const { page, row, prepare, history, delays, dialogs } = load(t, name);
    await prepare();
    const pending = page.handleBulkRedeem();
    dialogs.shift().onOk();
    await pending;
    assert.deepEqual(history(), Array(3).fill('redeemProduct'));
    assert.equal(row.redeeming, false);
    assert.equal(page.redeemLogs.value.length, 1);
    assert.equal(page.redeemLogs.value[0].success, false);
    assert.equal(delays.length, 2);
  });

  test(name + ' 既有限流上限不变，一次汇总只入一条日志', async t => {
    const { page, row, prepare, responses, history, delays, dialogs } = load(t, name);
    await prepare();
    responses.redeemProduct = () => ({ data: { status: -40 } });
    const pending = page.handleRedeem(row);
    dialogs.shift().onOk();
    await pending;
    assert.deepEqual(history(), Array(3).fill('redeemProduct'));
    assert.equal(delays.length, 2);
    assert.ok(delays.every(ms => ms >= 320 && ms < 840));
    assert.equal(page.redeemLogs.value.length, 1);
    assert.equal(row.redeeming, false);
  });

  test(name + ' 输入校验、错误处理和资料监听调用次数不变', async t => {
    const { page, row, responses, history, data } = load(t, name);
    await page.handleSendSms(row);
    await page.handleLogin(row);
    assert.deepEqual(history(), []);
    row.phone = '13900000000';
    await page.handleSendSms(row);
    assert.equal(row.smsSent, false);
    assert.equal(row.sending, false);
    assert.equal(row.countdown.seconds, 0);
    responses.sendSmsCode = () => ok();
    await page.handleSendSms(row);
    assert.equal(row.countdown.seconds, 60);
    row.code = '000000';
    responses.smsLogin = () => ({ data: { status: 1, cookies: [{ access_token: 'fixture' }] } });
    await page.handleLogin(row);
    await flush();
    assert.deepEqual(history(), ['sendSmsCode', 'sendSmsCode', 'smsLogin', ...Array(3).fill('fetchUserProfile')]);
    assert.equal(row.countdown.seconds, 0);
    assert.equal(row.loggingIn, false);
    const saved = JSON.parse(data.get('qqt-login-accounts'))[0];
    assert.equal(saved.locked, name !== 'Home');
    assert.equal('loungeCookies' in saved, name === 'Home');
    assert.equal('code' in saved, false);
  });
}

for (const name of ['Home', 'DesktopView', 'Token']) {
  test(name + ' 家庭圈缓存、空列表与请求失败分开处理', async t => {
    const { page, row, responses, history, prepare } = load(t, name);
    await prepare();
    row.selectedFamilyId = 'old';
    responses.fetchFamilyMembers = () => ok({ familyList: [{ familyMemNum: 'new' }] });
    await page.refreshFamilyMembers(row);
    await page.refreshFamilyMembers(row);
    assert.equal(row.selectedFamilyId, null);
    assert.deepEqual(history(), ['fetchFamilyMembers']);
    responses.fetchFamilyMembers = failure;
    await page.refreshFamilyMembers(row, { force: true });
    assert.equal(row.familyMembers.length, 0);
    assert.equal(row.familyLoading, false);
    assert.deepEqual(history(), ['fetchFamilyMembers', 'fetchFamilyMembers']);
  });

  test(name + ' 常规业务拒绝只提交一次，取消移除不改变账号', async t => {
    const { page, row, calls, responses, history, dialogs, prepare } = load(t, name);
    await prepare();
    page.confirmRemoveAccount(row);
    assert.equal(dialogs.shift().title, '确认移除账号');
    assert.equal(page.accounts.value[0], row);
    responses.redeemProduct = () => ({ data: { status: 0, msg: '业务拒绝' } });
    const request = page.handleRedeem(row);
    dialogs.shift().onOk();
    await request;
    assert.deepEqual(history(), ['redeemProduct']);
    assert.equal(page.redeemLogs.value[0].msg, '业务拒绝');
    calls.length = 0;
    page.confirmRemoveAccount(row);
    dialogs.shift().onOk();
    await flush();
    assert.equal(page.accounts.value.length, 0);
    assert.deepEqual(history(), []);
  });
}

for (const name of ['Home', 'DesktopView']) {
  test(name + ' 星动日和常规分支互斥，失败后解除忙碌状态', async t => {
    const { page, row, history, prepare, responses } = load(t, name, 26);
    await prepare();
    await page.handleRedeem(row);
    assert.deepEqual(history(), []);
    responses.redeemStarDayProduct = () => ({ data: { status: 0, msg: '业务拒绝' } });
    await page.handleStarDayRedeem(row);
    assert.deepEqual(history(), ['redeemStarDayProduct']);
    assert.equal(page.redeemLogs.value.length, 1);
    assert.equal(page.redeemLogs.value[0].success, false);
    assert.equal(row.starDayRedeeming, false);
  });
}

for (const name of ['Home', 'DesktopView', 'Token']) {
  test(name + ' 页面保留不同的家庭圈控件输入和提示，切换登录方式后清理状态', async t => {
    const { page, row, alerts, history } = load(t, name);
    const desktop = name === 'DesktopView';
    await page.handleTransferToggle(row, desktop ? true : { target: { checked: true } });
    assert.equal(row.transferEnabled, false);
    assert.deepEqual(alerts.at(-1), ['warning', desktop ? '暂未获取到家庭圈成员' : '暂未获取到家庭圈成员，已恢复个人领取']);
    await page.handleManualToken(row);
    assert.deepEqual(alerts.at(-1), ['info', desktop ? '请先切换到TOKEN登录模式' : '请先切换到令牌登录模式']);
    row.code = 'sample';
    page.setAuthMode(row, 'manual');
    assert.equal(row.code, '');
    assert.equal(row.showLogin, false);
    page.setAuthMode(row, 'sms');
    assert.equal(row.showLogin, true);
    assert.deepEqual(history(), []);
  });
}

for (const name of ['Home', 'DesktopView']) {
  test(name + ' 星动日批量走原页面收尾流程，按原次数与时间重试', async t => {
    const { page, row, history, prepare, delays, data } = load(t, name, 26);
    await prepare();
    page.settingsMenuOpen.value = true;
    page.starDayProductId.value = '555';
    await page.handleFloatingBulkRedeem();
    await flush();
    assert.deepEqual(history(), Array(3).fill('redeemStarDayProduct'));
    assert.equal(data.get('qqt-star-day-product-id'), '555');
    assert.equal(page.redeemLogs.value.length, 1);
    assert.equal(row.starDayRedeeming, false);
    assert.equal(page.bulkStarDayRedeeming.value, false);
    assert.equal(page.settingsMenuOpen.value, name === 'DesktopView');
    assert.equal(delays.length, 2);
    assert.ok(delays.every(ms => ms >= 320 && ms < 840));
  });
}

for (const name of ['Home', 'DesktopView', 'Token']) {
  test(name + ' 分类切换保留处理器和监听器调用，分组命中与失败不混淆', async t => {
    const { page, row, history, responses, calls, alerts } = load(t, name);
    responses.fetchProducts = () => ok({ prodList: [{ id: 9 }, { id: 3442 }] });
    row.selectedProductId = 17;
    await page.handlePhaseChange('3');
    await flush();
    assert.deepEqual(history(), ['fetchProducts', 'fetchProducts']);
    assert.ok(calls.every(call => call.args[0] === '3'));
    assert.equal(row.selectedProductId, 3442);
    page.handleProductChange(row, 9);
    await page.loadProductsByPhase('3');
    await page.handlePhaseChange('3');
    assert.equal(history().length, 2);
    assert.equal(row.selectedProductId, 9);
    responses.fetchProducts = failure;
    await page.loadProductsByPhase('4');
    assert.equal(page.loadingProducts.value, false);
    assert.equal(page.products.value.length, 0);
    assert.equal(alerts.at(-1)[0], 'error');
    assert.equal(history().length, 3);
  });

  test(name + ' 星动日仅桌面版禁止载入与选择常规商品', async t => {
    const { page, row, history } = load(t, name, 26);
    await page.loadProductsByPhase('2');
    page.handleProductChange(row, 9);
    assert.deepEqual(history(), name === 'DesktopView' ? [] : ['fetchProducts']);
    assert.equal(row.selectedProductId, name === 'DesktopView' ? null : 9);
  });
}

for (const name of ['Home', 'DesktopView', 'Token']) {
  test(name + ' 旧缓存恢复、重新排序和清空时只写本页允许字段', async t => {
    const { page, data, history } = load(t, name);
    const key = 'qqt-login-accounts';
    data.set(key, '{');
    page.restoreAccounts();
    assert.equal(page.accounts.value.length, 1);
    data.set(key, JSON.stringify([{ id: 20, locked: true, selectedProductId: 9, code: 'discard',
      showLogin: false, authMode: 'manual', loungeCookies: [{ fixture: 'ok' }] }]));
    page.restoreAccounts();
    const restored = page.accounts.value[0];
    assert.equal(restored.code, '');
    assert.equal(restored.locked, name !== 'Home');
    assert.equal(restored.authMode, 'manual');
    assert.equal(restored.showLogin, false);
    assert.equal(restored.selectedProductId, name === 'Home' ? 9 : 3442);
    page.addAccount(13);
    const saved = JSON.parse(data.get(key));
    assert.deepEqual(saved.map(row => row.id), [21, 20]);
    assert.equal(saved[0].selectedProductId, 13);
    assert.equal(saved[1].loungeCookies?.[0].fixture, name === 'Home' ? 'ok' : undefined);
    assert.ok(!('code' in saved[1]));
    page.clearCache();
    assert.equal(page.accounts.value[0].id, 22);
    assert.equal(data.has(key), false);
    await flush();
    assert.deepEqual(history(), []);
  });
}

test('桌面星动日恢复旧缓存时清除常规选项和转赠目标', t => {
  const { page, data } = load(t, 'DesktopView', 26);
  data.set('qqt-login-accounts', JSON.stringify([{ id: 4, selectedProductId: 9, locked: false,
    transferEnabled: true, selectedFamilyId: 'old' }]));
  page.restoreAccounts();
  const row = page.accounts.value[0];
  assert.equal(row.selectedProductId, null);
  assert.equal(row.transferEnabled, false);
  assert.equal(row.selectedFamilyId, null);
});

for (const name of ['Home', 'DesktopView', 'Token']) {
  for (const outcome of ['select', 'range', 'copy', 'rejected', 'success']) {
    test(name + ' 兼容复制后清理临时节点 · ' + outcome, async t => {
      const nodes = new Set(), calls = [];
      const step = action => {
        calls.push(action);
        if (action === outcome) failure();
      };
      const input = {
        style: {}, setAttribute() {},
        select() { step('select'); },
        setSelectionRange(start, end) { this.range = [start, end]; step('range'); },
      };
      const document = {
        createElement(tag) { input.tag = tag; return input; },
        body: {
          appendChild(node) { nodes.add(node); step('append'); },
          removeChild(node) { nodes.delete(node); step('remove'); },
        },
        execCommand(command) { this.copied = input.value; step(command); return outcome !== 'rejected'; },
      };
      const { page, data, alerts, clipboard, history } = load(t, name, 2, document);
      await page.copyToken({ cookies: [{ access_token: 'fixture' }] });
      assert.equal(input.tag, name === 'Token' ? 'textarea' : 'input');
      assert.equal(nodes.size, 0);
      assert.equal(input.value, '');
      const steps = ['append', 'select', 'range', 'copy'];
      if (steps.includes(outcome)) steps.splice(steps.indexOf(outcome) + 1);
      assert.deepEqual(calls, [...steps, 'remove']);
      if (outcome !== 'select') assert.deepEqual(input.range, [0, 'access_token=fixture'.length]);
      if (steps.includes('copy')) assert.equal(document.copied, 'access_token=fixture');
      assert.equal(alerts.at(-1)[0], outcome === 'success' ? 'success' : 'error');
      assert.equal(data.has('qqt-login-accounts'), outcome === 'success');
      assert.deepEqual(clipboard, []);
      assert.deepEqual(history(), []);
    });
  }

  test(name + ' 初始化恢复时保留资料读取次数，复制只写本机剪贴板替身', async t => {
    const { page, data, mounted, clipboard, history, alerts } = load(t, name);
    data.set('qqt-login-accounts', JSON.stringify([{ id: 12, cookies: [{ access_token: 'fixture' }] }]));
    for (const fn of mounted) await fn();
    await flush();
    const row = page.accounts.value[0];
    assert.deepEqual(history(), ['fetchProducts', ...Array(3).fill('fetchUserProfile')]);
    await page.copyToken(row);
    assert.equal(clipboard.length, 1);
    assert.ok(clipboard[0].includes('fixture'));
    assert.equal(alerts.at(-1)[0], 'success');
    if (name === 'Token') {
      await page.copyAllTokens();
      assert.equal(clipboard[1], 'fixture');
    }
    assert.equal(history().length, 4);
  });
}

test('账号页不得重新定义已迁出的领域处理器', () => {
  const owners = {
    useAccountCards: ['createAccount', 'restoreAccounts', 'persistAccounts', 'confirmRemoveAccount'],
    useAccountLogin: ['handleLogin', 'handleManualToken', 'handleSendSms', 'refreshFamilyMembers'],
    useProductCatalog: ['loadProductsByPhase', 'handlePhaseChange', 'handleProductChange'],
    useRedemption: ['handleRedeem', 'handleBulkRedeem', 'redeemWithRetry'],
    useStarDay: ['handleStarDayRedeem', 'handleBulkStarDayRedeem'],
    useTokenCopy: ['copyToken', 'legacyCopy'],
  };
  const owner = new Map(Object.entries(owners).flatMap(([file, names]) => names.map(name => [name, file])));
  for (const name of ['Home', 'DesktopView', 'Token']) {
    const source = readFileSync(join(__dirname, '../src/views', name + '.vue'), 'utf8');
    const setup = parse(source).descriptor.scriptSetup.content;
    const ast = ts.createSourceFile(name + '.ts', setup, ts.ScriptTarget.Latest);
    for (const node of ast.statements) {
      const declarations = ts.isVariableStatement(node) ? node.declarationList.declarations : [node];
      for (const declaration of declarations) {
        if (!ts.isIdentifier(declaration.name ?? declaration)) continue;
        const key = declaration.name.text;
        assert.ok(!owner.has(key), name + ' 应复用 ' + owner.get(key) + ' 中的 ' + key);
      }
    }
  }
});
