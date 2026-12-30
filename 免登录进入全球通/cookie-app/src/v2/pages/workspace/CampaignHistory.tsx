import PanelMessage from '../../components/PanelMessage'
import { useEffect, useState } from 'react'
import { Input, Select, Pagination, DatePicker } from 'antd'
import { Link } from 'react-router-dom'
import { workspaceRequest as request } from '../../lib/workspaceApi'
import { usePanelControls } from '../../components/PanelProvider'
import { stamp, states, type BurstTask, type BurstReply, type CampaignRun, type Notification, type Plan, type Snapshot } from '../../lib/campaign'

const button = 'inline-flex min-h-10 items-center rounded-md border border-zinc-300 px-3 text-sm text-zinc-700 disabled:opacity-45'
const short = (value?: string) => Array.from(value || '暂无回复').slice(0, 30).join('')

function runStatus(run: CampaignRun) {
  if (run.kind === 'campaign' && run.stoppedCount && run.successCount &&
      run.stoppedCount + run.successCount === run.accountCount) {
    return `收到回复 ${run.successCount} · 已停止 ${run.stoppedCount}`
  }
  return states[run.state] || run.state
}

function ReplyLog({ task, name }: { task: BurstTask; name: (id: string) => string }) {
  return <div className="space-y-2 border-l-2 border-zinc-200 pl-3 text-xs">
    <div className="flex flex-wrap items-center justify-between gap-2"><span className="font-medium">{name(task.accountId)} · {task.excludedAtWarmup ? '预热跳过，未发送' : states[task.state] || task.state}{task.testVerdict && " · 口令" + task.testVerdict}</span><span>{task.completedCount}/{task.burstCount} 次</span></div>
    <p className="text-zinc-500">计划 {stamp(task.dueAt || task.lastScheduledAt)} · 完成 {stamp(task.lastFinishedAt)}</p>
    {task.lastResult && <p className="break-words text-zinc-700">{task.lastResult}</p>}
    {(task.burstResults || []).map(reply => <div key={reply.number} className="space-y-1 border-t border-zinc-100 pt-2">
      <div className="flex flex-wrap justify-between gap-2"><span>第 {reply.number} 次 · {states[reply.state] || reply.state}</span>{reply.conversationId && <Link className="text-blue-700 underline" to={conversationUrl(task.accountId,reply.conversationId)}>完整回复</Link>}</div>
      <p className="break-words text-zinc-500">发送 {stamp(reply.sentAt)} · 响应 {stamp(reply.state === 'completed' ? reply.finishedAt : reply.firstReplyAt)}</p>
      <p className="break-words leading-5 text-zinc-700">{ReplyLogText(reply)}</p>
    </div>)}
  </div>
}
function ReplyLogText(reply: BurstReply) { return short(reply.output || reply.error) }

function conversationUrl(account: string, conversation: string) {
  const params = new URLSearchParams(window.location.search)
  const publicLinkId = params.get('publicLinkId') || params.get('link')
  return '/v2/workspace/lingxi?' + new URLSearchParams({account, conversation, ...(publicLinkId ? { publicLinkId } : {})})
}
type Page = { tasks?: BurstTask[]; runs?: CampaignRun[]; notifications?: Notification[]; run?: CampaignRun; nextCursor?: string | null }
type Result = { path: string; page?: Page; loading?: boolean; error?: string }
type Name = (id: string) => string

