import { useEffect, useState } from 'react'
import { useLocation } from 'react-router-dom'
import { ChevronDown, Network, RefreshCw } from 'lucide-react'
import type { ActivityConnection, ActivityEgress, ActivityService } from '../../../shared/activityEgress'
import { requestApiData } from '../lib/api'
import { useActivityTarget } from '../lib/activityLedger'
import { ACTIVITIES, CHAT, panelEntryForPath } from '../lib/panelNavigation'
import { usePanelRead } from '../lib/usePanelRead'

const services: Record<ActivityService, string> = {
  workspace: '灵犀工作台', modules: '活动模块', activities: '活动工作台', app: '面板服务',
}
const readEgress = (signal: AbortSignal) =>
  requestApiData<ActivityEgress>('/api/admin/activity-egress', { signal, cache: 'no-store' })

function pageService(pathname: string, search: string, isModule: boolean): ActivityService | null {
  const current = panelEntryForPath(pathname, search)
  const root = current?.parent ?? current?.href
  if (current?.href === '/v2/workspace/commands') return 'workspace'
  if (current?.href === '/v2/modules/lingxi-welfare') return 'modules'
  if (isModule) return 'modules'
  if (root === CHAT) return 'workspace'
  if (root !== ACTIVITIES && !pathname.startsWith('/v2/activities/')) return null
  return pathname.startsWith('/v2/activities/') || current?.href === '/v2/workspace/activities' ? 'activities' : 'app'
}

const lifetime = 5 * 60_000
function recent(at: string, now: number) {
  const age = now - Date.parse(at)
  return age >= -10_000 && age < lifetime
}
function stamp(at: string) {
  return new Date(at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })
}

function routeState(data: ActivityEgress | null, connection: ActivityConnection | undefined, failed: boolean, now: number) {
  if (failed) return { text: '读取失败', tone: 'warning' }
  if (!data) return { text: '正在核对', tone: 'neutral' }
  if (!recent(data.checkedAt, now)) return { text: '探测已过期', tone: 'warning' }
  if (!data.device || !data.localAddress) return { text: '未确认物理网卡', tone: 'warning' }
  if (!connection) return { text: '暂无连接记录', tone: 'neutral' }
  if (!recent(connection.connectedAt, now)) return { text: '连接记录已过期', tone: 'warning' }
  if (connection.device !== data.device || connection.localAddress !== data.localAddress) {
    return { text: '连接来源不匹配', tone: 'danger' }
  }
  if (!data.publicAddress) return { text: '公网出口待确认', tone: 'warning' }
  return { text: '近期来源匹配', tone: 'matched' }
}

function ConnectionPanel({ service }: { service: ActivityService }) {
  const { data, failed, retry, loading } = usePanelRead(readEgress)
  const [open, setOpen] = useState(false)
  // 暂停网络轮询时也要让已有样本按时失效。
  const [, tick] = useState(0)
  useEffect(() => {
    if (!data) return
    const deadlines = [data.checkedAt, ...data.connections.map(c => c.connectedAt)]
    const timers = deadlines.map(at => Date.parse(at) + lifetime - Date.now()).filter(ms => ms > 0 && ms <= lifetime + 10_000)
      .map(ms => window.setTimeout(() => tick(n => n + 1), ms + 1))
    return () => timers.forEach(timer => window.clearTimeout(timer))
  }, [data])
  const now = Date.now()
  const latest = (id: ActivityService) => data?.connections.find(c => c.service === id)
  const current = latest(service)
  const fresh = data && !failed && recent(data.checkedAt, now)
  const status = (connection?: ActivityConnection) => {
    const { text, tone } = routeState(data, connection, failed, now)
    return <span className="egress-state" data-tone={tone}>{text}</span>
  }

  return <section className="panel-surface activity-egress" aria-label="活动服务出口" aria-busy={loading}>
    <div className="egress-bar">
      <button type="button" className="egress-summary" aria-expanded={open} aria-controls="egress-details" aria-describedby="egress-summary"
        aria-label={open ? '收起服务出口详情' : '展开服务出口详情'} onClick={() => setOpen(!open)}>
        <Network className="egress-mark" size={17} aria-hidden />
        <span className="egress-fields" id="egress-summary">
          <span>公网探测 <b>{fresh ? data.publicAddress ?? '未确认' : '—'}</b></span>
          <span>{current ? '最近源 IP' : '本机 IP'} <b>{current?.localAddress ?? (fresh ? data.localAddress : null) ?? '—'}</b></span>
          <span className="egress-service">{services[service]}</span>
          {status(current)}
        </span>
        <ChevronDown className="egress-chevron" size={15} aria-hidden />
      </button>
      <button type="button" className="egress-refresh" disabled={loading} aria-label="刷新服务出口" title="刷新服务出口" onClick={retry}>
        <RefreshCw size={15} className={loading ? 'motion-safe:animate-spin' : ''} aria-hidden />
      </button>
    </div>
    <div className="egress-details" id="egress-details" hidden={!open}>
      <div className="egress-meta">
        <span>{fresh ? '本机网卡' : '上次网卡'} <b>{data?.device ?? '未确认'} · {data?.localAddress ?? '—'}</b></span>
        <span>探测时间（北京时间）{data ? stamp(data.checkedAt) : '—'}</span>
      </div>
      <ul>
        {(Object.keys(services) as ActivityService[]).map(id => {
          const c = latest(id)
          return <li key={id} data-current={service === id}>
            <span><b>{services[id]}</b>{id === service && ' · 当前页'}</span>
            <span>{c ? <>{c.device} · {c.localAddress}:{c.localPort} → {c.remoteAddress}</> : '尚未采集到业务连接'}</span>
            <span>{c && stamp(c.connectedAt)}</span>
            {status(c)}
          </li>
        })}
      </ul>
      <p>公网 IP 来自本机网卡的独立 HTTPS 探测，活动方看到的 IP 可能不同。每行显示该服务最近一次业务连接的源地址、端口和目标 IP。仅比对 5 分钟内的网卡和源地址，不代表当前活动已提交。</p>
    </div>
  </section>
}

export default function ActivityEgressStatus() {
  const { pathname, search } = useLocation()
  const { isModule, ref, plan, failed } = useActivityTarget()
  const service = ref && (!plan || failed) ? null : pageService(pathname, search, isModule)
  return service && <ConnectionPanel service={service} />
}
