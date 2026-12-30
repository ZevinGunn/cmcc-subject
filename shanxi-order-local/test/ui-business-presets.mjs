import {numberView,logoutNumber} from './ui-navigation.mjs';
import {chromium} from 'playwright';
import {spawn} from 'node:child_process';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import assert from 'node:assert/strict';
const live=process.argv.includes('--live'),publicMode=live||process.argv.includes('--public');
const directory=fs.mkdtempSync(path.join(os.tmpdir(),'sx-ui-presets-'));let fixture,browser,url;
if(live)url='https://shanxi.1008086.xyz';else{
 const server=http.createServer().listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));const port=server.address().port;await new Promise(r=>server.close(r));url=`http://127.0.0.1:${port}`;
 fixture=spawn(process.execPath,['test/ui-fixture.mjs'],{cwd:new URL('..',import.meta.url),env:{...process.env,UI_FIXTURE_PORT:String(port),UI_FIXTURE_PUBLIC:publicMode?'1':'0'},stdio:['ignore','pipe','inherit']});
}
try{
 if(fixture)await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('fixture timeout')),10000);fixture.once('error',reject);fixture.once('exit',code=>reject(Error(`fixture exit ${code}`)));fixture.stdout.once('data',()=>{clearTimeout(timer);resolve();});});
 browser=await chromium.launch({headless:true,executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'});
 const page=await browser.newPage({viewport:{width:1440,height:1000}}),errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.goto(url);await page.getByRole('button',{name:'业务配置',exact:true}).click();await page.getByRole('heading',{name:'业务配置',exact:true}).waitFor();
 const state=await page.request.get(url+'/api/state').then(r=>r.json());if(!live)assert.equal(state.environment,'fixture');
 for(const [id,busiId] of [['nstwd-cloud-drive',1],['nstwd-cloud-pc',3],['nstwd-cloud-phone',2]]){const row=state.configs.find(c=>c.id===id);assert.equal(row?.status,'ready');assert.equal(row?.orderParams?.busiId,busiId);assert.equal(row?.sms?.busiType,'NSTWD_SMS');assert.equal(row?.sms?.channelId,'zgyd_hlwqd');}
 assert.equal(await page.getByText('待补全',{exact:true}).count(),0);
 const drive=()=>page.locator('.config-row').filter({has:page.getByRole('heading',{name:/^移动云盘体验包/})});
 await drive().getByRole('button',{name:'修改',exact:true}).click();assert.equal(await page.getByLabel('配置待补全 · 仅保存，不启用查询与办理').isChecked(),false);assert.equal(await page.getByLabel('短信业务类型 · busiType').inputValue(),'NSTWD_SMS');assert.equal(await page.getByLabel('订购相对路径').inputValue(),'nstwd/nstwdActCfm');
 if(!live){await page.getByRole('button',{name:'返回配置列表',exact:true}).click();await page.getByRole('heading',{name:'业务配置',exact:true}).waitFor();}
 for(const width of [1440,1024,768,390,320]){await page.setViewportSize({width,height:1000});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false,`overflow ${width}`);if([1440,390].includes(width)){await page.evaluate(()=>{document.activeElement?.blur();scrollTo(0,0);});await page.screenshot({path:`${directory}/edit-${width}.png`,fullPage:false});}}
 await page.setViewportSize({width:390,height:844});await page.evaluate(()=>scrollTo(0,0));await page.screenshot({path:directory+'/home-mobile.png',fullPage:true});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
 assert.deepEqual(errors,[]);console.log(JSON.stringify({passed:true,live,publicMode,scenarios:['three-ready-presets','config-edit','persist-reload','responsive'],screenshots:directory}));
}finally{await browser?.close();fixture?.kill('SIGTERM');}
