import * as M from './task-model.js';
(() => {
  'use strict';
  const $=id=>document.getElementById(id),base=document.documentElement.dataset.apiBase||'';
  const csrf=document.querySelector('meta[name="csrf-token"]').content;
  const fmt=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
  const time=v=>v?fmt.format(new Date(v)):'—';
  const node=(tag,cls='',text='')=>{const e=document.createElement(tag);e.className=cls;e.textContent=text;return e;};
  let data={accounts:[],logins:[],jobs:{}},selectedLogin='',tab=['tasks','checkin','plans','runs'].includes(new URLSearchParams(location.search).get('tab'))?new URLSearchParams(location.search).get('tab'):'activity',filter='all',selection=new Set(),shown=[],loaded=false,loading=false,mutation=false,stopping=[],queryHandled=false;
  let inviteRequest=0;
  let activePlans, lastWarning='', lastRefreshError='';
  window.addEventListener('wed-plans',event=>{
    activePlans=event.detail.filter(plan=>plan.enabled);
    if(loaded&&data.plan_mode)renderActivity();
  });
  const busy=new Set(),prizes=new Map();
  const signBusy=new Set();
  const accountScope=()=>data.logins.filter(login=>!selectedLogin||login.id===selectedLogin);
  const checkinDay=()=>new Date(data.server_time||Date.now()).toLocaleDateString('sv-SE',{timeZone:'Asia/Shanghai'});
  function canSubmitCheckin(record,day){
    const progress=record?.progress;
    if(record?.pending)return false;
    if(progress?.month===day.slice(0,7)&&(progress.received||progress.action==='closed'))return false;
    return progress?.date!==day||!['done','manual','closed'].includes(progress.action);
  }
  function renderCheckin(){
    const state=data.checkin||{settings:{enabled:true,time:'00:01'},records:{}};
    const day=checkinDay(),scope=accountScope(),workingIds=new Set([...signBusy,...(state.active||[])]);
    const ready=scope.filter(login=>login.status==='active'&&!workingIds.has(login.id));
    const sign=$('wed-checkin-sign');
    sign.disabled=signBusy.size>0||!ready.some(login=>canSubmitCheckin(state.records[login.id],day));
    sign.title=sign.disabled?'当前范围没有可立即签到的账号，或签到正在处理':selectedLogin?'为当前账号签到':'为全部待签到的有效账号签到';
    $('wed-checkin-refresh').disabled=signBusy.size>0||!ready.length;
    $('wed-checkin-plan').textContent=state.settings.enabled?`每日 ${state.settings.time} 起自动打卡 · 全部有效账号`:'自动打卡已关闭';
    const rows=scope.map(login=>{
      const record=state.records[login.id]||{},p=record.progress||{},current=p.date===day,month=p.month===day.slice(0,7),working=workingIds.has(login.id);
      const failedToday=record.state==='failed'&&record.attempt_date===day;
      const relevantProgress=current||month&&(p.received||p.action==='closed');
      const tr=node('tr'),progress=node('td'),task=node('td'),prize=node('td'),result=node('td','wed-result'),actions=node('td');
      progress.append(badge(working?'处理中':current?p.status:'今日待查询',failedToday?'orange':p.today_signed&&current?'green':'blue'),node('small','',`${month?p.streak||0:0} / 7 天`));
      task.append(node('span','',month?p.task||'—':'待查询'));if(p.broken&&month)task.append(node('small','','已断签，重新从第1天累计'));
      prize.append(badge(month&&p.received?'本月已领取':month&&p.action==='claim'?'待领取':month&&p.rd_status===5?'本月已抢光':'待满7天',month&&p.received?'green':''));
      if(p.prize&&month)prize.append(node('small','',[p.prize.shortName,p.prize.name,p.prize.subTitle].filter(Boolean).join(' · ')));
      const resultMessage=failedToday?record.message:relevantProgress&&(p.message||record.state!=='failed'&&record.message);
      const resultTime=failedToday?record.attempted_at:p.queried_at;
      result.append(node('span','',resultMessage||'今日尚未查询'));
      if(resultTime)result.append(node('small','',`${failedToday?'失败时间':'上次查询'} ${time(resultTime)}`));
      if(failedToday)result.append(node('small','',record.blocked?'当天自动检查已停止，处理后可主动查询':record.attempts>=5?'今日失败已达5次，明日再检查':`失败 ${record.attempts}/5 次，5分钟后再核对`));
      const wrap=node('div','wed-row-actions'),query=button('查询进度',()=>runCheckins([login]),'secondary');query.disabled=working||login.status!=='active';wrap.append(query);
      if(canSubmitCheckin(record,day)){
        const run=button(current&&p.action==='claim'?'领取8折券':'立即签到',()=>runCheckins([login],true),'secondary');
        run.disabled=working||login.status!=='active';
        wrap.append(run);
      }
      if(current&&p.action==='manual'){
        if(p.task_id==='yqyh'){
          const invite=button('获取邀请链接',()=>openCheckinInvite(login),'secondary');
          invite.disabled=working||login.status!=='active';wrap.append(invite);
        }else wrap.append(node('span','wed-note','请在 APP 完成任务'));
      }
      actions.append(wrap);tr.append(accountCell(login),progress,task,prize,result,actions);return tr;
    });
    if(rows.length)$('wed-checkin-rows').replaceChildren(...rows);else empty('wed-checkin-rows',6,'登录共享账号后自动加入每日连续打卡。');
  }
  async function openCheckinInvite(login){
    const dialog=$('wed-checkin-invite'),content=$('wed-checkin-invite-content'),message=$('wed-checkin-invite-message');
    const link=$('wed-checkin-invite-url'),command=$('wed-checkin-invite-command');
    const request=++inviteRequest;
    $('wed-checkin-invite-account').textContent=login.phone_masked;
    content.hidden=true;link.value='';command.value='';
    message.textContent='正在获取官方邀请链接和口令…';dialog.showModal();
    try{
      const result=await api('/api/checkin/invite',{login_id:login.id});
      if(!dialog.open||request!==inviteRequest)return;
      link.value=result.invite_url;command.value=result.invite_command||'';
      $('wed-checkin-command-copy').disabled=!command.value;
      if(!command.value)window.panelMessage(result.invite_command_error||'官方暂未返回邀请口令。','warning');
      content.hidden=false;
      message.textContent='请分享给本月未登录中国移动 APP 的好友。对方助力后，点「查询进度」确认。';
    }catch(error){
      if(dialog.open&&request===inviteRequest){dialog.close();window.panelMessage(error.message,'error');}
    }
  }
  async function runCheckins(logins,submit=false){
    const state=data.checkin,day=checkinDay(),workingIds=new Set([...signBusy,...(state?.active||[])]);
    const targets=logins.filter(login=>login.status==='active'&&!workingIds.has(login.id)&&
      (!submit||canSubmitCheckin(state?.records[login.id],day)));
    if(!targets.length)return;
    for(const login of targets)signBusy.add(login.id);
    renderCheckin();
    const queue=[...targets],results=[],failures=[];
    try{
      await Promise.all(Array.from({length:Math.min(3,queue.length)},async()=>{
        while(queue.length){
          const login=queue.shift();
          try{results.push(await api('/api/checkin/run',{login_id:login.id,submit}));}
          catch(error){failures.push(`${login.name||login.phone_masked} ${error.message}`);}
        }
      }));
    }finally{
      await refresh();
      for(const login of targets)signBusy.delete(login.id);
      renderCheckin();
    }
    if(tab!=='checkin')return;
    const confirmed=results.filter(result=>result.today_signed||result.received).length;
    if(failures.length){
      const action=submit?'签到':'查询签到';
      const first=failures[0];
      window.panelMessage(`${action}失败 ${failures.length}/${targets.length}，${first}${failures.length>1?'，其余请查看签到记录。':''}`,results.length?'warning':'error');
    }else if(submit){
      window.panelMessage(results.length===1?results[0].message:`已核对 ${results.length} 个账号，${confirmed} 个已签到或已领奖。`,confirmed===results.length?'success':'info');
    }
  }
  const prizeLabels={UNUSED:'可使用',USED:'已使用',EXPIRED:'已过期',TOSEND:'可赠送',SENDED:'已赠送',TOLOOK:'待查看',LOCKED:'待解锁',3:'发放中',1:'可使用'};
  function prizeTitle(prize){
    const title=prize.prizeName||prize.name||'充值券';
    return prize.shortName&&!title.includes(prize.shortName)?`${prize.shortName} ${title}`:title;
  }
  function resultCell(job,fallback){
    const cell=node('td','wed-result');
    const awards=job?.result?.prizes||[];
    if(awards.length){
      for(const prize of awards){
        cell.append(node('strong','',prizeTitle(prize)));
        if(prize.subTitle)cell.append(node('small','',prize.subTitle));
      }
    }else{
      const message=job?.message||fallback;
      cell.textContent=message==='success'?'领取成功':message;
    }
    return cell;
  }
  async function api(path,body){const response=await fetch(base+path,{cache:'no-store',...(body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':csrf},body:JSON.stringify(body)})});return await window.panelResponse(response);}
  function button(text,action,cls='quiet'){const b=node('button',cls,text);b.type='button';b.addEventListener('click',action);return b;}
  function badge(text,kind='') {return node('span','wed-badge '+kind,text);}
  function empty(id,cols,text){const tr=node('tr'),td=node('td','wed-empty',text);td.colSpan=cols;tr.append(td);$(id).replaceChildren(tr);}
  function linked(loginId){return data.accounts.find(a=>a.login_id===loginId);}
  function weeklyClaimAccounts(){
    return accountScope().flatMap(login=>{
      const account=linked(login.id);
      return login.status==='active'&&account&&!busy.has(login.id)&&!signBusy.has(login.id)
        &&!data.checkin?.active?.includes(login.id)&&!data.diagnostic_account_ids?.includes(account.id)&&!M.active.has(data.jobs[account.id]?.state)?[account.id]:[];
    });
  }
  function week(){const date=new Date(Date.parse(data.server_time||new Date().toISOString())+8*3600000);date.setUTCDate(date.getUTCDate()+(3-date.getUTCDay()+7)%7);return date.toISOString().slice(0,10);}
  const skipped=job=>job.skip_week===week();
  const stoppable=row=>!data.plan_mode&&M.stoppable(row.job)&&!skipped(row.job);
  function accountCell(login){const td=node('td');td.append(node('strong','',login.name||login.phone_masked),node('small','',login.phone_masked));return td;}
  function taskRows(){const pool=new Map(data.logins.map(a=>[a.id,a]));const directory=data.accounts.map(a=>({...a,authenticated:pool.get(a.login_id)?.status==='active'}));return M.rows({...data,accounts:directory}).filter(r=>pool.has(r.account.login_id)).map(r=>data.plan_mode?{...r,group:'ended',status:'历史任务'}:skipped(r.job)?{...r,group:'ended',status:'本周已停止'}:r);}
  function renderAccounts(){
    $('wed-account-count').textContent=data.logins.length;
    const all=button('',()=>choose(''),'wed-account'),text=node('span');text.append(node('strong','','全部账号'),node('small','',`${data.logins.filter(a=>a.status==='active').length} 个 App 已登录`));all.append(text,node('span','','全部'));all.setAttribute('aria-pressed',String(!selectedLogin));
    const cards=data.logins.map(a=>{const b=button('',()=>choose(a.id),'wed-account'+(a.status==='active'?'':' expired')),info=node('span');info.append(node('strong','',a.name||a.phone_masked),node('small','',a.phone_masked));b.append(info,node('span','',a.status==='active'?'App 已登录':a.status==='login_required'?'需重新登录':'App 待核验'));b.setAttribute('aria-pressed',String(a.id===selectedLogin));return b;});
    $('wed-accounts').replaceChildren(...(data.logins.length?[all,...cards]:[node('p','wed-note','暂无共享账号，请从左侧账号管理登录。')]));
    const current=data.logins.find(a=>a.id===selectedLogin);$('wed-scope').textContent=current?(current.name||current.phone_masked)+' · '+current.phone_masked:'全部账号';
  }
  const weeklyPlan=()=>`每周三 · ${data.prepare_time||'07:50'} 预热 → ${data.run_time||'07:59:59.200'}～${data.end_time||'08:00:02.000'}`;
  function renderActivity(){
    const clock=new Date(Date.parse(data.server_time)+8*3600000);
    const elapsed=clock.getUTCHours()*3600000+clock.getUTCMinutes()*60000+clock.getUTCSeconds()*1000+clock.getUTCMilliseconds()-8*3600000;
    const open=clock.getUTCDay()===3&&(data.until_coupon?elapsed>=-800&&elapsed<2000:elapsed>=0);
    const claim=$('wed-claim-now');
    const hasTargets=weeklyClaimAccounts().length>0;
    for(const id of ['wed-warmup','wed-test'])$(id).disabled=mutation||!hasTargets;
    const claimHint=!open?'手动领取窗口为周三 07:59:59.200～08:00:02.000，可使用一键测试':
      mutation?'正在处理请求':!hasTargets?'当前范围内没有空闲的已登录账号':
        selectedLogin?'启动当前账号本场抢券':'启动范围内有效账号本场抢券';
    claim.disabled=mutation||!open||!hasTargets;
    claim.title=claimHint;
    claim.hidden=!!data.plan_mode;
    $('wed-test-choice').hidden=!data.plan_mode;
    if(data.plan_mode){
      claim.disabled=true;
      const choice=$('wed-test-plan');
      $('wed-test').disabled=mutation||choice.disabled||!choice.value;
      $('wed-automatic').textContent=!data.background?'自动调度未启动':activePlans?`已启用 ${activePlans.length} 个计划`:'使用计划调度';
      const single=activePlans?.length===1&&activePlans[0];
      const warmup=single&&data.run_time===single.start_time&&data.prepare_time?`${data.prepare_time} 预热 → ${data.reheat_time?data.reheat_time+' 再次换票 → ':''}`:'';
      $('wed-opening').textContent=single?`${single.kind==='weekly'?'每周三':single.date} · ${warmup}${single.start_time}～${single.end_time}`:'查看计划配置';
    }else{
      $('wed-automatic').textContent=data.background?'自动抢券已开启':'自动调度未启动';
      $('wed-opening').textContent=open&&claim.disabled?claimHint:weeklyPlan();
    }
    const rows=accountScope().map(login=>{
      const tr=node('tr'),account=linked(login.id),job=data.jobs[account?.id],state=account?.activity||{},active=M.active.has(job?.state)||data.diagnostic_account_ids?.includes(account?.id);
      const status=node('td');
      if(login.status!=='active')status.append(badge('需要重新登录','orange'));
      else if(active)status.append(badge(data.diagnostic_account_ids?.includes(account?.id)?'预热 / 测试中':M.labels[job.state],'blue'));
      else if(job?.state==='failed'&&job.failure_code==='DEVICE_AUTH_FAILED')status.append(badge('设备认证未完成','orange'));
      else if(state.state_label)status.append(badge(state.state_label,state.prize?'green':'blue'));
      else status.append(badge('待周三准备','blue'));
      if(state.server_time)status.append(node('small','','最近查询 '+time(state.server_time)));
      const plan=node('td');
      if(data.plan_mode){
        const count=activePlans?.filter(item=>item.account_ids.includes(login.id)).length;
        if(login.status!=='active')plan.append(badge('登录无效，跳过','orange'));
        else if(!count)plan.append(badge(activePlans?'未选入计划':'待核对计划'));
        else plan.append(badge(`${count} 个计划的候选号码`,'blue'),node('small','','仅本场预热通过后参与'));
      }else{
        plan.append(login.status==='active'?badge(job&&skipped(job)?'本周已停止':'自动参与',job&&skipped(job)?'':'green'):badge('待恢复登录','orange'));
        if(job?.next_run_at)plan.append(node('small','',time(job.next_run_at)));else if(login.status==='active')plan.append(node('small','',weeklyPlan()));
      }
      const result=resultCell(data.plan_mode?null:job,account?.error||(login.status!=='active'?'请在账号管理恢复登录。':data.plan_mode?'详见执行批次':'等待程序执行。'));
      const actions=node('td'),wrap=node('div','wed-row-actions');
      if(login.status==='active'){
        const read=button('查询资格',()=>queryAccount(login.id,true),'secondary'),view=button('查看奖品',()=>choose(login.id,true));read.disabled=view.disabled=busy.has(login.id)||active;wrap.append(read,view);
      }else{const relogin=button('重新登录',()=>{},'secondary');relogin.dataset.accountWindow='';relogin.dataset.accountRelogin=login.id;wrap.append(relogin);}
      if(job)wrap.append(button(data.plan_mode?'历史任务':'领取记录',()=>details(account.id)));
      actions.append(wrap);tr.append(accountCell(login),status,plan,result,actions);return tr;
    });
    if(rows.length)$('wed-status-rows').replaceChildren(...rows);else empty('wed-status-rows',5,'暂无账号，请先在账号中心登录。');
    renderPrizes();
    renderDiagnostics();
  }
  function renderDiagnostics(){
    const batches=[...(data.diagnostics||[])].reverse().map(batch=>{
      const section=node('details','wed-diagnostic'),summary=node('summary');
      const outcomes=Object.values(batch.results||{}),done=outcomes.filter(outcome=>!M.active.has(outcome.state)).length;
      summary.textContent=`${batch.mode==='test'?'一键测试':'一键预热'} · ${time(batch.start_at)} · ${done}/${outcomes.length} · ${batch.state==='interrupted'?'服务重启，未补发':batch.state==='completed'?(batch.notified?'结果已进入推送队列':'等待推送入队'):'执行中'}`;
      section.append(summary);
      for(const outcome of outcomes){
        const article=node('article','wed-history');
        article.append(node('strong','',outcome.phone_masked),node('p','',`${outcome.submissions||0} 次 · ${outcome.message||'等待预热'}`),node('p','',`发送 ${time(outcome.last_sent_at)} · 接收 ${time(outcome.last_received_at)}`));
        const history=node('details'),label=node('summary','','完整日志');history.append(label);
        for(const record of outcome.history||[])history.append(node('p','',`${time(record.time)} ${record.message}`));
        article.append(history);section.append(article);
      }
      return section;
    });
    $('wed-diagnostics').replaceChildren(...(batches.length?batches:[node('p','wed-note','暂无预热或测试记录')]));
  }
  async function startDiagnostic(mode){
    const ids=weeklyClaimAccounts();if(mutation||!ids.length||(data.plan_mode&&mode==='test'))return;
    mutation=true;renderActivity();
    try{const batch=await api('/api/schedules/'+mode,{account_ids:ids});await refresh();window.panelMessage(mode==='test'?`测试已安排：${time(batch.start_at)} 开始，每号最多提交一次；完成后推送结果。`:'预热已启动，完成后推送账号状态。','success');}
    catch(error){window.panelMessage(error.message,'error');}
    finally{mutation=false;renderActivity();}
  }
  async function runWeeklyClaims(){
    const ids=weeklyClaimAccounts();
    if(data.plan_mode||mutation||!ids.length)return;
    mutation=true;
    renderActivity();
    try{
      const result=await api('/api/schedules/run-now',{account_ids:ids});
      const messages=[result.started.length?`已启动 ${result.started.length} 个账号的抢券任务`:'本场暂无可启动的抢券任务'];
      for(const item of result.skipped){
        const account=data.accounts.find(account=>account.id===item.account_id);
        messages.push(`${account?.name||'账号'} ${item.message}`);
      }
      await refresh();
      if(result.skipped.length>1)messages.splice(2,Infinity,`另有 ${result.skipped.length-1} 个账号跳过`);
      window.panelMessage(messages.join('，'),result.skipped.length?'warning':'success');
    }catch(error){window.panelMessage(error.message,'error');}
    finally{mutation=false;renderActivity();}
  }
  function renderPrizes(){
    const owner=data.logins.find(a=>a.id===selectedLogin),value=prizes.get(selectedLogin);$('wed-prize-owner').textContent=owner?(owner.name||owner.phone_masked)+' · '+owner.phone_masked:'选择账号后查看官方奖品记录';$('wed-prize-count').textContent=value?.items?.length?'· '+value.items.length+' 件':'';
    if(!owner){empty('wed-prizes',3,'点击账号或“查看奖品”，查看该账号已领取的奖品。');return;}
    if(!value?.items?.length){empty('wed-prizes',3,value?.message||(owner.status==='active'?'该账号暂无奖品记录。':'恢复账号登录后可查看奖品。'));return;}
    $('wed-prizes').replaceChildren(...value.items.map(p=>{const tr=node('tr'),name=node('td');name.append(node('strong','',prizeTitle(p)));if(p.subTitle)name.append(node('small','',p.subTitle));const status=node('td');status.append(badge(prizeLabels[p.sendStatus]||'已记录',p.sendStatus==='EXPIRED'?'':'green'));tr.append(name,node('td','',p.getTime||'—'),status);return tr;}));
  }
  function updateSelection(){const ids=shown.filter(stoppable).map(r=>r.id);selection=new Set([...selection].filter(id=>ids.includes(id)));$('wed-select-all').checked=ids.length>0&&ids.every(id=>selection.has(id));$('wed-select-all').indeterminate=selection.size>0&&!$('wed-select-all').checked;$('wed-select-all').disabled=!ids.length||mutation;$('wed-selected-count').textContent=`已选 ${selection.size} 项`;$('wed-stop-selected').disabled=!selection.size||mutation;}
  function renderTasks(){
    const rows=taskRows().filter(r=>!selectedLogin||r.account.login_id===selectedLogin);
    $('wed-task-label').textContent=data.plan_mode?'历史任务':'领取任务';
    $('wed-legacy-controls').hidden=!!data.plan_mode;
    if(data.plan_mode)$('wed-tasks').dataset.archive='';
    else delete $('wed-tasks').dataset.archive;
    $('wed-task-count').textContent=rows.length;
    shown=M.visible(rows,filter,$('wed-task-search').value,'next');
    document.querySelectorAll('[data-wed-filter]').forEach(b=>{b.hidden=data.plan_mode&&['running','scheduled','attention'].includes(b.dataset.wedFilter);const active=b.dataset.wedFilter===filter;b.classList.toggle('selected',active);b.setAttribute('aria-pressed',String(active));});
    const elements=shown.map(r=>{const {job,account}=r,tr=node('tr'),select=node('td'),check=node('input');check.type='checkbox';check.checked=selection.has(r.id);check.disabled=!stoppable(r)||mutation;check.setAttribute('aria-label',`选择 ${account.name} 的任务`);check.addEventListener('change',()=>{check.checked?selection.add(r.id):selection.delete(r.id);updateSelection();});select.append(check);
      const login=data.logins.find(a=>a.id===account.login_id),status=node('td'),label=r.status==='已预约'&&!account.activity?.server_time?`等待${data.prepare_time||'07:50'}预热`:r.status;
      status.append(badge(label,r.group==='attention'?'orange':r.group==='running'?'blue':skipped(job)?'':'green'));if(job.state==='success')status.append(node('small','','上场领取成功'));
      const plan=node('td');plan.append(node('span','',time(data.plan_mode?job.run_at:job.next_run_at||job.run_at)),node('small','',data.plan_mode?'原固定任务':skipped(job)?'下周自动恢复':'每周三自动执行'));
      const progress=node('td'),bar=node('progress','wed-progress');
      if(data.plan_mode){
        progress.append(node('strong','',`已提交 ${job.submissions||0} 次`));
      }else if(job.until_coupon){
        progress.append(node('strong','',`已提交 ${job.submissions||0} / 20 次`),node('small','','最快间隔 200ms · 获券或窗口结束即停'));
      }else{
        bar.max=job.max_attempts;bar.value=job.submissions||0;
        bar.setAttribute('aria-label',`领取提交 ${bar.value} 次，上限 ${bar.max} 次`);
        progress.append(node('strong','',`${bar.value} / ${bar.max} 次提交`),bar,node('small','',`检查 ${job.attempts||0} 轮`));
      }
      const result=resultCell(job,data.plan_mode?'暂无结果':'等待周三自动执行');result.append(node('small','','更新 '+time(job.updated_at)));
      const actions=node('td'),wrap=node('div','wed-row-actions');wrap.append(button('记录',()=>details(r.id),'secondary'));if(stoppable(r)){const stop=button('停止本周',()=>openStop([r.id]));stop.disabled=mutation;wrap.append(stop);}if(login.status!=='active'){const relogin=button('重新登录',()=>{});relogin.dataset.accountWindow='';relogin.dataset.accountRelogin=login.id;wrap.append(relogin);}actions.append(wrap);tr.append(select,accountCell(login),status,plan,progress,result,actions);return tr;});
    if(elements.length)$('wed-task-rows').replaceChildren(...elements);else empty('wed-task-rows',7,data.plan_mode?'暂无历史任务。当前计划记录请查看“执行批次”。':'当前筛选下没有任务。');updateSelection();
  }
  function render(){renderAccounts();renderActivity();renderTasks();renderCheckin();for(const name of ['activity','checkin','tasks','plans','runs']){$('wed-tab-'+name).setAttribute('aria-selected',String(tab===name));$('wed-'+name).hidden=tab!==name;}$('wed-sync').textContent='北京时间 · 最近同步 '+time(data.server_time);}
  async function refresh(){if(loading)return;loading=true;try{data=await api('/api/accounts');loaded=true;
    if(data.warning&&data.warning!==lastWarning)window.panelMessage(data.warning,'warning');
    lastWarning=data.warning;lastRefreshError='';
    if(data.plan_mode)window.dispatchEvent(new CustomEvent('wed-plan-logins',{detail:data.plan_logins??data.logins}));
    if(selectedLogin&&!data.logins.some(a=>a.id===selectedLogin))selectedLogin='';render();if(!queryHandled){queryHandled=true;const p=new URLSearchParams(location.search),id=p.get('detail')||p.get('edit');if(id&&data.jobs[id])details(id);if(tab==='checkin')void runCheckins(accountScope());}}catch(error){if(error.message!==lastRefreshError)window.panelMessage(error.message,'error');lastRefreshError=error.message;if(!loaded)empty('wed-status-rows',5,'暂时无法读取，请点击刷新重试。');}finally{loading=false;}}
  function choose(id,force=false){selectedLogin=id;render();if(tab==='checkin'){if(id)void runCheckins(accountScope());return;}if(id&&data.logins.find(a=>a.id===id)?.status==='active'&&(!prizes.has(id)||force))queryAccount(id,false);}
  async function queryAccount(loginId,withStatus){
    if(busy.has(loginId))return;busy.add(loginId);if(!withStatus){prizes.set(loginId,{message:'正在查询官方奖品…'});renderPrizes();}renderActivity();
    try{let account=linked(loginId),id=account?.id;if(!account?.authenticated){const attached=await api('/api/login/attach',{login_id:loginId,...(id?{account_id:id}:{})});id=attached.account_id;}
      if(withStatus)await api('/api/refresh',{account_id:id});const result=await api('/api/prizes?account_id='+encodeURIComponent(id));prizes.set(loginId,{items:result.prizes});await refresh();
    }catch(error){prizes.delete(loginId);window.panelMessage(error.message,'error');}finally{busy.delete(loginId);renderActivity();}
  }
  function details(id){const job=data.jobs[id],account=data.accounts.find(a=>a.id===id);$('wed-detail-title').textContent=(account?.name||'账号')+' · 领取记录';$('wed-detail-summary').textContent=`${data.plan_mode?time(job.run_at):weeklyPlan()} · 已提交 ${job.submissions||0} 次 / 上限 ${job.max_attempts} 次`;
    const records=[...(job.history||[])].reverse();$('wed-detail-history').replaceChildren(...(records.length?records.map(e=>{const item=node('article','wed-history');item.append(node('time','',time(e.time)),node('p','',e.message));return item;}):[node('p','wed-note',job.message||'尚未开始执行。')]));$('wed-detail').showModal();}
  function openStop(ids){stopping=ids;$('wed-stop-description').textContent=`停止所选 ${ids.length} 个账号本周的领取任务？`;$('wed-stop').showModal();}
  $('wed-refresh').addEventListener('click',()=>tab==='checkin'?runCheckins(accountScope()):refresh());for(const name of ['activity','checkin','tasks','plans','runs'])$('wed-tab-'+name).addEventListener('click',()=>{tab=name;const url=new URL(location.href);name!=='activity'?url.searchParams.set('tab',name):url.searchParams.delete('tab');history.replaceState(null,'',url);render();if(name==='checkin')void runCheckins(accountScope());});
  document.querySelectorAll('[data-wed-filter]').forEach(b=>b.addEventListener('click',()=>{filter=b.dataset.wedFilter;selection.clear();renderTasks();}));$('wed-task-search').addEventListener('input',()=>{selection.clear();renderTasks();});
  $('wed-select-all').addEventListener('change',()=>{for(const r of shown.filter(stoppable))$('wed-select-all').checked?selection.add(r.id):selection.delete(r.id);renderTasks();});$('wed-stop-selected').addEventListener('click',()=>openStop([...selection]));
  $('wed-stop-form').addEventListener('submit',async e=>{e.preventDefault();if(mutation)return;mutation=true;$('wed-stop-confirm').disabled=true;try{await api('/api/schedules/cancel',{account_ids:stopping});selection.clear();$('wed-stop').close();window.panelMessage('已停止本周的后续请求，下周三会自动恢复。','success');await refresh();}catch(error){window.panelMessage(error.message,'error');}finally{mutation=false;$('wed-stop-confirm').disabled=false;renderTasks();}});
  document.querySelectorAll('[data-wed-close]').forEach(b=>b.addEventListener('click',()=>{if(!mutation)b.closest('dialog').close();}));$('wed-stop').addEventListener('cancel',e=>{if(mutation)e.preventDefault();});
  $('wed-claim-now').addEventListener('click',runWeeklyClaims);
  $('wed-warmup').addEventListener('click',()=>startDiagnostic('warmup'));
  $('wed-test-plan').addEventListener('change',renderActivity);
  $('wed-test').addEventListener('click',()=>{
    if(!data.plan_mode)return startDiagnostic('test');
    if(!mutation)window.dispatchEvent(new CustomEvent('wed-plan-test',{detail:$('wed-test-plan').value}));
  });
  $('wed-checkin-sign').addEventListener('click',()=>runCheckins(accountScope(),true));
  $('wed-checkin-refresh').addEventListener('click',()=>runCheckins(accountScope()));
  $('wed-checkin-invite-close').addEventListener('click',()=>$('wed-checkin-invite').close());
  async function copyCheckinInvite(input,label){
    const request=inviteRequest;
    try{
      if(navigator.clipboard?.writeText)await navigator.clipboard.writeText(input.value);
      else{
        input.focus();input.select();
        if(!document.execCommand('copy')){
          window.panelMessage(`${label}已选中，请手动复制。`,'info');
          return;
        }
      }
      if(request===inviteRequest)window.panelMessage(`邀请${label}已复制。`,'success');
    }catch{
      if(request!==inviteRequest||!$('wed-checkin-invite').open)return;
      input.focus();input.select();window.panelMessage(`${label}已选中，请手动复制。`,'info');
    }
  }
  $('wed-checkin-invite-copy').addEventListener('click',()=>copyCheckinInvite($('wed-checkin-invite-url'),'链接'));
  $('wed-checkin-command-copy').addEventListener('click',()=>copyCheckinInvite($('wed-checkin-invite-command'),'口令'));
  $('wed-checkin-settings').addEventListener('click',()=>{const settings=data.checkin.settings;$('wed-checkin-enabled').checked=settings.enabled;$('wed-checkin-time').value=settings.time;$('wed-checkin-config').showModal();});
  $('wed-checkin-config-form').addEventListener('submit',async e=>{e.preventDefault();if(mutation)return;mutation=true;try{await api('/api/checkin/settings',{enabled:$('wed-checkin-enabled').checked,time:$('wed-checkin-time').value});$('wed-checkin-config').close();window.panelMessage('连续打卡设置已保存。','success');await refresh();}catch(error){window.panelMessage(error.message,'error');}finally{mutation=false;}});
  window.addEventListener('accounts-changed',refresh);window.addEventListener('focus',refresh);refresh();setInterval(()=>{if(!document.hidden&&!mutation)refresh();},4000);
})();