function useHistoryPage(path: string, revision: number) {
  const [result, setResult] = useState<Result>({path:''})
  const [cursor, setCursor] = useState({path:'', value:''})
  const [retry, setRetry] = useState(0)
  const { isLive, refreshVersion } = usePanelControls()
  const [tick, setTick] = useState(0)
  const data = result.path === path ? result.page : undefined
  const token = cursor.path === path ? cursor.value : ''
  const running = Boolean(data && (data.tasks?.some(row => ['scheduled','running'].includes(row.state)) ||
    data.runs?.some(row => ['scheduled','running'].includes(row.state)) ||
    data.notifications?.some(row => ['pending','submitting'].includes(row.state)) ||
    data.run && ['running','scheduled'].includes(data.run.state)))
  useEffect(() => {
    if (!path || !isLive || token || !running || result.loading) return
    const timer = window.setInterval(() => { if (!document.hidden) setTick(v => v + 1) }, 5000)
    return () => window.clearInterval(timer)
  }, [path, isLive, token, running, result.loading])
  useEffect(() => {
    if (!path) return
    const controller = new AbortController()
    setResult(prev => ({ path, loading: true, page: prev.path === path ? prev.page : undefined }))
    queueMicrotask(() => {
      if (controller.signal.aborted) return
      void request<Page>('/lingxi/campaign?' + path + (token ? '&cursor=' + encodeURIComponent(token) : ''), 'GET', undefined, controller.signal)
      .then(page => {
        if (controller.signal.aborted) return
        setResult(prev => {
          if (!token || !prev.page || prev.path !== path) return { path, page }
          const append = <T extends { id: string }>(old: T[] = [], items: T[] = []) =>
            [...new Map([...old, ...items].map(row => [row.id, row])).values()]
          return { path, page: { ...page, tasks: append(prev.page.tasks, page.tasks),
            notifications: append(prev.page.notifications, page.notifications), runs: append(prev.page.runs, page.runs) } }
        })
      }).catch(error => {
        if (!controller.signal.aborted) setResult(prev => ({ path, page: prev.page, error: error.message || '读取失败' }))
      })
    })
    return () => controller.abort()
  }, [path, token, revision, refreshVersion, retry, tick])
  useEffect(() => { setCursor({path, value:''}) }, [path, refreshVersion, revision])
  return {
    data, feedback: !path ? null : result.error && result.path === path
      ? <><PanelMessage type="error" text={result.error} /><button className={button} onClick={() => setRetry(v=>v+1)}>重试</button></>
      : !data ? <p role="status" className="sr-only">正在读取记录…</p> : null,
    more: (label: string) => data?.nextCursor && <button className={button} disabled={result.loading}
      onClick={() => setCursor({path, value:data.nextCursor!})}>{result.loading ? '正在读取…' : label}</button>,
  }
}

function TaskHistory({task, name, query, revision}: {task:BurstTask;name:Name;query:string;revision:number}) {
  const page = useHistoryPage('view=history&accountId=' + encodeURIComponent(task.accountId) + query, revision)
  return <div className="space-y-4 border-t border-zinc-100 pt-3">{page.feedback}
    {page.data?.tasks?.map(row=><ReplyLog key={row.id} task={row} name={name}/>)}
    {page.more('加载更早记录')}</div>
}

function RunDetail({run, name, revision}: {run:CampaignRun;name:Name;revision:number}) {
  const page = useHistoryPage(new URLSearchParams({view:'run', kind:run.kind, runId:run.id}).toString(), revision)
  const detail = page.data?.run
  return <div className="mt-3 space-y-4">{page.feedback}
    {detail?.testSummary && <p>{detail.testSummary}</p>}
    {!!detail?.missingCount && <p className="text-xs text-amber-700">{detail.missingCount} 条明细尚不可用，结果待核对</p>}
    {detail?.tasks.map(task=><ReplyLog key={task.id} task={task} name={name}/>)}</div>
}

function Notifications({snapshot, paged, revision}: {snapshot:Snapshot | null;paged:boolean;revision:number}) {
  const [day,setDay] = useState(''), [state,setState] = useState('')
  const page = useHistoryPage(snapshot && paged ? new URLSearchParams({view:'notifications', day, state, limit:'20'}).toString() : '', revision)
  const items: Notification[] = (paged ? page.data?.notifications : snapshot?.notifications) || []
  return <section className="space-y-2" aria-label="推送记录"><h3 className="text-sm font-semibold">推送记录</h3>
    {paged && <div className="flex flex-wrap gap-2">
      <DatePicker aria-label="推送日期" placeholder="推送日期（北京）" onChange={v=>setDay(v?.format('YYYY-MM-DD') || '')} inputReadOnly />
      <Select aria-label="推送状态" value={state} onChange={setState} options={[{value:'',label:'全部状态'}, ...['pending','submitting','submitted','failed'].map(value=>({value,label:states[value]}))]} />
    </div>}
    {page.feedback}
    {snapshot && !items.length && !page.feedback && <p className="text-xs text-zinc-500">暂无推送记录</p>}
    {items.map(notification => <div key={notification.id} className="flex flex-wrap justify-between gap-2 border-b py-3 text-xs">
      <span>{notification.title} · {states[notification.state] || notification.state}{notification.deliveryMessage ? ' · ' + notification.deliveryMessage : ''}</span>
      <span>{stamp(notification.updatedAt)}</span></div>)}
    {page.more('加载更多推送记录')}
  </section>
}

