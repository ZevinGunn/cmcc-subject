import PanelMessage from '../../components/PanelMessage'
import { useCallback, useEffect, useMemo, useState } from 'react'
import ActivityLedger from '../../components/ActivityLedger'
import { Link } from 'react-router-dom'
import { createPanelReader } from '../../lib/panelRequests'
import { ArrowUpRight, RefreshCw } from 'lucide-react'

const publicGroups = [
  { title: '签到与打卡', entries: [
    ['签到有礼与秒杀', '/checkin'], ['微信渠道签到', '/checkin/wechat'], ['全球通星动日', '/star-day'],
    ['周三充值日与连续打卡', '/recharge/'], ['7日打卡分百万', '/seven-day'], ['天天转金喜', '/daily-gold'],
  ] },
  { title: '领券与权益', entries: [
    ['贵州每月话费券', '/monthly-coupon'], ['网龄专区与惊喜礼', '/net-age'], ['移动权益与 AI 豆', '/mobile-rights'],
    ['会员权益', '/member-benefits'], ['我的卡券', '/coupons'],
  ] },
  { title: '查询与运行管理', entries: [
    ['账单、套餐余量与已订业务', '/information'], ['活动开关与执行状态', '/platforms'],
  ] },
]
type ActivityStatus = { revision: string; background: boolean; accounts: Array<{ id: string; phone_masked: string; status: string }> }
type Audit = { id: string; path: string; method: string; startedAt: number; finishedAt: number; httpStatus: number; message: string; code: string }
const button = 'inline-flex min-h-10 items-center justify-center gap-2 rounded-md border border-zinc-200 bg-white px-3 text-sm font-medium text-zinc-700 hover:bg-zinc-50 active:bg-zinc-100 disabled:opacity-45'

type Props = {
  publicLinkId: string
  refreshKey: number
  enabled?: boolean
}

