import PanelMessage from '../../components/PanelMessage'
import './workspace-chat.css'
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Link, NavLink, useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { CalendarClock, ChevronRight, Cloud, LayoutList, Loader2, MessageSquare, Plus, RefreshCw, Send, Square, Trash2 } from 'lucide-react'
import { Button, Drawer, Tabs } from 'antd'
import OpeningView from '@/components/OpeningView'
import { usePanelControls } from '../../components/PanelProvider'
import { ApiClientError } from '../../lib/api'
import { workspaceRequest as request, onWorkspaceAccountsChanged, verifyWorkspaceAccount, streamWorkspaceMessage, syncWarning, type WorkspaceAccount, type WorkspaceCard, type WorkspaceConversation, type WorkspaceMessage, type WorkspaceStatus, type WorkspaceTask } from '../../lib/workspaceApi'

const SmsLogin = lazy(() => import('./SmsLogin'))
const WorkspaceActivityDirectory = lazy(() => import('./WorkspaceActivityDirectory'))
const WorkspaceHarImport = lazy(() => import('./WorkspaceHarImport'))
const WorkspaceTasks = lazy(() => import('./WorkspaceTasks'))
const WorkspaceCampaign = lazy(() => import('./WorkspaceCampaign'))
const WorkspaceCloudDrive = lazy(() => import('./WorkspaceCloudDrive'))

type ReplyProps = { text: string; live?: boolean; cards?: WorkspaceCard[]; total?: number; onReady?: () => void }

// 只有看到首条回复才加载 Markdown、HTML 清洗及卡片渲染依赖。
const ReplyBody = lazy(async () => {
  const { WorkspaceRichText, WorkspaceCardList } = await import('./WorkspaceReply')
  return {
    default: function ReplyBody({ text, live, cards, total, onReady }: ReplyProps) {
      useLayoutEffect(() => { onReady?.() }, [onReady])
      const output = text && <WorkspaceRichText text={text} />
      const items = <WorkspaceCardList cards={cards} total={total} />
      return live
        ? <div className="border-l-2 border-blue-400 pl-3">{output}{items}</div>
        : <>{output && <div className="border-l-2 border-blue-200 pl-3">{output}</div>}{items}</>
    },
  }
})

function Reply(props: ReplyProps) {
  if (!props.text && !props.cards?.length && !props.total) return null
  return <Suspense fallback={<p className="text-xs leading-6 text-zinc-500">正在加载回复…</p>}>
    <ReplyBody {...props} />
  </Suspense>
}

const button = 'inline-flex min-h-10 items-center justify-center gap-2 rounded-md border border-zinc-200 bg-white px-3 text-sm font-medium text-zinc-700 hover:bg-zinc-50 active:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-45'
const primary = 'inline-flex min-h-10 items-center justify-center gap-2 rounded-md border border-blue-600 bg-blue-600 px-3 text-sm font-medium text-white hover:bg-blue-700 active:bg-blue-800 disabled:cursor-not-allowed disabled:opacity-45'
const input = 'min-h-10 w-full min-w-0 rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 outline-none focus:border-blue-600 focus:ring-1 focus:ring-blue-600 disabled:bg-zinc-50'
const statusText: Record<string, string> = { ready: '灵犀已验证', app_ready: 'App 已登录 · 待换票', login_required: '需要重新登录', scheduled: '等待执行', running: '正在执行', completed: '已接收回复', stopped: '已停止', failed: '执行失败', unknown: '结果待核对', interrupted: '接收中断', disabled: '已停用' }
const timeText = (value?: string) => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '—'
const messageOf = (error: unknown) => error instanceof Error ? error.message : '请求失败，请稍后重试'

export default function WorkspacePage() {
  const [params] = useSearchParams()
  const publicLinkId = params.get('publicLinkId') || params.get('link') || ''
  return <WorkspaceContent key={publicLinkId} publicLinkId={publicLinkId} />
}

