import PanelMessage from '../../components/PanelMessage'
import { useEffect, useState } from 'react'
import { ArrowUpRight, Cloud, ExternalLink, Loader2, RefreshCw, ShieldCheck } from 'lucide-react'
import { createPanelReader } from '../../lib/panelRequests'
import { workspaceRequest, type WorkspaceCloudSnapshot } from '../../lib/workspaceApi'

const button = 'inline-flex min-h-10 items-center justify-center gap-2 rounded-md border border-zinc-200 bg-white px-3 text-sm font-medium text-zinc-700 hover:bg-zinc-50 active:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-45'
const stateText: Record<WorkspaceCloudSnapshot['accounts'][number]['sessionState'], string> = {
  active: '云盘会话有效', expired: '云盘会话已失效', missing: '未接入云盘会话', unknown: '状态待核对',
}
const availabilityText = { ready: '可查询', needs_ticket: '需要换票', manual: '需人工条件' }

export default function WorkspaceCloudDrive({ publicLinkId, refreshKey, enabled = true }: { publicLinkId: string; refreshKey: number; enabled?: boolean }) {
  const [snapshot, setSnapshot] = useState<WorkspaceCloudSnapshot | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')

  const [loading, setLoading] = useState(true)
  const [readError, setReadError] = useState('')
  const [reader] = useState(() => createPanelReader(() => workspaceRequest<WorkspaceCloudSnapshot>('/cloud-drive'), {
    loading: setLoading,
    success: data => { setSnapshot(data); setReadError('') },
    failure: reason => setReadError(reason instanceof Error ? reason.message : '读取云盘状态失败'),
  }))
  useEffect(() => { if (enabled) { setError(''); reader.invalidate(); void reader.refresh() } }, [reader, refreshKey, enabled])

  async function openCloud(accountId: string, sourceId?: string) {
    if (!sourceId) { setError('该工作台账号没有可用的云盘来源账号'); return }
    setBusy(accountId); setError('')
    try {
      const response = await workspaceRequest<{ ssoUrl: string }>(`/cloud-drive/${encodeURIComponent(accountId)}/link`, 'POST')
      if (!response?.ssoUrl) throw new Error('云盘跳转链接生成失败')
      window.open(response.ssoUrl, '_blank', 'noopener,noreferrer')
    } catch (reason) { setError(reason instanceof Error ? reason.message : '云盘跳转失败') }
    finally { setBusy('') }
  }

  return <div className="space-y-5">
    {publicLinkId ? <div className="flex flex-wrap items-start justify-between gap-3">
      <div><h2 className="text-base font-semibold text-zinc-950">移动云盘活动</h2><p className="mt-1 text-sm text-zinc-600">复用工作台账号的云盘会话，先核对状态，再进入官方活动页面。</p></div>
      <button type="button" className={button} disabled={!!busy || loading} onClick={() => { setError(''); void reader.refresh() }}><RefreshCw className="size-4" />刷新状态</button>
    </div> : <h2 className="text-base font-semibold text-zinc-950">云盘概况</h2>}
    <PanelMessage type="error" text={error || readError} />
    <section className="grid gap-4 border-y border-zinc-200 py-4 sm:grid-cols-3" aria-label="云盘概况">
      <div><div className="text-xs text-zinc-500">工作台账号</div><div className="mt-1 text-xl font-semibold text-zinc-950">{snapshot?.accounts.length ?? '—'}</div></div>
      <div><div className="text-xs text-zinc-500">有效云盘会话</div><div className="mt-1 text-xl font-semibold text-emerald-700">{snapshot?.accounts.filter(account => account.sessionState === 'active').length ?? '—'}</div></div>
      <div><div className="text-xs text-zinc-500">能力版本</div><div className="mt-1 text-sm font-medium text-zinc-900">{snapshot?.revision || (loading ? '读取中' : '—')}</div></div>
    </section>
    <section className="space-y-3" aria-label="云盘账号状态">
      <div className="flex items-center justify-between gap-3"><h3 className="text-sm font-semibold text-zinc-900">账号状态</h3><span className="text-xs text-zinc-500">只展示脱敏状态，不返回会话票据</span></div>
      {snapshot && !snapshot.accounts.length && <p className="py-5 text-sm text-zinc-500">{publicLinkId ? '暂无工作台账号，请先在“账号接入”导入缓存或登录。' : '暂无工作台账号，请先在账号中心登录或导入。'}</p>}
      <div className="divide-y divide-zinc-200 border-y border-zinc-200">{snapshot?.accounts.map(account => <div key={account.id} className="flex flex-wrap items-center gap-3 py-3"><Cloud className="size-4 shrink-0 text-sky-700" /><div className="min-w-[140px] flex-1"><div className="text-sm font-medium text-zinc-900">{account.phoneMasked}</div><div className="mt-1 text-xs text-zinc-500">{stateText[account.sessionState]} · {account.globalTokenAvailable ? '全球通票据可用' : '暂无全球通票据'}</div></div><div className="text-xs text-zinc-500">{account.sessionCheckedAt ? new Date(account.sessionCheckedAt).toLocaleString('zh-CN', { hour12: false }) : '未检查'}</div><button type="button" className={button} disabled={!enabled || !!busy || account.sessionState !== 'active'} onClick={() => void openCloud(account.id, account.sourceId)}>{busy === account.id ? <Loader2 className="size-4 animate-spin motion-reduce:animate-none" /> : <ExternalLink className="size-4" />}打开云盘活动</button></div>)}</div>
    </section>
    <section className="space-y-3" aria-label="云盘活动目录">
      <div className="flex items-center justify-between gap-3"><h3 className="text-sm font-semibold text-zinc-900">活动目录</h3><span className="text-xs text-zinc-500">来源：caiyun 活动矩阵</span></div>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">{snapshot?.activities.map(activity => <article key={activity.id} className="min-w-0 border border-zinc-200 bg-white p-4"><div className="flex items-start gap-3"><ShieldCheck className="mt-0.5 size-4 shrink-0 text-emerald-700" /><div className="min-w-0 flex-1"><h4 className="text-sm font-medium text-zinc-900">{activity.title}</h4><p className="mt-1 text-xs leading-5 text-zinc-500">{availabilityText[activity.availability]} · 以官方页面实际返回为准</p></div><ArrowUpRight className="size-4 shrink-0 text-zinc-400" /></div></article>)}</div>
      <p className="text-xs leading-5 text-zinc-500">查询类能力可以直接接入工作台；兑换、领奖、学生认证、设备状态和互助任务仍受官方资格、验证码、库存或真实设备条件限制，页面会保留这些状态。</p>
    </section>
  </div>
}
