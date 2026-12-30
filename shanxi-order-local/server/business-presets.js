// 三个业务来自 2026-11-13 提供的科技工作者日页面分包。HAR 中的请求体已加密，
// 这里仅保存页面源码明确给出的稳定业务参数，不保存 Cookie、验证码或密文。
export function capturedBusinessPresets(){
 const base={revision:1,status:'ready',price:'0 元/月',scope:'act',queryMode:'generic',queryPath:'nstwd/qryNstwdAct',orderPath:'nstwd/nstwdActCfm',orderProtocol:'encrypted',queryParams:{},orderParams:{},requirements:['活动订购成功立即生效','合约期内提前退订、销户或携号转网可能承担违约责任'],sms:{channelId:'zgyd_hlwqd',busiType:'NSTWD_SMS',sendType:'',actType:'',prcId:'',actId:'',meansId:'',businessCode:''}};
 const item=(id,busiId,name,prodName,term,description,requirements)=>({...structuredClone(base),id,name,couponsBusiName:'科技工作者日专属权益',term,description,requirements:[...base.requirements,...requirements],orderParams:{busiId},sms:{...base.sms,busiId:String(busiId),busiName:name,prodDesc:prodName,effDate:`活动订购成功立即生效，合约期：${term}`}});
 const contract=(id,name,code,term,description)=>({...structuredClone(base),id,name,price:'资费以官方受理为准',term,description,queryMode:'none',queryPath:'',couponsBusiName:name,orderPath:'flowact/submitPrcOrder',sms:{...base.sms,busiType:'FLOWACT_SMS',busiName:name,prodDesc:name,effDate:'订购成功后以官方短信为准',prcId:code}});
 const gold={...structuredClone(base),id:'gold-sms-100',name:'金币兑换100条短信',price:'98 金币',term:'30天',description:'使用 98 金币兑换 100 条短信，兑换成功后即时生效。金币无法退还。',requirements:['需要足够的可用金币余额','兑换前必须完成短信验证','商品、库存和实际扣减以官方实时结果为准'],queryMode:'none',queryPath:'',orderPath:'goldActice/ExchangeRest',orderProtocol:'plain',couponsBusiName:'金币兑换',orderParams:{awardID:23,isOpen:'on',paymentType:'PREPAY',wtAcId:'',wtAc:'',regFrom:'JTST'},sms:{...base.sms,channelId:'llwap0',busiType:'gold',busiName:'98金币兑换100条短信30天包',prodDesc:'兑换使用98金币，兑换成功后所兑产品即时生效，金币无法退还',effDate:'兑换成功立即生效，使用优先级高于套内短信',sendType:'6',actType:'PREPAY',busiId:'23',prcId:'',businessCode:'B000'}};
 return [
  contract('allnet-points-contract','全网积分倍享合约资费','BCAG8405','以官方结果为准','全网积分倍享合约资费，业务编码 BCAG8405。',),
  contract('points-contract-72m','积分倍享合约72个月','202103304369355881','72个月','积分倍享合约 72 个月，业务编码 202103304369355881。'),
  gold,
  item('nstwd-cloud-drive',1,'移动云盘体验包-12个月','移动云盘体验包（12个月），活动期内0元/月','12个月','2T个人云空间+2T家庭云空间；活动到期后自动退订。',['使用前需要安装山西移动云盘 APP。']),
  item('nstwd-cloud-pc',3,'云电脑体验包-3个月','云电脑体验包（3个月），活动期内0元/月','3个月','4核+8G内存+80G硬盘；活动到期后自动退订。',['使用前需要安装山西移动云电脑 APP。']),
  item('nstwd-cloud-phone',2,'云手机体验包-3个月','云手机体验包（3个月），活动期内0元/月','3个月','四核处理器、8+64G存储、720P 清晰度；活动到期后自动退订。',['使用前需要安装山西移动云手机 APP。'])
 ];
}
