import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {capturedBusinessPresets} from '../server/business-presets.js';
import {Catalog,defaultConfig,validateConfig} from '../server/catalog.js';
const temporary=t=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'sx-preset-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;};

test('三个科技工作者日业务预置完整且可配置订购',t=>{
 const c=new Catalog(temporary(t));
 for(const [id,busiId] of [['nstwd-cloud-drive',1],['nstwd-cloud-pc',3],['nstwd-cloud-phone',2]]){
  const p=c.get(id);assert.equal(p.status,'ready');assert.equal(p.queryPath,'nstwd/qryNstwdAct');assert.equal(p.orderPath,'nstwd/nstwdActCfm');assert.equal(p.orderParams.busiId,busiId);assert.equal(p.sms.busiType,'NSTWD_SMS');assert.equal(p.sms.channelId,'zgyd_hlwqd');assert.equal(p.sms.sendType,'');
 }
});

test('新增积分合约和金币短信业务预置',t=>{
 const c=new Catalog(temporary(t));
 assert.equal(c.get('allnet-points-contract').sms.prcId,'BCAG8405');
 assert.equal(c.get('points-contract-72m').sms.prcId,'202103304369355881');
 const gold=c.get('gold-sms-100');
 assert.equal(gold.orderProtocol,'plain');
 assert.equal(gold.orderPath,'goldActice/ExchangeRest');
 assert.equal(gold.sms.busiType,'gold');
 assert.equal(gold.orderParams.awardID,23);
});

test('旧配置无损增补、保留选择和删除行为',t=>{
 const dir=temporary(t),file=path.join(dir,'business-configs.json'),custom={...defaultConfig(),id:'old-custom',name:'原有配置',price:'自定资费'};
 fs.writeFileSync(file,JSON.stringify({selectedId:custom.id,items:[custom]}));const c=new Catalog(dir);assert.equal(c.selectedId,custom.id);assert.equal(c.list().length,1+capturedBusinessPresets().length);
 c.save({...c.get('nstwd-cloud-drive'),name:'已修改业务'});assert.equal(new Catalog(dir).get('nstwd-cloud-drive').name,'已修改业务');c.remove('nstwd-cloud-drive');assert.equal(new Catalog(dir).list().some(v=>v.id==='nstwd-cloud-drive'),false);
});

test('自定义配置允许空 sendType但拒绝凭据与越界路径',t=>{
 const c=new Catalog(temporary(t)),p=c.get('nstwd-cloud-drive');
 assert.throws(()=>validateConfig({...p,orderPath:'https://evil.example/order'}),{code:'INVALID_CONFIG'});
 assert.throws(()=>validateConfig({...p,orderParams:{uuid:'captured-proof'}}),{code:'INVALID_CONFIG'});
 const enabled=c.save({...p,id:'',name:'自定义业务',sms:{...p.sms,busiType:'SYNTHETIC_SMS',prcId:'SYNTHETIC'},orderPath:'fixture/submit'});assert.equal(enabled.status,'ready');
});