type Props = {view: 'records' | 'notifications'; name: Name; snapshot:Snapshot | null; plans:Plan[]; paged:boolean
  busy:boolean; revision:number; initialPlan:string; stop:(id:string)=>void}

export default function CampaignHistory(props:Props) {
  if (props.view === 'notifications') return <Notifications {...props}/>
  return <Records {...props}/>
}

function Records({snapshot,name,plans,paged,busy,revision,initialPlan,stop}:Props) {
  const [recordSearch,setRecordSearch] = useState(''), [recordState,setRecordState] = useState('all')
  const [recordPage,setRecordPage] = useState(1), [runLimit,setRunLimit] = useState(5)
  const [day,setDay] = useState(''), [planId,setPlanId] = useState(initialPlan), [kind,setKind] = useState('')
  const [expandedAccounts,setExpandedAccounts] = useState<string[]>([]), [expandedRuns,setExpandedRuns] = useState<string[]>([])
  const flip = (rows:string[], id:string) => rows.includes(id) ? rows.filter(r=>r!==id) : [...rows,id]
  const query = '&' + new URLSearchParams({day, planId}).toString()
  const latest = useHistoryPage(snapshot && paged ? 'view=latest' + query + (recordState==='all' ? '' : '&state='+recordState) : '',revision)
  const batches = useHistoryPage(snapshot && paged ? 'view=runs&limit=5&kind=' + kind + query : '',revision)
  const runs = paged ? batches.data?.runs || [] : snapshot?.runs || []
  const historyByAccount = new Map<string,BurstTask[]>()
  const time = (t:BurstTask) => Date.parse(t.lastFinishedAt || t.lastScheduledAt || t.dueAt || t.updatedAt || '') || 0
  const rows = paged ? latest.data?.tasks || [] : [...(snapshot?.tasks || [])].sort((a,b)=>time(b)-time(a))
  for (const task of rows) {
    const history = historyByAccount.get(task.accountId)
    if (history) history.push(task)
    else historyByAccount.set(task.accountId,[task])
  }
  const latestTasks = Array.from(historyByAccount.values(),tasks=>tasks[0])
  const filteredTasks = latestTasks.filter(task => name(task.accountId).includes(recordSearch.trim()) && (recordState === 'all' || task.state === recordState))
  const safePage = Math.max(1, Math.min(recordPage, Math.ceil(filteredTasks.length / 10)))
  const pageTasks = filteredTasks.slice((safePage - 1) * 10, safePage * 10)
  return <>
    {paged && <div className="flex flex-wrap gap-2">
      <DatePicker aria-label="执行日期" placeholder="执行日期（北京）" onChange={v=>{setDay(v?.format('YYYY-MM-DD') || '');setRecordPage(1)}} inputReadOnly />
      <Select aria-label="筛选计划" value={planId} style={{minWidth:150,maxWidth:'100%'}} onChange={v=>{setPlanId(v);setRecordPage(1)}}
        options={[{value:'',label:'全部计划'},...plans.map(plan=>({value:plan.planId,label:plan.settings.name||'默认计划'}))]} />
    </div>}
    <section className="space-y-3" aria-label="任务执行记录"><h3 className="text-sm font-semibold">最新记录</h3>
      <div className="campaign-record-toolbar">
        <Input aria-label="搜索执行号码" placeholder="搜索手机号前三位或后四位" allowClear value={recordSearch} onChange={event=>{setRecordSearch(event.target.value);setRecordPage(1)}} />
        <Select aria-label="执行结果筛选" value={recordState} onChange={value=>{setRecordState(value);setRecordPage(1)}} options={[{value:'all',label:'全部结果'}, ...['completed','failed','unknown','scheduled','running','stopped','missed'].map(value=>({value,label:states[value]}))]}/>
      </div>
      {latest.feedback}
      {!!latestTasks.length && !filteredTasks.length && <p>没有匹配的记录</p>}
      {snapshot && !latestTasks.length && !latest.feedback && <p className="py-4 text-sm text-zinc-500">暂无口令任务记录</p>}
      <div className="divide-y divide-zinc-200">{pageTasks.map(task=>{
        const history = historyByAccount.get(task.accountId) || []
        const open = expandedAccounts.includes(task.accountId)
        return <article key={task.id} className="space-y-3 py-4">
          {!open || !paged ? <ReplyLog task={task} name={name}/> : <strong>{name(task.accountId)}</strong>}
          {['scheduled','running'].includes(task.state) && <button className={button} disabled={busy} onClick={()=>stop(task.id)}>停止本轮</button>}
          {(paged || history.length>1) && <button className="min-h-10 text-xs text-blue-700" aria-expanded={open}
            onClick={()=>setExpandedAccounts(flip(expandedAccounts,task.accountId))}>{open?'收起历史记录':paged?'查看历史记录':'历史记录（'+history.length+'）'}</button>}
          {open && (paged ? <TaskHistory name={name} task={task} query={query} revision={revision}/> :
            <div className="space-y-4">{history.slice(1).map(row=><ReplyLog key={row.id} task={row} name={name}/>)}</div>)}
        </article>
      })}</div>
      {snapshot && !latest.feedback && <Pagination aria-label="执行记录分页" current={safePage} pageSize={10} total={filteredTasks.length} showSizeChanger={false} onChange={setRecordPage} showTotal={total=>'共 '+total+' 个号码'}/>}
    </section>
    <section className="space-y-3 border-t border-zinc-200 pt-4" aria-label="任务批次日志">
      <div className="flex flex-wrap items-center justify-between gap-2"><h3 className="text-sm font-semibold">本次任务日志</h3>
        {paged && <Select aria-label="批次类型" value={kind} onChange={setKind} options={[{value:'',label:'全部批次'},{value:'campaign',label:'正式计划'},{value:'test',label:'一键测试'},{value:'prize-query',label:'奖品查询'}]} />}
      </div>
      {batches.feedback}
      {snapshot && !runs.length && !batches.feedback && <p className="text-xs text-zinc-500">暂无批次日志</p>}
      {(paged ? runs : runs.slice(0,runLimit)).map(run=>{
        const open = expandedRuns.includes(run.id)
        return <div key={run.id} className="border-b border-zinc-100 py-3 last:border-0">
          <div className="flex flex-wrap items-center justify-between gap-2"><div>
            <div className="text-sm font-medium">{run.title}{run.planName ? ' · '+run.planName : ''}</div>
            {run.testSummary && <p className="text-xs text-zinc-600">{run.testSummary}</p>}
            <div className="mt-1 text-xs text-zinc-500">{stamp(run.scheduledAt)} · {runStatus(run)} · {run.accountCount ?? run.tasks?.length} 个号码</div></div>
            <button className={button} aria-expanded={open} onClick={()=>setExpandedRuns(flip(expandedRuns,run.id))}>{open?'收起完整日志':'查看本次完整日志'}</button></div>
          {open && (paged?<RunDetail run={run} name={name} revision={revision}/>:
            <div className="mt-3 space-y-4">{run.tasks.map(task=><ReplyLog key={task.id} task={task} name={name}/>)}</div>)}
        </div>
      })}
      {paged ? batches.more('加载更多批次') : runs.length>runLimit && <button className={button} onClick={()=>setRunLimit(n=>n+5)}>加载更多批次</button>}
    </section>
  </>
}
