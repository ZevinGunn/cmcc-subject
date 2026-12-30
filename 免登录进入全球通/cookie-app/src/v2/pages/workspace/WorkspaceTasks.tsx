import PanelMessage from '../../components/PanelMessage'
import { useState } from 'react'
import { workspaceRequest as request, type WorkspaceAccount, type WorkspaceTask } from '../../lib/workspaceApi'
import { WorkspaceRichText } from './WorkspaceReply'
import { WorkspaceTimePicker } from './WorkspaceTimePicker'

const input = 'min-h-10 w-full min-w-0 rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 focus:border-blue-600 focus:outline-none focus:ring-1 focus:ring-blue-600 disabled:bg-zinc-50'
const button = 'inline-flex min-h-10 items-center justify-center rounded-md border border-zinc-200 px-3 text-sm text-zinc-700 hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-45'
const states: Record<string, string> = { scheduled: '等待执行', running: '正在执行', completed: '已接收回复', failed: '执行失败', unknown: '结果待核对', stopped: '已停止', missed: '已错过窗口' }
const time = (stamp?: string) => stamp ? new Date(stamp).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' }) : '—'

export default function WorkspaceTasks({ accounts, tasks, onRefresh, onOpen, accountsReady = true, tasksReady = true }: {
  accountsReady?: boolean; tasksReady?: boolean
  accounts: WorkspaceAccount[]; tasks: WorkspaceTask[]; onRefresh: () => Promise<void>; onOpen: (task: WorkspaceTask) => void
}) {
  const [selected, setSelected] = useState<string[]>([])
  const [message, setMessage] = useState(''), [runAt, setRunAt] = useState('')
  const [count, setCount] = useState(1), [interval, setInterval] = useState(86400)
  const [windowSeconds, setWindowSeconds] = useState(30), [maxAttempts, setMaxAttempts] = useState(3)
  const [busy, setBusy] = useState(''), [notice, setNotice] = useState(''), [error, setError] = useState('')
  const eligible = accounts.filter(account => account.state !== 'disabled')
  const chosen = eligible.filter(account => selected.includes(account.id))
  const name = (id: string) => !accountsReady ? '账号待核对' : accounts.find(account => account.id === id)?.phoneMasked || '已移除的账号'
  const preparation = (task: WorkspaceTask) => task.preparationState === 'failed' ? '验证未通过' : task.preparedAt ? time(task.preparedAt) : task.state === 'scheduled' ? '等待准备' : '未记录'

  async function save() {
    if (!accountsReady || busy || !runAt || !chosen.length || !message.trim()) return
    setBusy('save'); setError(''); setNotice('')
    const queue = [...chosen], failures: string[] = [], failedIds: string[] = []
    let saved = 0
    try {
      const scheduled = new Date(`${runAt}+08:00`).toISOString()
      await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
        while (queue.length) {
          const account = queue.shift()!
          try {
            await request('/lingxi/tasks', 'POST', { accountId: account.id, message, runAt: scheduled, count, intervalSeconds: interval, sendWindowSeconds: windowSeconds, maxAttempts })
            saved++
          } catch (failure) {
            failedIds.push(account.id)
            failures.push(`${account.phoneMasked}：${failure instanceof Error ? failure.message : '保存失败'}`)
          }
        }
      }))
      setSelected(failedIds)
      setNotice(`已保存 ${saved} 个账号的计划${failures.length ? `，${failures.length} 个未保存` : ''}`)
      setError(failures.join('；'))
      await onRefresh()
    } catch (failure) { setError(failure instanceof Error ? failure.message : '请选择有效时间') }
    finally { setBusy('') }
  }

  async function stop(task: WorkspaceTask) {
    if (!tasksReady || busy) return
    setBusy(task.id); setError(''); setNotice('')
    try {
      await request(`/lingxi/tasks/${task.id}/stop`, 'POST', {})
      setNotice(`${name(task.accountId)} 的计划已停止；已发出的请求请核对回复`)
      await onRefresh()
    } catch (failure) { setError(failure instanceof Error ? failure.message : '停止失败，请刷新核对') }
    finally { setBusy('') }
  }

  return <div className="space-y-5">
    <PanelMessage type="error" text={error} />
    <PanelMessage text={notice} />
    <form className="space-y-4 border-b border-zinc-200 pb-5" onSubmit={event => { event.preventDefault(); void save() }}>
      <div className="flex flex-wrap items-center justify-between gap-2"><h2 className="text-sm font-semibold">新建批量发送计划</h2><span className="text-xs text-zinc-500">按已选账号数并发 · 提前 120 秒验证</span></div>
      <fieldset disabled={!accountsReady || !!busy} className="space-y-2">
        <legend className="mb-2 text-xs text-zinc-600">发送账号 · 已选 {chosen.length} / {accountsReady ? eligible.length : '—'}</legend>
        <div className="flex gap-2"><button type="button" className={button} onClick={() => setSelected(eligible.map(account => account.id))} disabled={!eligible.length}>全选账号</button><button type="button" className={button} onClick={() => setSelected([])} disabled={!chosen.length}>清空选择</button></div>
        {accountsReady && !eligible.length && <p className="text-sm text-zinc-500">请先在账号接入页面导入号码。</p>}
        <div className="grid gap-x-5 sm:grid-cols-2 xl:grid-cols-3">{eligible.map(account => <label key={account.id} className="flex min-h-10 min-w-0 items-center gap-2 text-sm text-zinc-800"><input type="checkbox" checked={selected.includes(account.id)} onChange={event => setSelected(previous => event.target.checked ? [...previous, account.id] : previous.filter(id => id !== account.id))} className="h-4 w-4 accent-blue-600" /><span>{account.phoneMasked}</span><span className={`text-xs ${account.state === 'ready' ? 'text-zinc-500' : 'text-amber-800'}`}>{account.state === 'ready' ? '已验证' : account.state === 'app_ready' ? '待换票' : '待验证'}</span></label>)}</div>
      </fieldset>
      <label className="block space-y-1 text-xs text-zinc-600"><span>发送口令</span><textarea className={`${input} min-h-20 resize-y`} aria-label="发送口令" required disabled={!!busy} value={message} onChange={event => setMessage(event.target.value)} maxLength={2000} placeholder="例如：灵犀福利官" /></label>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        <WorkspaceTimePicker label="首次发送时间（北京时间）" name="首次发送时间" withDate value={runAt} onChange={setRunAt} disabled={!!busy} />
        <label className="space-y-1 text-xs text-zinc-600"><span>计划执行次数</span><input className={input} type="number" aria-label="计划执行次数" min={1} max={100} disabled={!!busy} value={count} onChange={event => setCount(Number(event.target.value))} /></label>
        <label className="space-y-1 text-xs text-zinc-600"><span>执行间隔（秒）</span><input className={input} type="number" aria-label="执行间隔" min={60} max={31536000} disabled={!!busy || count === 1} value={interval} onChange={event => setInterval(Number(event.target.value))} /></label>
        <label className="space-y-1 text-xs text-zinc-600"><span>允许发送延迟（秒）</span><input className={input} type="number" aria-label="允许发送延迟" min={1} max={300} disabled={!!busy} value={windowSeconds} onChange={event => setWindowSeconds(Number(event.target.value))} /></label>
        <label className="space-y-1 text-xs text-zinc-600"><span>未发出时最多尝试</span><select className={input} aria-label="未发出时最多尝试" disabled={!!busy} value={maxAttempts} onChange={event => setMaxAttempts(Number(event.target.value))}>{[1, 2, 3].map(attempts => <option key={attempts} value={attempts}>{attempts} 次</option>)}</select></label>
      </div>
      <p className="text-xs leading-5 text-zinc-500">建议提前至少 2 分钟保存。超过发送窗口停止补发；请求发出后结果不明时暂停核对。</p>
      <button className="min-h-10 rounded-md bg-blue-600 px-4 text-sm font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-45" disabled={!accountsReady || !!busy || !chosen.length || !message.trim() || !runAt}>{busy === 'save' ? '保存中…' : `为 ${chosen.length} 个账号保存计划`}</button>
    </form>
    <section className="space-y-3"><h2 className="text-sm font-semibold">发送计划</h2>{tasksReady && !tasks.length && <p className="py-6 text-sm text-zinc-500">暂无发送计划</p>}
      <div className="divide-y divide-zinc-200">{tasks.map(task => <article key={task.id} className="space-y-2 py-4">
        <div className="flex flex-wrap items-center justify-between gap-2"><div className="text-sm font-medium">{name(task.accountId)} · {states[task.state] || task.state}</div><div className="flex gap-2">{task.conversationId && <button className={button} onClick={() => onOpen(task)}>查看对话</button>}<button className={button} disabled={!tasksReady || !!busy || !['scheduled', 'running'].includes(task.state)} onClick={() => void stop(task)}>停止</button></div></div>
        <p className="whitespace-pre-wrap break-words text-sm text-zinc-700">{task.message}</p>
        <div className="grid gap-x-6 gap-y-1 text-xs leading-5 text-zinc-500 sm:grid-cols-2 xl:grid-cols-3"><span>计划 {time(task.dueAt || task.lastScheduledAt)}</span><span>完成 {task.completedCount} 次 · 剩余 {task.remaining} 次</span><span>预热 {preparation(task)}</span><span>发起 {time(task.lastSentAt)}</span><span>{task.state === 'completed' ? '回复完成' : '处理结束'} {time(task.lastFinishedAt)}</span><span>本轮尝试 {task.attemptCount || 0} / {task.maxAttempts || 1}</span><span>首段回复 {time(task.lastFirstReplyAt)}</span>{task.lastSentAt && task.lastScheduledAt && <span>发起延迟 {Math.max(0, (Date.parse(task.lastSentAt) - Date.parse(task.lastScheduledAt)) / 1000).toFixed(3)} 秒</span>}</div>
        {task.lastResult && <p className="text-xs text-zinc-600">{task.lastResult}</p>}
        {task.lastReply && <details className="text-sm"><summary className="cursor-pointer text-blue-700">查看最近回复</summary><div className="mt-2"><WorkspaceRichText text={task.lastReply} /></div></details>}
      </article>)}</div>
    </section>
  </div>
}
