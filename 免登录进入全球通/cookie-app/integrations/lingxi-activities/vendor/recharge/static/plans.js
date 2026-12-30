const $ = id => document.getElementById(id);
const base = document.documentElement.dataset.apiBase || '';
const csrf = document.querySelector('meta[name="csrf-token"]').content;
const label = {preparing:'预热中',waiting:'等待预热',armed:'预热有效',running:'执行中',success:'成功',completed:'已结束',failed:'失败',skipped:'已跳过',interrupted:'中断',unknown:'待确认',cancelled:'已停止'};
const fmt = new Intl.DateTimeFormat('zh-CN', {timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',fractionalSecondDigits:3,hour12:false});
const time = v => v ? fmt.format(new Date(v)) : '—';
const el = (tag, text='', cls='') => {const n=document.createElement(tag);n.textContent=text;n.className=cls;return n;};
const cell = (row,text) => {const n=el('td',text);row.append(n);return n;};
const button = (text, action) => {const n=el('button',text,'secondary');n.type='button';n.onclick=action;return n;};
let plans=[], logins=[], editing=null, saving=false, offset=0, currentRun=null, detail=null;
const selected=new Set();
let model, lastRead=0, loginVersion=0;
async function api(path,body) {
  const response=await fetch(base+path,{cache:'no-store',...(body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':csrf},body:JSON.stringify(body)})});
  return await window.panelResponse(response);
}
let testing=false;
const choice=$('wed-test-plan');
function renderTestChoices(){
  // 从单计划变为多计划时，原来的自动选择不等同于用户明确指定。
  const previous=choice.options.length>2?choice.value:'';
  const placeholder=el('option',plans.length?'请选择测试计划':'暂无可测试计划');
  placeholder.value='';
  choice.replaceChildren(placeholder,...plans.map(plan=>{
    const schedule=plan.kind==='weekly'?'每周三':plan.date;
    const option=el('option',`${plan.name} · ${schedule} ${plan.start_time} · ${plan.account_ids.length} 号${plan.enabled?'':' · 已停用'}`);
    option.value=plan.id;option.title=option.textContent;
    return option;
  }));
  if(plans.some(plan=>plan.id===previous))choice.value=previous;
  else if(plans.length===1&&plans[0].enabled)choice.value=plans[0].id;
  choice.title=choice.selectedOptions[0].textContent;
  choice.disabled=testing||!plans.length;
}
choice.addEventListener('change',()=>{choice.title=choice.selectedOptions[0]?.textContent||'';});
function setTesting(value){
  testing=value;
  choice.disabled=testing||!plans.length;
  for(const button of document.querySelectorAll('[data-wed-plan-test]'))button.disabled=testing;
  choice.dispatchEvent(new Event('change'));
}
async function testPlan(id){
  if(saving||testing||!plans.some(plan=>plan.id===id))return;
  setTesting(true);
  let delay=0;
  try{
    const run=await api('/api/plans/test',{id});
    if(!run.id||!Number.isFinite(Date.parse(run.start_at)))throw new Error('测试预约结果待确认，请查看执行批次。');
    // 两个入口共享同一提交锁，已预约时保持到测试窗口结束。服务端同时校验批次互斥。
    delay=Math.max(1500,Math.min(90000,Date.parse(run.end_at)-Date.now()||0));
    window.panelMessage(`已预约 ${time(run.start_at)} 批量测试，每号最多提交一次。预热和执行结果将分别推送。`,'success');
    void loadRuns();
  }catch(error){window.panelMessage(error.message,'error');}
  finally{
    if(delay)setTimeout(()=>setTesting(false),delay);
    else setTesting(false);
  }
}
window.addEventListener('wed-plan-test',event=>void testPlan(event.detail));
async function loadPlans({reuseLogins=false}={}) {
  const request=++lastRead, version=loginVersion;
  $('wed-plan-new').disabled=true;
  try {
    const [state, accounts]=await Promise.all([api('/api/plans'),reuseLogins?null:api('/api/logins')]);
    if(request!==lastRead)return;
    if(!state.defaults)throw new Error('未取得当前计划参数，请刷新重试。');
    model=state;plans=state.plans;
    if(accounts&&version===loginVersion)updateLogins(accounts.accounts);
    $('wed-plan-mode').textContent=state.configured?'自定义计划 · 仅预热所选候选号码':'每周三使用内置计划，首次保存后改用自定义计划。';
    $('wed-plan-new').disabled=false;
    renderTestChoices();
    window.dispatchEvent(new CustomEvent('wed-plans',{detail:plans}));
    const rows=plans.map(plan=>{
      const row=el('tr');
      const name=cell(row,plan.name);
      if(plan.builtin)name.append(el('small','内置计划'));
      const enabled=cell(row,''),toggle=el('input');toggle.type='checkbox';toggle.checked=plan.enabled;toggle.setAttribute('aria-label','启用 '+plan.name);
      toggle.onchange=async()=>{toggle.disabled=true;try{await api('/api/plans/save',{...plan,enabled:toggle.checked});await loadPlans();}catch(error){toggle.checked=plan.enabled;window.panelMessage(error.message,'error');}finally{toggle.disabled=false;}};enabled.append(toggle);
      cell(row,plan.kind==='weekly'?'每周三':plan.date+' · 仅一次');
      cell(row,plan.start_time+' → '+plan.end_time);
      const frequency=cell(row,`${plan.account_ids.length} 个候选 · 每号最多 ${plan.max_attempts} 次`);
      frequency.append(el('small',`间隔 ${plan.interval_ms} ms · ${plan.auto_concurrency?'自动，最多 '+state.max_concurrency:plan.concurrency} 并发`));
      const test=button('一键测试',()=>testPlan(plan.id));
      test.dataset.wedPlanTest='';test.disabled=testing;
      cell(row,'').append(button('编辑',()=>openPlan(plan)),test);
      return row;
    });
    if(!rows.length){const row=el('tr');cell(row,'尚未新增计划').colSpan=6;rows.push(row);}
    $('wed-plan-rows').replaceChildren(...rows);
  }catch(error){
    if(request!==lastRead)return;
    plans=[];
    renderTestChoices();
    $('wed-plan-rows').replaceChildren();
    window.dispatchEvent(new CustomEvent('wed-plans',{detail:plans}));
    $('wed-plan-mode').textContent='计划暂不可用';
    window.panelMessage(error.message,'error');
  }
}
function timeFields(id,value) {
  const pieces=value.split(/[:.]/).map(Number),labels=['时','分','秒','毫秒'];
  $(id).replaceChildren(...labels.map((label,i)=>{
    const wrap=el('label',label),n=el(i===3?'input':'select');
    n.setAttribute('aria-label',(id.endsWith('start')?'开始':'结束')+label);
    if(i<3){for(let j=0;j<(i===0?24:60);j++){const option=el('option',String(j).padStart(2,'0'));option.value=String(j);n.append(option);}}
    else{n.type='number';n.min='0';n.max='999';n.required=true;}
    n.value=String(pieces[i]);wrap.append(n);return wrap;
  }));
}
function readTime(id) {
  const nodes=$(id).querySelectorAll('select,input');
  return [...nodes].map((n,i)=>String(Number(n.value)).padStart(i===3?3:2,'0')).join(':').replace(/:(\d{3})$/,'.$1');
}
function previewWindow() {
  const start=Date.parse('2000-01-01T'+readTime('wed-plan-start')+'Z');
  const end=Date.parse('2000-01-01T'+readTime('wed-plan-end')+'Z');
  const interval=$('wed-plan-interval'), limit=$('wed-plan-count'), hint=$('wed-window');
  const duration=(end-start)/1000;
  const lead=(Date.UTC(2000,0,1,8)-start)/1000;
  const clock=lead===0?'08:00 准点开始':lead>0?`提前 ${lead} 秒开始`:`08:00 后 ${-lead} 秒开始`;
  const valid=duration>0&&duration<=600;
  const ready=valid&&interval.validity.valid&&limit.validity.valid;
  const message=valid?'':'结束时间须晚于开始时间，执行窗口最长 10 分钟。';
  $('wed-plan-end').querySelector('select').setCustomValidity(message);
  hint.toggleAttribute('data-error',!ready);
  if(!ready){hint.textContent=message||`每号最多 ${limit.max} 次，间隔范围 ${interval.min}–${interval.max} 毫秒。`;return;}
  const attempts=Math.min(Number(limit.value),Math.ceil((end-start)/Number(interval.value)));
  hint.textContent=`${clock} · 持续 ${duration} 秒 · 每号最多 ${attempts} 次`;
}
function candidateCount() {
  $('wed-candidates').textContent=`候选号码 · 已选 ${selected.size}`;
}
function updateLogins(rows) {
  loginVersion++;
  logins=rows;
  if($('wed-plan-dialog').open)renderAccounts();
}
function renderAccounts() {
  candidateCount();
  const list=$('wed-plan-accounts'), top=list.scrollTop;
  const existing=new Map([...list.children].map(row=>[row.dataset.id,row]));
  for(const login of logins){
    let row=existing.get(login.id);
    if(!row){
      row=el('label');row.dataset.id=login.id;
      const check=el('input');check.type='checkbox';
      check.onchange=()=>{
        if(check.checked)selected.add(login.id);else selected.delete(login.id);
        candidateCount();
      };
      row.append(check,el('span'));list.append(row);
    }
    existing.delete(login.id);
    row.firstElementChild.checked=selected.has(login.id);
    const status=login.status==='active'?'App 已登录':login.status==='login_required'?'需重新登录':'App 待核验';
    const text=login.phone_masked+' · '+status+(login.manualOnly?' · 手动选择':'');
    if(row.lastElementChild.textContent!==text)row.lastElementChild.textContent=text;
  }
  for(const [id,row] of existing){
    if(!selected.has(id)){row.remove();continue;}
    // 已保存的候选即使暂时不在目录里也允许手动取消，不能继续展示先前的有效状态。
    row.lastElementChild.textContent=row.lastElementChild.textContent.split(' · ')[0]+' · 当前不可用';
  }
  list.scrollTop=top;
}
function openPlan(plan=null) {
  editing=plan;
  selected.clear();
  const candidates=plan?.account_ids||logins.filter(a=>a.status==='active'&&!a.manualOnly).map(a=>a.id);
  candidates.forEach(id=>selected.add(id));
  const settings=plan||model.defaults;
  $('wed-plan-count').max=model.max_attempts;
  $('wed-plan-interval').min=model.min_interval_ms;
  $('wed-plan-concurrency').max=model.max_concurrency;
  $('wed-plan-auto-text').textContent=`自动并发 · 最多 ${model.max_concurrency} 个请求`;
  $('wed-plan-replace').textContent=model.configured?'': '首次保存将替换内置计划，仅保留所选候选号码，历史记录不变。';
  $('wed-plan-title').textContent=plan?'编辑充值日计划':'新增充值日计划';
  for(const [id,value] of [['name',plan?.name||'周三充值日'],['kind',plan?.kind||'weekly'],['date',plan?.date||''],['count',settings.max_attempts],['interval',settings.interval_ms],['concurrency',settings.concurrency]])$('wed-plan-'+id).value=value;
  $('wed-plan-enabled').checked=plan?.enabled??true;$('wed-plan-auto').checked=settings.auto_concurrency;
  $('wed-plan-concurrency').disabled=$('wed-plan-auto').checked;
  $('wed-plan-date-wrap').hidden=$('wed-plan-kind').value!=='date';
  timeFields('wed-plan-start',settings.start_time);
  timeFields('wed-plan-end',settings.end_time);
  previewWindow();
  $('wed-plan-accounts').replaceChildren();renderAccounts();$('wed-plan-dialog').showModal();$('wed-plan-name').focus();
}
async function loadRuns() {
  try {
    const data=await api('/api/plans/runs?offset='+offset);
    const rows=data.items.map(run=>{
      const row=el('tr');cell(row,run.name+(run.mode==='test'?' · 测试':''));cell(row,time(run.start_at));
      cell(row,label[run.state]||run.state);cell(row,`${run.account_count} 账号 / ${run.submissions} 次`);
      cell(row,'').append(button('完整记录',()=>openRun(run.id)));return row;
    });
    if(!rows.length){const row=el('tr');cell(row,'暂无计划执行记录').colSpan=5;rows.push(row);}
    $('wed-run-rows').replaceChildren(...rows);$('wed-runs-prev').disabled=offset===0;$('wed-runs-next').disabled=offset+25>=data.total;
    $('wed-runs-page').textContent=`第 ${Math.floor(offset/25)+1} 页 · 共 ${data.total} 批次`;
  }catch(error){window.panelMessage(error.message,'error');}
}
async function openRun(id) {
  currentRun=id;$('wed-run-summary').textContent='正在读取…';$('wed-run-accounts').replaceChildren();$('wed-run-detail').showModal();
  try{detail=await api('/api/plans/runs/'+encodeURIComponent(id));renderRun();}
  catch(error){$('wed-run-detail').close();window.panelMessage(error.message,'error');}
}
function renderRun() {
  if(!detail||detail.id!==currentRun)return;
  $('wed-run-title').textContent=detail.name+' · 执行记录';
  $('wed-run-summary').textContent=`${time(detail.start_at)} → ${time(detail.end_at)} · ${label[detail.state]||detail.state} · ${detail.submissions} 次 · ${detail.notification_delegated?'沿用原任务的推送记录':detail.notified?'已进入推送队列':'尚未推送入队'}${detail.settings?` · 每号上限 ${detail.settings.max_attempts} 次 / ${detail.settings.interval_ms}ms 间隔 / ${detail.settings.auto_concurrency?'自动':detail.settings.concurrency} 并发`:''}`;
  const accounts=Object.values(detail.results);
  if(detail.settings){
    const passed=accounts.filter(item=>item.prepared_at).length;
    const sent=accounts.filter(item=>item.submissions>0).length;
    $('wed-run-summary').textContent+=` · 候选 ${accounts.length} · 预热通过 ${passed} · 实际提交 ${sent} 个号码`;
  }
  const query=$('wed-run-search').value.trim();
  $('wed-run-accounts').replaceChildren(...accounts.filter(r=>!query||(r.phone_masked||'').includes(query)).map(result=>{
    const section=el('details','', 'wed-run-account');section.append(el('summary',`${result.phone_masked||'账号未就绪'} · ${label[result.state]||result.state} · ${result.submissions} 次`),el('p',result.message||''));
    for(const [key,name] of [['initial','首轮预热'],['refresh','二次预热'],['test','测试预热']]){
      const step=result.warmups?.[key];
      if(!step)continue;
      const status=step.exchange_ok===true?'换票成功':step.exchange_ok===false?'换票失败':'未确认换票';
      section.append(el('p',`${name} · ${time(step.checked_at)} · ${status} · ${step.message||label[step.state]||'待核验'}`));
    }
    // 只展开当前号码的请求摘要，按需格式化响应正文。
    section.addEventListener('toggle',()=>{
      for(const request of result.requests||[]){
        const part=el('details','', 'wed-run-request');
        part.append(el('summary',`第 ${request.sequence} 次 · ${time(request.sent_at)} → ${time(request.received_at)} · ${request.duration_ms??'—'}ms · ${request.code??'待确认'}`));
        part.addEventListener('toggle',()=>{
          part.append(el('pre',JSON.stringify(request.response??{message:'响应未确认，未重复发送'},null,2)));
        },{once:true});
        section.append(part);
      }
    },{once:true});
    return section;
  }));
}
for(const id of ['wed-plan-start','wed-plan-end','wed-plan-count','wed-plan-interval']){
  $(id).addEventListener('input',previewWindow);
}
$('wed-plan-new').onclick=()=>openPlan();$('wed-plan-close').onclick=()=>{if(!saving)$('wed-plan-dialog').close();};
$('wed-plan-dialog').addEventListener('cancel',e=>{if(saving)e.preventDefault();});
$('wed-plan-kind').onchange=()=>{$('wed-plan-date-wrap').hidden=$('wed-plan-kind').value!=='date';};
$('wed-plan-auto').onchange=()=>{$('wed-plan-concurrency').disabled=$('wed-plan-auto').checked;};
$('wed-plan-all').onclick=()=>{selected.clear();logins.filter(a=>a.status==='active').forEach(a=>selected.add(a.id));renderAccounts();};
$('wed-plan-none').onclick=()=>{selected.clear();renderAccounts();};
$('wed-plan-form').onsubmit=async event=>{
  event.preventDefault();if(saving)return;
  if(!selected.size){window.panelMessage('请先选择候选号码。','warning');return;}
  saving=true;$('wed-plan-save').disabled=true;
  const value={...(editing?{id:editing.id}:{}),name:$('wed-plan-name').value,kind:$('wed-plan-kind').value,date:$('wed-plan-date').value,
    enabled:$('wed-plan-enabled').checked,auto_concurrency:$('wed-plan-auto').checked,account_ids:[...selected],
    start_time:readTime('wed-plan-start'),end_time:readTime('wed-plan-end'),max_attempts:Number($('wed-plan-count').value),
    interval_ms:Number($('wed-plan-interval').value),concurrency:Number($('wed-plan-concurrency').value)};
  try{await api('/api/plans/save',value);$('wed-plan-dialog').close();window.panelMessage('计划已保存，执行后自动推送汇总结果。','success');await loadPlans();}
  catch(error){window.panelMessage(error.message,'error');}
  finally{saving=false;$('wed-plan-save').disabled=false;}
};
$('wed-tab-plans').addEventListener('click',loadPlans);$('wed-tab-runs').addEventListener('click',loadRuns);
$('wed-runs-refresh').onclick=loadRuns;$('wed-runs-prev').onclick=()=>{offset=Math.max(0,offset-25);loadRuns();};$('wed-runs-next').onclick=()=>{offset+=25;loadRuns();};
$('wed-run-close').onclick=()=>{$('wed-run-detail').close();currentRun=null;};$('wed-run-search').oninput=renderRun;
// 复用活动页已有的账号快照。只有内置计划的自动候选发生变化才向后端读取计划。
window.addEventListener('wed-plan-logins',event=>{
  const previous=new Set(logins.filter(a=>a.status==='active'&&!a.manualOnly).map(a=>a.id));
  updateLogins(event.detail);
  if(!model||model.configured)return;
  const current=logins.filter(a=>a.status==='active'&&!a.manualOnly);
  if(current.length!==previous.size||current.some(a=>!previous.has(a.id)))void loadPlans({reuseLogins:true});
});
$('wed-refresh').addEventListener('click',()=>{
  if(!$('wed-plans').hidden)void loadPlans();
  if(!$('wed-runs').hidden)void loadRuns();
});
window.addEventListener('accounts-changed',loadPlans);
void loadPlans();void loadRuns();
