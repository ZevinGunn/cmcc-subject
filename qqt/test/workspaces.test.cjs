const assert = require('node:assert/strict');
const { test } = require('node:test');

for (const name of require('../package.json').workspaces) {
  test(name + ' 的独立安装锁与声明一致', () => {
    const manifest = require('../' + name + '/package.json');
    const locked = require('../' + name + '/package-lock.json').packages[''];
    for (const key of ['dependencies', 'devDependencies']) {
      assert.deepEqual(locked[key], manifest[key]);
    }
  });
}

test('Vue 前端只使用 Vue 版组件库', () => {
  const manifest = require('../frontend/package.json');
  const packages = { ...manifest.dependencies, ...manifest.devDependencies };
  for (const name of ['antd', 'react', 'react-dom']) {
    assert.ok(!(name in packages), name + ' 需要单独的前端技术选型评审');
  }
});

test('领取日志由一个组合函数维护，页面仅持有自己的实例', () => {
  const { readFileSync } = require('node:fs');
  const { join } = require('node:path');
  for (const page of ['Home', 'DesktopView', 'Token']) {
    const source = readFileSync(join(__dirname, '../frontend/src/views', page + '.vue'), 'utf8');
    assert.match(source, /from ["']@\/composables\/useRedeemLogs["']/, page);
    assert.equal(source.match(/\buseRedeemLogs\(\)/g)?.length, 1, page);
    assert.doesNotMatch(source, /qqt-redeem-logs|function\s+(?:clearLogs|appendRedeemLog|persistLogs|restoreLogs)\b/, page);
    assert.match(source, /\brestoreLogs\(\)/, page);
  }
});
