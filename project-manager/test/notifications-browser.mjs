import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { initialConfig, publicConfig } from '../notifications/store.mjs';

// Reuse the browser test runtime already installed for this workspace.
const require = createRequire(new URL('../../免登录进入全球通/cookie-app/package.json', import.meta.url));
const { chromium } = require('playwright');
const publicDir = fileURLToPath(new URL('../public/', import.meta.url));
const output = '/private/tmp/cmcc-notifications-ui';
await mkdir(output, { recursive: true });
const server = http.createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  const file = path.join(publicDir, pathname === '/notifications' ? 'notifications.html' : pathname.replace(/^\//, ''));
  try { const data = await readFile(file); res.writeHead(200, { 'content-type': file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html' }); res.end(data); }
  catch { res.writeHead(404); res.end('not found'); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
try {
  for (const [width, colorScheme] of [[1440,'light'], [390,'light'], [320,'light'], [1440,'dark']]) {
    const page = await browser.newPage({ viewport: { width, height: 1000 }, colorScheme });
    let config = await initialConfig('/private/tmp/cmcc-notifications-nonexistent-fixture');
    config.recipients = [{ id:'fixture',name:'测试接收人',token:'synthetic-token',enabled:true,channel:'wechat',dailyLimit:200 }];
    for (const s of Object.values(config.services)) s.recipientIds = ['fixture'];
    const errors = [];page.on('pageerror', e => errors.push(e.message));
    let conflict = false; let forbidden = false;
    await page.route('**/api/**', async route => {
      if (forbidden) return route.fulfill({ status:403,json:{error:'owner_required'} });
      if (route.request().method() === 'PUT') {
        if (conflict) return route.fulfill({ status:409,json:{error:'配置已被更新，请刷新后重新编辑'} });
        const body = route.request().postDataJSON(); assert.ok(body.services); config = { ...config, ...body, revision:config.revision+1 };
      }
      return route.fulfill({ json:{config:publicConfig(config),status:{services:{'heping-ready':{phones:[{phone:'13800000000',nextAt:Date.parse('2026-11-19T10:00:00Z'),canResubmit:false}]}},pending:0,logs:[],timezone:'Asia/Shanghai'}} });
    });
    await page.goto(base + '/notifications?from=home');
    await page.getByRole('heading', {name:'各权益回收价格',exact:true}).waitFor();
    assert.equal(await page.locator('[data-back]').getAttribute('href'),'/home');
    assert.equal(await page.locator('[data-service]').count(),9);
    async function noOverflow() { assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth),`horizontal overflow at ${width}/${colorScheme}`); }
    await noOverflow();
    await page.locator('[data-service="heping-price"]').click();
    assert.equal(await page.locator('[data-field="threshold"]').inputValue(),'18');
    await page.locator('[data-field="threshold"]').fill('19.5');
    await page.getByRole('tab',{name:'接收人',exact:true}).click();
    assert.equal(await page.locator('[data-person-field="token"]').inputValue(),'');
    await noOverflow();
    await page.getByRole('tab',{name:'服务配置',exact:true}).click();
    assert.equal(await page.locator('[data-field="threshold"]').inputValue(),'19.5');
    await page.locator('[data-field="contentTemplate"]').fill('{phone} <script>alert(1)</script>');
    assert.match(await page.locator('#preview-content').textContent(),/<script>/);
    assert.equal(await page.locator('.preview script').count(),0);
    await page.locator('[data-field="contentTemplate"]').fill('{content}');
    await page.locator('[data-field="priceField"]').selectOption('special_submit_reward_blue');
    await page.getByRole('button',{name:'保存全部配置',exact:true}).click();
    await page.getByText('配置已保存，后续查询和通知将使用新配置。',{exact:true}).waitFor();
    assert.equal(config.services['heping-price'].priceField,'special_submit_reward_blue');
    await page.screenshot({path:`${output}/${width}-${colorScheme}.png`,fullPage:true});
    await page.locator('[data-service="heping-ready"]').click();await noOverflow();
    await page.getByRole('tab',{name:'查询凭据',exact:true}).click();await noOverflow();
    await page.getByRole('tab',{name:'接收人',exact:true}).click();
    await page.getByRole('button',{name:'新增接收人',exact:true}).click();
    assert.equal(await page.locator('[data-person]').count(),2);
    const last = page.locator('[data-person]').last();await last.locator('[data-person-field="name"]').fill('新增测试');await last.locator('[data-person-field="token"]').fill('new-test-token');
    page.once('dialog',d=>d.accept());await last.getByRole('button',{name:'删除',exact:true}).click();assert.equal(await page.locator('[data-person]').count(),1);
    conflict = true;await page.getByRole('button',{name:'保存全部配置',exact:true}).click();await page.getByRole('alert').waitFor();assert.match(await page.getByRole('alert').textContent(),/配置已被更新/);
    await page.getByRole('tab',{name:'运行记录',exact:true}).click();await noOverflow();
    assert.equal(errors.length,0,errors.join('\n'));
    forbidden = true;page.once('dialog',d=>d.accept());await page.getByRole('button',{name:'刷新状态',exact:true}).click();await page.getByRole('alert').waitFor();assert.match(await page.getByRole('alert').textContent(),/仅系统所有者/);
    await page.close();
  }
  console.log('通知配置界面：1440/390/320px、深色模式、编辑保存、预览、接收人增删、冲突与权限状态全部通过；截图：'+output);
} finally { await browser.close(); await new Promise(resolve=>server.close(resolve)); }
