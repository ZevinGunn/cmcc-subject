import { Button } from 'antd'
import PanelMessage from '../components/PanelMessage'
import { Link } from 'react-router-dom'
import { requestApiData } from '../lib/api'
import { usePanelRead } from '../lib/usePanelRead'

type Report = {
  observation: { at:number|null; origin:boolean|null; edge:boolean|null; connections:number|null; directAt:number|null; direct:boolean|null; appAt:number|null; localProxy:boolean|null }
  database:boolean; checkedAt:number; scheduler:{ started:boolean; lastTick:number|null }
  serverStartedAt:string; release:{revision:string; builtAt:string}|null
}
const read = (signal:AbortSignal) => requestApiData<Report>('/api/admin/panel-health',{signal,cache:'no-store'})
const time = (t?:number|string|null) => t ? new Date(t).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false}) : '暂无近期样本'

export default function PanelHealth() {
  const {data,failed,retry}=usePanelRead(read)
  const obs=data?.observation
  const tick=data?.scheduler.lastTick
  const entries=[
    ['本地接口', data? '已响应':'待确认', data?.checkedAt],
    ['数据库', data ? data.database?'查询正常':'查询失败':'待确认', data?.checkedAt],
    ['任务调度', data ? data.scheduler.started && tick && data.checkedAt-tick<90000?'心跳正常':'请检查调度':'待确认',tick],
    ['本机回源', obs?.origin==null?'待确认':obs.origin?'可达':'异常',obs?.at],
    ['公网入口 · 本机探测',obs?.edge==null?'待确认':obs.edge?'可达':'异常',obs?.at],
    ['主隧道备份',obs?.connections==null?'待确认':obs.connections+' 条连接',obs?.at],
    ['公网隧道出口',obs?.direct==null?'待确认':obs.direct?'直连':'需检查路由',obs?.directAt],
    ['面板进程代理采样',obs?.localProxy==null?'待确认':obs.localProxy?'观察到代理连接':'未观察到代理连接',obs?.appAt],
    ['外部运营商网络','尚无独立探测',null]
  ] as const
  return <div className="panel-page-stack">
    <PanelMessage type="warning" text={failed ? (data ? '读取失败，以下为上次结果' : '服务状态不可用') : undefined} />
    <section aria-busy={!data && !failed} className="panel-surface hub-box">
      <header>
        <h2>运行状态{failed && data && ' · 上次结果'}</h2>
        {failed && <Button onClick={retry}>重试</Button>}
        <a href="https://project.1008086.xyz/home" target="_blank" rel="noreferrer">服务巡检与恢复记录 ↗</a>
      </header>
      <p>版本 {data ? data.release?.revision ?? '待确认' : '—'} · 构建 {data ? time(data.release?.builtAt) : '—'} · 本次启动 {data ? time(data.serverStartedAt) : '—'}</p>
      <div className="health-grid">{entries.map(([name,state,at])=><div key={name}><span>{name}</span><strong>{data ? state : '—'}</strong><small>{data ? time(at) : '—'}</small></div>)}</div>
      <p>时间为北京时间。网络采样超过 20 分钟显示待确认。本机访问结果仅代表当前网络。</p>
      <Link to="/v2/audit">查看操作日志</Link>
    </section>
  </div>
}
