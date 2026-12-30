const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { compile, reactive, ref } = require('vue');

// 仅编译按钮模板。使用真实 Vue 解包规则，不加载页面接口或触发点击。
for (const page of ['Home', 'DesktopView', 'Token']) {
  test(page + ' 倒计时显示解包后的秒数，并保留发送中和号码校验限制', () => {
    const source = readFileSync(join(__dirname, '../src/views', page + '.vue'), 'utf8');
    const button = source.match(/<button\b[\s\S]*?<\/button>/g).find(s => s.includes('handleSendSms('));
    const render = compile(button);
    const seconds = ref(60);
    const row = reactive({ authMode: 'sms', sending: false, countdown: { seconds } });
    const context = { account: row, record: row, isPhoneValid: () => true };
    const view = () => render(context, []);
    const label = () => {
      const nodes = view().children;
      return (Array.isArray(nodes) ? nodes[0].children : nodes).trim();
    };
    assert.equal(label(), '60 秒');
    assert.equal(view().props.disabled, true);
    seconds.value = 1;
    assert.equal(label(), '1 秒');
    assert.equal(view().props.disabled, true);
    seconds.value = 0;
    assert.equal(label(), '发送验证码');
    assert.equal(view().props.disabled, false);
    row.sending = true;
    assert.equal(view().props.disabled, true);
    row.sending = false;
    context.isPhoneValid = () => false;
    assert.equal(view().props.disabled, true);
    if (page === 'DesktopView') {
      context.isPhoneValid = () => true;
      row.authMode = 'manual';
      assert.equal(view().props.disabled, true);
    }
  });
}
