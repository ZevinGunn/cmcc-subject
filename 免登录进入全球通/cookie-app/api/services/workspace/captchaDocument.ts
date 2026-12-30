/** 官方组件在独立的、不具备同源权限的文档内执行；不接收账号和短信数据。 */
export function captchaDocument(origin: string, resourceRoot: string, nonce: string) {
  const policy = `default-src 'none'; script-src 'unsafe-inline' ${origin}; connect-src ${origin}; img-src ${origin} data: blob:; style-src 'unsafe-inline' ${origin}; font-src ${origin} data:; base-uri 'none'; form-action 'none'`
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="${policy}"><style>html{overflow:hidden}body{margin:0;display:flow-root;font:12px/1.6 system-ui;color:#52525b}#status{margin:8px 0;overflow-wrap:anywhere}</style></head><body><div id="verify"></div><p id="status" role="status">正在加载官方验证…</p><script>
    const root=${JSON.stringify(origin + resourceRoot)}, nonce=${JSON.stringify(nonce)}, targetOrigin=${JSON.stringify(origin)};
    const status=document.getElementById('status'),verify=document.getElementById('verify');
    new ResizeObserver(()=>parent.postMessage({type:'size',nonce,height:Math.ceil(Math.max(document.body.scrollHeight,document.body.getBoundingClientRect().height))+8},targetOrigin)).observe(document.body);
    const script=document.createElement('script');
    script.src=root+'mgt/decision-captcha/zw-captcha/index.js';
    script.onerror=()=>status.textContent='官方验证加载失败，请重新打开验证。';
    script.onload=()=>{
      try{window._zw.Captcha(verify,{
        appId:'02aecbb71abe2113e42a602056797e09',customLanguage:{init_inform:'拖动一下'},
        apiServer:root+'mgt/decision-captcha',constIDServer:root+'mgt/decision-engine/udid/m1',
        constID_js:root+'mgt/decision-captcha/zw-captcha/libs/const-id.js',ua_js:root+'mgt/decision-captcha/zw-captcha/libs/greenseer.js?t='+Date.now(),
        path:root+'mgt/decision-captcha/zw-captcha/',style:'embed',isSaaS:false,cacheStorage:false,showVoice:true,m:'',width:Math.max(200,Math.min(300,verify.clientWidth)),
        success(token){status.textContent='验证已通过，请继续登录。';parent.postMessage({type:'verified',nonce,token},targetOrigin)},
        fail(){status.textContent='验证未通过，请重试。'},failSafe(){status.textContent='官方验证暂不可用，请重新打开验证。'}
      }).on('loadFail',()=>status.textContent='官方验证暂不可用，请重新打开验证。');status.textContent='请手动完成官方滑块验证。'}
      catch{status.textContent='官方验证组件加载失败，请重新打开验证。'}
    };document.head.append(script);
  </script></body></html>`
  return { html, policy }
}
