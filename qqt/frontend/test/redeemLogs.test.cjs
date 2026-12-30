const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { runInNewContext } = require('node:vm');
const ts = require('typescript');
const { ref, isRef } = require('vue');

const key = 'qqt-redeem-logs';
const source = readFileSync(join(__dirname, '../src/composables/useRedeemLogs.ts'), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
});

function fixture() {
  const data = new Map();
  const alerts = [];
  const warnings = [];
  const localStorage = {
    getItem: name => data.get(name) ?? null,
    setItem: (name, value) => data.set(name, value),
  };
  const modules = {
    vue: { ref },
    dayjs: () => ({ format: pattern => {
      assert.equal(pattern, 'YYYY-MM-DD HH:mm:ss');
      return '2026-01-01 00:00:00';
    } }),
    'ant-design-vue': { message: { success: text => alerts.push(text) } },
  };
  const exports = {};
  runInNewContext(outputText, {
    exports, localStorage, require: name => modules[name],
    console: { warn: (...args) => warnings.push(args) },
  });
  return { create: exports.useRedeemLogs, data, localStorage, alerts, warnings };
}

test('每个页面各自持有日志，显式恢复时读取共享历史，追加后才裁剪至最新 100 条', () => {
  const { create, data, alerts } = fixture();
  data.set(key, JSON.stringify(Array.from({ length: 101 }, (_, id) => ({ id }))));
  const first = create();
  const second = create();
  assert.ok(isRef(first.redeemLogs));
  assert.equal(first.redeemLogs.value.length, 0);
  first.restoreLogs();
  assert.equal(first.redeemLogs.value.length, 101);
  first.appendRedeemLog({ id: 102, phone: '' }, undefined, false, '样例');
  const records = JSON.parse(data.get(key));
  assert.equal(records.length, 100);
  assert.deepEqual(records[0], {
    id: 102, phone: '账号 102', productName: '', success: false, msg: '样例', time: '2026-01-01 00:00:00',
  });
  assert.equal(records[99].id, 98);
  assert.equal(second.redeemLogs.value.length, 0);
  second.restoreLogs();
  second.appendRedeemLog({ id: 7, phone: '示例号码' }, { qyName: '示例权益' }, true, '完成');
  assert.equal(second.redeemLogs.value[0].productName, '示例权益');
  assert.equal(second.redeemLogs.value[0].phone, '示例号码');
  first.clearLogs();
  assert.equal(data.get(key), '[]');
  assert.equal(first.redeemLogs.value.length, 0);
  assert.equal(second.redeemLogs.value.length, 100);
  assert.deepEqual(alerts, ['已清空领取日志']);
});

test('缺失和非数组不覆盖历史，读取失败只告警，写入失败向上传递且不提示清空成功', () => {
  const { create, localStorage, data, warnings, alerts } = fixture();
  const logs = create();
  logs.redeemLogs.value = [{ id: 1 }];
  for (const raw of [null, '{}', 'invalid']) {
    data.set(key, raw);
    logs.restoreLogs();
    assert.equal(logs.redeemLogs.value[0].id, 1);
  }
  const problem = new Error('存储不可用');
  localStorage.getItem = localStorage.setItem = () => { throw problem; };
  logs.restoreLogs();
  assert.equal(warnings.length, 2);
  assert.deepEqual(warnings[1], ['[logs] restore error', problem]);
  assert.throws(() => logs.appendRedeemLog({ id: 2 }, undefined, true, ''), problem);
  assert.equal(logs.redeemLogs.value[0].id, 2);
  assert.throws(logs.clearLogs, problem);
  assert.equal(logs.redeemLogs.value.length, 0);
  assert.deepEqual(alerts, []);
});