export default function WorkspaceActivityDirectory({ publicLinkId, refreshKey, enabled = true }: Props) {
  const prefix = `/api/workspace/activities-app${publicLinkId ? `/public/${encodeURIComponent(publicLinkId)}` : ''}`
  const [status, setStatus] = useState<ActivityStatus | null>(null)
  const [logs, setLogs] = useState<Audit[]>([]), [error, setError] = useState(''), [busy, setBusy] = useState('')
  const [loading, setLoading] = useState(true)
  const [readError, setReadError] = useState('')
  const call = useCallback(async <T,>(route: string, body?: unknown): Promise<T> => {
    const response = await fetch(`${prefix}/integration/${route}`, {
      method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Workspace-Client': '1' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const payload = await response.json()
    if (!response.ok) throw new Error(payload.error || '活动服务请求失败')
    return payload
  }, [prefix])
  const reader = useMemo(() => createPanelReader(
    () => Promise.allSettled([call<ActivityStatus>('status'), call<{ logs: Audit[] }>('logs')]),
    {
      loading: setLoading,
      success: responses => {
        if (responses[0].status === 'fulfilled') setStatus(responses[0].value)
        if (responses[1].status === 'fulfilled') setLogs(responses[1].value.logs)
        const failure = responses.find(response => response.status === 'rejected') as PromiseRejectedResult | undefined
        setReadError(failure ? (failure.reason instanceof Error ? failure.reason.message : '读取活动服务失败') : '')
      },
      failure: reason => setReadError(reason instanceof Error ? reason.message : '读取活动服务失败'),
    },
  ), [call])

  useEffect(() => { if (enabled) { reader.invalidate(); void reader.refresh() } }, [reader, refreshKey, enabled])

  async function perform(action: string, work: () => Promise<unknown>) {
    if (!enabled || busy) return
    setBusy(action); setError('')
    try {
      await work()
      reader.invalidate()
      await reader.refresh()
    } catch (failure) { setError(failure instanceof Error ? failure.message : '活动操作未完成') }
    finally { setBusy('') }
  }
  const connection = status ? `活动服务已连接 · 上游 ${status.revision} · ${status.accounts.length} 个关联号码`
    : loading ? '连接活动服务…' : '活动服务状态暂不可用'
  return <div className="space-y-5">
    {!publicLinkId && <ActivityLedger />}
    {publicLinkId ? <div className="flex flex-wrap items-start justify-between gap-3">
      <div><h2 className="text-base font-semibold text-zinc-950">活动与查询</h2><p className="mt-1 text-sm text-zinc-600">{connection}</p></div>
      <button type="button" disabled={!!busy || loading} className={button} onClick={() => { setError(''); void reader.refresh() }}><RefreshCw aria-hidden="true" className="size-4" />刷新状态</button>
    </div> : <div className="flex flex-wrap items-center justify-between gap-2">
      <Link className="text-sm text-blue-700" to="/v2/modules/accounts">管理号码与授权</Link>
      <span role="status" className="text-xs text-zinc-600">{loading && status ? '正在更新活动状态…' : connection}</span>
    </div>}
    <PanelMessage type="error" text={error || readError} />
    <section className="space-y-3 border-y border-zinc-200 py-4" aria-label="活动服务">
      <div className="flex flex-wrap items-center gap-3">
        {status?.background ? <span className="text-sm text-zinc-600">后台调度运行中，可在各活动页暂停任务。</span> : <button type="button" className={button} disabled={!!busy || !status?.accounts.length} onClick={() => void perform('start', () => call('start', {}))}>启动已启用的后台计划</button>}
      </div>
      {status && !status.background && <p className="text-xs leading-5 text-zinc-500">后台计划尚未启动。启动后，各活动按页面中的开关、时间和有效账号执行。</p>}
    </section>
    {publicLinkId && <div className="grid gap-x-6 gap-y-4 lg:grid-cols-3">
      {publicGroups.map(group => <section key={group.title} className="min-w-0"><h3 className="border-b border-zinc-200 pb-2 text-sm font-semibold text-zinc-900">{group.title}</h3>
        <ul className="divide-y divide-zinc-100">{group.entries.map(([label, path]) => <li key={path}><a href={prefix + path} className="flex min-h-12 items-center justify-between gap-3 py-3 text-sm text-blue-700 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600">{label}<ArrowUpRight aria-hidden="true" className="size-4 shrink-0" /></a></li>)}</ul>
      </section>)}
    </div>}
    <section className="min-w-0"><h3 className="mb-2 text-sm font-semibold text-zinc-900">最近接口记录</h3><p className="mb-3 text-xs text-zinc-500">请求返回与活动成功分别记录。后台任务的执行结果、逐号记录和待核对状态在对应活动页查看。</p>
      {(!publicLinkId || !!logs.length) && <div className="max-h-96 overflow-auto" role="region" aria-label="最近活动接口记录" tabIndex={0}><table className="w-full min-w-[44rem] table-fixed text-left text-xs"><thead className="sticky top-0 border-b border-zinc-200 bg-white text-zinc-500"><tr><th className="w-40 whitespace-nowrap py-2 pr-4 font-medium">时间</th><th className="w-64 py-2 pr-4 font-medium">请求</th><th className="w-16 py-2 pr-4 font-medium">状态</th><th className="py-2 font-medium">响应摘要</th></tr></thead><tbody className="divide-y divide-zinc-100">{logs.slice(0, 30).map(log => <tr key={log.id}><td className="whitespace-nowrap py-2 pr-4 align-top tabular-nums">{new Date(log.startedAt * 1000).toLocaleString('zh-CN', { hour12: false })}</td><td className="break-all py-2 pr-4 align-top">{log.method} {log.path}</td><td className="py-2 pr-4 align-top tabular-nums">{log.httpStatus}</td><td className="break-words py-2 align-top">{log.message}{log.code ? `（${log.code}）` : ''}</td></tr>)}</tbody></table></div>}
      {!logs.length && !loading && <p className="py-3 text-sm text-zinc-500">{readError ? '请刷新后核对接口记录。' : '暂无接口记录。'}</p>}
    </section>
  </div>
}