function WorkspaceContent({ publicLinkId }: { publicLinkId: string }) {
  const location = useLocation(), navigate = useNavigate(), [params, setParams] = useSearchParams()
  const { isLive, refreshVersion } = usePanelControls()
  const [localRefresh, setLocalRefresh] = useState(0)
  const refreshKey = refreshVersion + localRefresh
  const workspaceMarker = '/workspace'
  const workspaceIndex = location.pathname.lastIndexOf(workspaceMarker)
  const section = (workspaceIndex >= 0 ? location.pathname.slice(workspaceIndex + workspaceMarker.length) : '').split('/').filter(Boolean).join('/') || 'overview'
  const workspacePath = (path: string) => `${path}${publicLinkId ? `?publicLinkId=${encodeURIComponent(publicLinkId)}` : ''}`
  const [resolved, setResolved] = useState('')
  const [status, setStatus] = useState<WorkspaceStatus | null>(null)
  const [accounts, setAccounts] = useState<WorkspaceAccount[]>([])
  const adminImport = section === 'accounts' && !publicLinkId
  const [conversations, setConversations] = useState<WorkspaceConversation[]>([])
  const [tasks, setTasks] = useState<WorkspaceTask[]>([])
  const [candidates, setCandidates] = useState<Array<{ id: string; phoneMasked: string }>>([])
  const [selected, setSelected] = useState(params.get('account') || '')
  const [conversationId, setConversationId] = useState(params.get('conversation') || '')
  const [messages, setMessages] = useState<WorkspaceMessage[]>([])
  const [loading, setLoading] = useState(true), [busy, setBusy] = useState(''), [error, setError] = useState(''), [notice, setNotice] = useState('')
  const [readError, setReadError] = useState(''), [historyError, setHistoryError] = useState('')
  const [sourceId, setSourceId] = useState('')
  const [chatHistory, setChatHistory] = useState(false)
  const [ready, setReady] = useState<Partial<Record<'accounts' | 'history' | 'tasks' | 'candidates', boolean>>>({})
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const draft = drafts[selected] || ''
  const setDraft = (value: string) => setDrafts(prev => ({ ...prev, [selected]: value }))
  const [live, setLive] = useState(''), [streaming, setStreaming] = useState(false), [cards, setCards] = useState(0)
  const [liveCards, setLiveCards] = useState<WorkspaceCard[]>([])
  const controller = useRef<AbortController | null>(null), liveConversation = useRef('')
  const chatScroll = useRef<HTMLDivElement>(null), followReply = useRef(true)
  const checked = resolved === section && !!status
  const enabled = checked && !!status?.enabled
  const available = enabled && !!status?.available
  const canManageCommands = available && status?.canManageCommands === true
  const accountsReady = available && !!ready.accounts
  const activeAccount = accountsReady ? accounts.find(a => a.id === selected) : undefined
  const otherAccount = conversations.some(c => c.id === conversationId && c.accountId !== selected)
  const chatReady = !!activeAccount && (!conversationId || (!!ready.history && !otherAccount))
  const accountName = (id: string) => !accountsReady ? '账号待核对' : accounts.find(a => a.id === id)?.phoneMasked || '已移除的账号'
  const accountSource = (a: WorkspaceAccount) => a.credentialKind === 'mobile_cache' ? '手机缓存导入' : a.source === 'snapshot' ? '原生凭据快照' : '独立短信登录'

  const reads = useRef({ section: '', active: false, epoch: 0, abort: undefined as AbortController | undefined }).current
  const refresh = useCallback(async (afterWrite = true) => {
    if (section !== reads.section || (reads.active && !afterWrite)) return
    const epoch = ++reads.epoch
    reads.active = true
    reads.abort?.abort()
    const abort = new AbortController()
    reads.abort = abort
    const read = <T,>(path: string) => request<T>(path, 'GET', undefined, abort.signal)
    setLoading(true)
    try {
      const current = await read<WorkspaceStatus>('/status')
      if (epoch !== reads.epoch) return
      setStatus(current)
      setResolved(section)
      setReadError('')
      if (!current.enabled || !current.available || (section === 'commands' && !current.canManageCommands)) return

      // 各区块独立提交结果，慢接口不阻塞其他已核对的数据。
      const loadPart = async <T,>(key: keyof typeof ready, path: string, accept: (data: T) => void) => {
        try {
          const data = await read<T>(path)
          if (epoch !== reads.epoch || abort.signal.aborted) return
          accept(data)
          setReady(prev => ({ ...prev, [key]: true }))
        } catch (failure) {
          if (epoch !== reads.epoch || abort.signal.aborted) return
          if (failure instanceof ApiClientError && [401, 403].includes(failure.status)) throw failure
          setReady(prev => ({ ...prev, [key]: false }))
          setReadError('部分数据更新失败，请刷新重试：' + messageOf(failure))
        }
      }
      const showAccounts = publicLinkId ? section !== 'activities'
        : ['overview', 'lingxi', 'history', 'lingxi/tasks', 'commands'].includes(section)
      await Promise.all([
        showAccounts && loadPart<{accounts: WorkspaceAccount[]}>('accounts', '/accounts', data => {
          setAccounts(data.accounts)
        }),
        ['overview', 'lingxi', 'history'].includes(section) &&
          loadPart<{conversations: WorkspaceConversation[]}>('history', '/lingxi/conversations', data => setConversations(data.conversations)),
        ['overview', 'lingxi/tasks'].includes(section) &&
          loadPart<{tasks: WorkspaceTask[]}>('tasks', '/lingxi/tasks', data => setTasks(data.tasks)),
        section === 'accounts' && loadPart<{accounts: Array<{id:string;phoneMasked:string}>}>('candidates', '/candidate-accounts', data => setCandidates(data.accounts)),
      ])
    } catch (err) {
      if (epoch === reads.epoch) {
        setReadError(messageOf(err))
        setReady({})
        if (err instanceof ApiClientError && [401,403].includes(err.status)) {
          abort.abort()
          setAccounts([]); setStatus(null); setDrafts({}); setMessages([]); setConversations([])
          setTasks([]); setCandidates([]); setLive(''); setLiveCards([]); setCards(0)
        }
      }
    } finally {
      if (epoch === reads.epoch) {
        reads.active = false
        setLoading(false)
      }
    }
  }, [publicLinkId, reads, section])

  useEffect(() => () => { controller.current?.abort() }, [])
  useLayoutEffect(() => {
    reads.section = section
    setResolved('')
    setReady({})
    setChatHistory(false)
    setNotice('')
    setError('')
    setReadError('')
    return () => {
      reads.abort?.abort()
      reads.section = ''
      reads.epoch++
      reads.active = false
    }
  }, [reads, section])
  useEffect(() => {
    let active = true
    queueMicrotask(() => { if (active) void refresh(false) })
    return () => { active = false }
  }, [refresh, refreshKey])

  // 各入口只从本会话读取。批量更新合并为一次，隐藏或暂停期间的信号在恢复后补读。
  const accountsDirty = useRef(false)
  useEffect(() => {
    if (!available || (section === 'commands' && !canManageCommands)) return
    let pending: number | undefined
    const sync = () => {
      if (!accountsDirty.current || !isLive || document.hidden) return
      accountsDirty.current = false
      if (section === 'activities' || section === 'cloud-drive') setLocalRefresh(value => value + 1)
      else void refresh()
    }
    const unsubscribe = onWorkspaceAccountsChanged(() => {
      accountsDirty.current = true
      window.clearTimeout(pending)
      pending = window.setTimeout(sync, 400)
    })
    document.addEventListener('visibilitychange', sync)
    sync()
    return () => {
      unsubscribe()
      document.removeEventListener('visibilitychange', sync)
      window.clearTimeout(pending)
    }
  }, [available, section, canManageCommands, isLive, refresh])

  useEffect(() => {
    if (section !== 'lingxi/tasks' || !available || !isLive) return
    let isActive = true, isPolling = false
    const timer = window.setInterval(async () => {
      if (document.hidden || isPolling || reads.active) return
      const epoch = reads.epoch
      isPolling = true
      try {
        const snapshot = await request<{ tasks: WorkspaceTask[] }>('/lingxi/tasks')
        if (isActive && epoch === reads.epoch) {
          setTasks(snapshot.tasks)
          setReady(prev => ({...prev, tasks: true}))
          setReadError(previous => previous.startsWith('计划刷新失败，') ? '' : previous)
        }
      } catch (failure) {
        if (isActive && epoch === reads.epoch) setReadError(`计划刷新失败，已保留上次结果：${messageOf(failure)}`)
      } finally { isPolling = false }
    }, 3000)
    return () => { isActive = false; window.clearInterval(timer) }
  }, [section, available, isLive, reads])

  useEffect(() => {
    if (accountsReady && !selected && accounts.length) setSelected(accounts[0].id)
  }, [accountsReady, accounts, selected])
  useLayoutEffect(() => {
    if (streaming || section !== 'lingxi') return
    const account = params.get('account') || selected
    const cid = params.get('conversation') || ''
    if (account === selected && cid === conversationId) return
    setSelected(account); setConversationId(cid)
    setMessages([]); setLive(''); setCards(0); setLiveCards([])
    // 主动切换账号会先更新本地选择，再修改地址。避免用上一个地址覆盖新选择。
  }, [params, section, streaming])
  useEffect(() => {
    setHistoryError('')
    if (!conversationId || section !== 'lingxi' || !available || streaming) return
    if (ready.history && otherAccount) {
      setMessages([]); setHistoryError('该会话与所选账号不符，请重新选择会话。')
      return
    }
    if (!chatReady) return
    let cancelled = false
    void request<{ messages: WorkspaceMessage[] }>(`/lingxi/conversations/${encodeURIComponent(conversationId)}/messages`)
      .then(value => {
        if (cancelled) return
        setMessages(value.messages)
        if (!value.messages.some(m => m.state === 'running')) {
          setLive(''); setLiveCards([]); setCards(0)
        }
      }).catch(err => { if (!cancelled) setHistoryError(messageOf(err)) })
    return () => { cancelled = true }
  }, [section, available, chatReady, ready.history, otherAccount, selected, conversationId, streaming, refreshKey])
  useEffect(() => { followReply.current = true }, [conversationId])
  const scrollToReply = useCallback(() => {
    if (followReply.current && chatScroll.current) chatScroll.current.scrollTop = chatScroll.current.scrollHeight
  }, [])
  useEffect(scrollToReply, [scrollToReply, messages, live, liveCards, cards, streaming])

  async function action(name: string, work: () => Promise<void>) {
    if (busy || !available) return
    setBusy(name); setError(''); setNotice('')
    try { await work() }
    catch (err) {
      setError(messageOf(err))
    } finally { setBusy('') }
  }
  function chooseAccount(id: string) {
    if (streaming) return
    setSelected(id); setConversationId(''); setMessages([]); setLive(''); setCards(0); setLiveCards([])
    setParams(id ? { account: id, ...(publicLinkId ? { publicLinkId } : {}) } : publicLinkId ? { publicLinkId } : {})
  }
  function chooseConversation(value: WorkspaceConversation, createdForSend = false) {
    setChatHistory(false)
    if (!createdForSend && (streaming || (section === 'lingxi' && value.id === conversationId))) return
    setSelected(value.accountId); setConversationId(value.id); setMessages([]); setLive(''); setCards(0); setLiveCards([])
    const query = new URLSearchParams({ account: value.accountId, conversation: value.id })
    if (publicLinkId) query.set('publicLinkId', publicLinkId)
    navigate(`/v2/workspace/lingxi?${query.toString()}`)
  }
  async function createConversation() {
    const { conversation } = await request<{ conversation: WorkspaceConversation }>('/lingxi/conversations', 'POST', { accountId: selected })
    setConversations(current => [conversation, ...current]); chooseConversation(conversation, true)
    return conversation.id
  }
  async function send() {
    if (streaming || !draft.trim() || !chatReady) return
    const message = draft.trim()
    followReply.current = true
    setStreaming(true); setError(''); setNotice(''); setLive(''); setCards(0); setLiveCards([])
    const abort = new AbortController(); controller.current = abort
    let cid = conversationId
    try {
      if (!cid) cid = await createConversation()
      liveConversation.current = cid
      setMessages(current => [...current, { id: 'pending', conversationId: cid, input: message, output: '', state: 'running', createdAt: new Date().toISOString() }])
      setDraft('')
      await streamWorkspaceMessage(cid, message, crypto.randomUUID(), abort.signal, event => {
        if (event.type === 'delta') setLive(current => current + event.text)
        if (event.type === 'clear') setLive('')
        if (event.type === 'card') { setCards(current => current + 1); if (event.card) setLiveCards(current => [...current, event.card].slice(0, 24)) }
        if (event.type === 'existing') { setLive(event.message.output || ''); setLiveCards(event.message.cards || []); setCards(event.message.cardCount || 0) }
        if (event.type === 'error') setError(event.message)
        if (event.type === 'done' && event.state === 'completed') setNotice('已接收回复')
      })
    } catch (err) { setError(abort.signal.aborted ? '已停止接收，请稍后刷新记录核对结果' : messageOf(err)) }
    finally {
      controller.current = null; liveConversation.current = ''; setStreaming(false)
      // streaming 结束后由历史读取 effect 统一核对消息，失败时保留已显示的分片。
      void refresh()
    }
  }

  const verifyAccount = (a: WorkspaceAccount) => action(`verify-${a.id}`, async () => {
    const { account, verification, moduleSync, activitySync } = await verifyWorkspaceAccount(a)
    if (!verification.ok) {
      await refresh()
      throw new Error([verification.message || '灵犀验证未完成，请稍后重试', syncWarning({ moduleSync, activitySync })].filter(Boolean).join(' · '))
    }
    setNotice(`${account.phoneMasked} 灵犀登录态已验证`)
    setError(syncWarning({ moduleSync, activitySync }))
    await refresh()
  })
  const accountActions = (a: WorkspaceAccount) => <div className="flex gap-2"><button className={button} disabled={!!busy || streaming} onClick={() => void verifyAccount(a)}>{busy === `verify-${a.id}` ? '验证中…' : '验证 / 换票'}</button><button className={button} disabled={streaming} onClick={() => { chooseAccount(a.id); navigate(`${workspacePath('/v2/workspace/lingxi')}${publicLinkId ? '&' : '?'}account=${encodeURIComponent(a.id)}`) }}>对话</button><button className={button} aria-label={`移除 ${a.phoneMasked}`} disabled={!!busy || streaming} onClick={() => { if (window.confirm(`移除 ${a.phoneMasked} 的工作台凭据、对话和计划？`)) void action('remove', async () => { await request(`/accounts/${a.id}`, 'DELETE'); if (a.id === selected) chooseAccount(''); setNotice('已清除该账号的工作台数据'); await refresh() }) }}><Trash2 className="h-4 w-4" /></button></div>
  const tabs = !publicLinkId ? [] : [{ path: '', label: '概览' }, { path: '/accounts', label: '账号接入' }, { path: '/lingxi', label: '灵犀对话' }, ...(canManageCommands ? [{ path: '/commands', label: '口令任务' }] : []), { path: '/lingxi/tasks', label: '定时发送' }, { path: '/history', label: '对话记录' }, { path: '/activities', label: '活动与查询' }, { path: '/cloud-drive', label: '移动云盘' }]
  const sideItems = tabs.map(tab => ({ ...tab, icon: tab.path === '/cloud-drive' ? Cloud : tab.path === '/lingxi' ? MessageSquare : tab.path === '/accounts' ? Plus : tab.path === '/activities' ? LayoutList : tab.path === '/commands' || tab.path === '/lingxi/tasks' ? CalendarClock : tab.path === '/history' ? MessageSquare : LayoutList }))
  const chatList = section === 'lingxi' && <><button className={`${button} w-full`} disabled={!activeAccount || streaming || !!busy} onClick={() => void action('conversation', async () => { await createConversation() })}><Plus className="h-4 w-4" />新对话</button><div className="max-h-[45dvh] overflow-y-auto lg:max-h-[500px]">{conversations.filter(c => c.accountId === selected).map(c => <button key={c.id} className={`mb-1 w-full rounded-md px-3 py-2 text-left text-xs ${c.id === conversationId ? 'bg-blue-50 text-blue-800' : 'text-zinc-600 hover:bg-zinc-100'}`} disabled={streaming} onClick={() => chooseConversation(c)}><div className="truncate">对话 {c.id.slice(-6)}</div><div className="mt-1 text-[11px] text-zinc-500">{timeText(c.updatedAt)}</div></button>)}</div></>
  return <div className="panel-workspace mx-auto flex w-full max-w-[1540px] gap-5">
    {publicLinkId && <aside className="workspace-outer-sidebar hidden w-56 shrink-0 lg:block" aria-label="移动工作台侧栏">
      <div className="sticky top-4 overflow-hidden border border-zinc-200 bg-white">
        <div className="border-b border-zinc-200 px-4 py-4"><div className="text-sm font-semibold text-zinc-950">灵犀工作台</div><div className="mt-1 text-[11px] font-medium tracking-wide text-zinc-400">WORKSPACE V3</div></div>
        <nav className="space-y-1 p-2" aria-label="桌面工作台导航">{sideItems.map(item => <NavLink key={item.path} to={workspacePath(`/v2/workspace${item.path}`)} end={!item.path || item.path === '/activities' || item.path === '/cloud-drive'} className={({ isActive }) => `group flex min-h-10 items-center gap-3 px-3 text-sm font-medium ${isActive ? 'bg-emerald-50 text-emerald-800' : 'text-zinc-600 hover:bg-zinc-50 hover:text-zinc-950'}`}><item.icon className="size-4 shrink-0" /><span className="min-w-0 flex-1 truncate">{item.label}</span>{item.path === '/cloud-drive' && <span className="text-[10px] text-sky-700">NEW</span>}</NavLink>)}</nav>
        <div className="border-t border-zinc-200 px-4 py-3 text-xs leading-5 text-zinc-500">{accounts.length} 个工作台账号<br />服务状态：{available ? '已连接' : '待连接'}</div>
      </div>
    </aside>}
    <main className="min-w-0 flex-1 space-y-4">
    {publicLinkId && <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-semibold">移动工作台</h1>
        <div className="flex flex-wrap items-center gap-2">
          <Link to={workspacePath('/v2/workspace/accounts')} className={button}><Plus className="h-4 w-4" />账号接入 / HAR 导入</Link>
          <Button icon={<RefreshCw size={15} />} onClick={() => { setError(''); setNotice(''); setLocalRefresh(value => value + 1) }} loading={loading} disabled={streaming || !!busy}>刷新</Button>
        </div>
      </div>
      <div className="workspace-local-nav"><Tabs activeKey={section === 'overview' ? '' : `/${section}`} items={tabs.map(tab => ({ key: tab.path, label: tab.label }))} onChange={path => navigate(workspacePath(`/v2/workspace${path}`))} /></div>
    </>}
    {section === 'commands' && readError && <button className={button} disabled={loading} onClick={() => void refresh()}>重试账号核对</button>}
    {[error, readError, historyError].map((text, index) => <PanelMessage key={index} text={text} type="error" />)}
    <PanelMessage text={notice} type="success" />
    <Suspense fallback={<OpeningView label="正在载入工作台" />}>
    {!status && readError ? null : publicLinkId && loading && !status ? <div className="flex items-center gap-2 py-10 text-sm text-zinc-500"><Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" />加载工作台…</div>
      : section === 'activities' && (enabled || !checked) ? <WorkspaceActivityDirectory enabled={enabled} publicLinkId={publicLinkId} refreshKey={refreshKey} />
      : checked && !available ? <div className="border-b border-zinc-200 py-8"><h2 className="text-base font-medium">{status?.enabled ? '工作台服务暂时离线' : '工作台尚未启用'}</h2><p className="mt-2 text-sm text-zinc-500">稍后刷新重试。原有账号与任务可继续从侧栏访问。</p></div> : <>
      {section === 'cloud-drive' && <WorkspaceCloudDrive enabled={available} publicLinkId={publicLinkId} refreshKey={refreshKey} />}
      {section === 'overview' && <div className="space-y-6">
        <div className="grid grid-cols-2 gap-4 border-b border-zinc-200 py-3 sm:grid-cols-4"><h2 className="sr-only">服务概览</h2>{[['工作台账号', accountsReady ? accounts.length : '—'], ['对话记录', ready.history ? conversations.length : '—'], ['待执行计划', ready.tasks ? tasks.filter(t => t.state === 'scheduled').length : '—'], ['服务状态', available ? '已连接' : '—']].map(([label, value]) => <div key={label}><div className="text-xs text-zinc-500">{label}</div><div className="mt-2 text-xl font-semibold text-zinc-950">{value}</div></div>)}</div>
        <div className="divide-y divide-zinc-200">{[
          { to: '/accounts', icon: Plus, title: '接入账号', detail: '手机缓存 HAR 导入、短信登录或原生凭据快照' },
          { to: '/lingxi', icon: MessageSquare, title: '开始灵犀对话', detail: '新建对话、连续发送、保留部分回复' },
          ...(canManageCommands ? [{ to: '/commands', icon: CalendarClock, title: '口令任务', detail: '每周发送、当日口令、提醒与执行记录' }] : []),
          { to: '/lingxi/tasks', icon: CalendarClock, title: '设置定时发送', detail: '定时或间隔发送，异常后暂停核对' },
          { to: '/activities', icon: LayoutList, title: publicLinkId ? '活动与查询' : '活动中心', detail: '签到、领券和业务查询入口' },
          { to: '/cloud-drive', icon: Cloud, title: '移动云盘活动', detail: '云盘会话、云朵、任务与官方活动入口' },
        ].map(item => <Link key={item.to} to={!publicLinkId && item.to === '/activities' ? '/v2/benefits' : workspacePath(`/v2/workspace${item.to}`)} className="flex items-center gap-3 py-4 hover:bg-zinc-50"><item.icon className="h-5 w-5 shrink-0 text-zinc-500" /><div className="min-w-0 flex-1"><div className="text-sm font-medium text-zinc-900">{item.title}</div><div className="mt-1 text-xs text-zinc-500">{item.detail}</div></div><ChevronRight className="h-4 w-4 shrink-0 text-zinc-400" /></Link>)}</div>
      </div>}
      {section === 'accounts' && <div className="space-y-6">
        <div className="space-y-5">
        <WorkspaceHarImport disabled={!available || !!busy || streaming} onBusy={value => setBusy(value ? 'har' : '')} onImported={async (account, verification, warning) => {
          setSelected(account.id)
          setNotice(verification.ok ? `${account.phoneMasked} 手机缓存已导入，App 与灵犀均有效` : `${account.phoneMasked} 手机缓存已加密保存`)
          setError([!verification.ok && (verification.message || '灵犀换票未完成，请在账号列表重新验证'), warning].filter(Boolean).join(' · '))
          await refresh()
        }} />
        <fieldset disabled={!available} className="grid min-w-0 gap-6 border-b border-zinc-200 pb-6 lg:grid-cols-2">
          <SmsLogin publicLink={!!publicLinkId} busy={busy} onBusy={value => {
            setBusy(value)
            if (value) { setError(''); setNotice('') }
          }} onUpdated={id => { setSelected(id); return refresh() }} accounts={accounts} />
          <div className="space-y-3"><h2 className="text-sm font-semibold text-zinc-900">现有原生凭据快照</h2><label className="block space-y-1 text-xs text-zinc-600"><span>来源账号</span><select className={input} aria-label="来源账号" disabled={!ready.candidates} value={sourceId} onChange={event => setSourceId(event.target.value)}><option value="">{!ready.candidates || candidates.length ? '选择来源账号' : '暂无可用原生凭据'}</option>{candidates.map(a => <option key={a.id} value={a.id}>{a.phoneMasked}</option>)}</select></label><button className={button} disabled={!ready.candidates || !candidates.some(a => a.id === sourceId) || !!busy} onClick={() => void action('link', async () => { const result = await request<{ account: WorkspaceAccount }>('/accounts/link', 'POST', { sourceId }); setSelected(result.account.id); setNotice('快照已接入，可验证灵犀登录态'); await refresh() })}>接入快照</button><p className="text-xs leading-5 text-zinc-500">仅使用原生 App Cookie 的快照。来源凭据由原模块维护。</p></div>
        </fieldset>
        </div>
        {!adminImport &&
        <div className="space-y-3"><h2 className="text-sm font-semibold">已接入账号</h2>{!accounts.length ? <p className="py-6 text-sm text-zinc-500">{accountsReady ? '暂无工作台账号' : '正在读取账号…'}</p> : <div className="divide-y divide-zinc-200">{accounts.map(a => <div key={a.id}
            className="flex flex-wrap items-center gap-3 py-3"><div className="min-w-[140px] flex-1"><div className="text-sm font-medium text-zinc-900">{a.phoneMasked}</div><div className="mt-1 text-xs text-zinc-500">{accountSource(a)} · {statusText[a.state] || a.state}</div></div><div className="text-xs text-zinc-500">{timeText(a.verifiedAt || a.updatedAt)}</div>{accountActions(a)}</div>)}</div>}</div>}
      </div>}
      {section === 'lingxi' && <div className="flex flex-wrap items-end gap-2 border-b border-zinc-200 pb-3">
        <h2 className="sr-only">即时对话</h2>
        <label className="block min-w-0 max-w-xs flex-1 space-y-1 text-xs text-zinc-500">
          <span className={publicLinkId ? undefined : 'sr-only'}>工作台账号</span>
          <select aria-label="工作台账号" className={input} value={selected} disabled={streaming || !!busy} onChange={event => {
            const target = event.target.value
            if (!publicLinkId && target === '@directory') navigate('/v2/modules/accounts')
            else chooseAccount(target)
          }}>
            <option value="">请选择账号</option>
            {!publicLinkId && <optgroup label="账号管理">
              <option value="@directory">前往账号中心</option>
            </optgroup>}
            {[...new Set(accounts.map(accountSource))].map(source =>
              <optgroup key={source} label={source}>{accounts.filter(a => accountSource(a) === source).map(a =>
                <option key={a.id} value={a.id}>{a.phoneMasked} · {statusText[a.state] || a.state}</option>)}</optgroup>)}
          </select>
        </label>
        {publicLinkId ? <Link to={workspacePath('/v2/workspace/accounts')} className={button}>账号接入 / HAR 导入</Link> :
          <button className={button+' lg:hidden'} onClick={()=>setChatHistory(true)} aria-expanded={chatHistory}>切换会话</button>}
      </div>}
      {section === 'lingxi' && <div data-chat-layout className="grid min-h-[420px] gap-4 lg:grid-cols-[220px_minmax(0,1fr)]">
        <aside className={publicLinkId ? 'space-y-2' : 'hidden space-y-2 lg:block'} aria-label="当前账号会话">{chatList}</aside>
        {!publicLinkId && <Drawer open={chatHistory} title={activeAccount?.phoneMasked || '会话记录'} placement="bottom" height="65dvh" onClose={()=>setChatHistory(false)}>
          <div className="space-y-2">{chatList}</div>
        </Drawer>}
        <div className="flex min-w-0 flex-col rounded-md border border-zinc-200 bg-white"><div ref={chatScroll} aria-live="polite" aria-label="对话内容" onScroll={event => { const node = event.currentTarget; followReply.current = node.scrollHeight - node.scrollTop - node.clientHeight < 72 }} className="max-h-[60vh] min-h-64 flex-1 space-y-5 overflow-y-auto p-4">
          {!messages.length && !streaming && <div className="py-12 text-center text-sm text-zinc-400">{!accountsReady ? '等待账号核对' : activeAccount ? '发送消息开始对话' : '先选择一个工作台账号'}</div>}
          {messages.map((m, index) => <div key={m.id} className="space-y-2">
            <div className="flex items-baseline justify-between gap-3 text-xs text-zinc-400"><span>你 · {timeText(m.createdAt)}</span><span>{statusText[m.state] || m.state}</span></div>
            <div className="whitespace-pre-wrap break-words text-sm leading-6 text-zinc-900">{m.input}</div>
            <Reply text={m.output} cards={m.cards} total={m.cardCount} onReady={index === messages.length - 1 ? scrollToReply : undefined} />
            {m.error && <div className="text-xs text-red-700">{m.error.message}</div>}
          </div>)}
          <Reply live text={live} cards={liveCards} total={cards} onReady={scrollToReply} />
          {streaming && <div role="status" className="flex items-center gap-2 text-xs text-zinc-500"><Loader2 className="h-3 w-3 animate-spin motion-reduce:animate-none" />正在接收{cards ? ` · ${cards} 张卡片` : ''}…</div>}
        </div><form onSubmit={event => { event.preventDefault(); void send() }} className="space-y-2 border-t border-zinc-200 p-3"><textarea aria-label="对话消息" onFocus={event=>{ if (window.matchMedia('(max-width: 767px)').matches) event.currentTarget.form?.scrollIntoView({ block: 'nearest' }) }} className={`${input} min-h-24 resize-y`} value={draft} disabled={streaming || !activeAccount || otherAccount} maxLength={2000} onChange={event => setDraft(event.target.value)} placeholder="输入消息" /><div className="flex items-center justify-between"><span className="text-xs text-zinc-400">{draft.length} / 2000</span>{streaming ? <button type="button" className={button} onClick={() => { if (liveConversation.current) void request(`/lingxi/conversations/${liveConversation.current}/stop`, 'POST', {}).catch(() => undefined); controller.current?.abort() }}><Square className="h-3.5 w-3.5" />停止接收</button> : <button className={primary} disabled={!draft.trim() || !chatReady || !!busy}><Send className="h-4 w-4" />发送</button>}</div></form></div>
      </div>}
      {section === 'commands' && (!checked || canManageCommands ? <WorkspaceCampaign onAccountsStale={refresh} authorized={canManageCommands} accounts={accounts} accountsReady={accountsReady} showTitle={!!publicLinkId} /> : <div className="border-b border-zinc-200 py-8"><h2 className="text-base font-medium">没有口令任务权限</h2><p className="mt-2 text-sm text-zinc-500">请使用 admin 管理员或已授权的 ZevinGunn 公开用户进入。</p></div>)}
      {section === 'lingxi/tasks' && <WorkspaceTasks accountsReady={accountsReady} tasksReady={available && !!ready.tasks} accounts={accounts} tasks={tasks} onRefresh={refresh} onOpen={task => { const query = new URLSearchParams({ account: task.accountId, conversation: task.conversationId || '' }); if (publicLinkId) query.set('publicLinkId', publicLinkId); navigate(`/v2/workspace/lingxi?${query.toString()}`) }} />}
      {section === 'history' && <div className="divide-y divide-zinc-200"><h2 className="sr-only">对话记录</h2>{!conversations.length && !readError && ready.history && <p className="py-8 text-sm text-zinc-500">暂无对话记录</p>}{conversations.map(c => <button key={c.id} className="flex w-full items-center gap-3 py-4 text-left hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-45" disabled={streaming} onClick={() => chooseConversation(c)}><MessageSquare className="h-4 w-4 shrink-0 text-zinc-500" /><div className="min-w-0 flex-1"><div className="text-sm font-medium">{accountName(c.accountId)}</div><div className="mt-1 text-xs text-zinc-500">对话 {c.id.slice(-6)} · {timeText(c.updatedAt)}</div></div><ChevronRight className="h-4 w-4 text-zinc-400" /></button>)}</div>}
    </>}
    </Suspense>
    </main>
  </div>
}
