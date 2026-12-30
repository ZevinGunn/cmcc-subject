import PanelMessage from '../../components/PanelMessage'
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import dayjs from 'dayjs'
import { DatePicker, Modal, Radio, Input, Switch } from 'antd'
import { Link, useSearchParams } from 'react-router-dom'
import { logsHref } from '../../lib/activityLedger'
import { Bell, Play, RefreshCw, Save, Search } from 'lucide-react'
import { workspaceRequest as request, onWorkspaceAccountsChanged, verifyWorkspaceAccount, type WorkspaceAccount } from '../../lib/workspaceApi'
import { usePanelControls } from '../../components/PanelProvider'
import {
  campaignTiming, campaignRoster, planName, planProblem, plansFor, shiftStart, stamp, states, windowHint,
  type CampaignSettings, type Plan, type CampaignPool, type Snapshot,
} from '../../lib/campaign'
import { formatBeijingDateTime } from '../../lib/format'
import { WorkspaceTimePicker } from './WorkspaceTimePicker'

const readCampaignPool = (signal?: AbortSignal) =>
  request<CampaignPool>('/lingxi/campaign/accounts', 'GET', undefined, signal)

const week = ['一', '二', '三', '四', '五', '六', '日']
const field = 'min-h-11 w-full min-w-0 rounded-md border border-zinc-300 bg-white px-3 py-2 text-base text-zinc-900 focus:border-blue-600 focus:outline-none focus:ring-1 focus:ring-blue-600'
const buttonBase = 'inline-flex min-h-11 items-center justify-center gap-2 rounded-md border px-3 text-sm font-medium disabled:opacity-45'
const button = `${buttonBase} border-zinc-300 bg-white text-zinc-700 active:bg-zinc-100`
const primary = `${buttonBase} border-blue-600 bg-blue-600 text-white active:bg-blue-800`
const CampaignHistory = lazy(() => import('./CampaignHistory'))

export default function WorkspaceCampaign({ accounts, showTitle = false, accountsReady = true, authorized = true, onAccountsStale }: { accounts: WorkspaceAccount[]; onAccountsStale?: () => void; showTitle?: boolean; accountsReady?: boolean; authorized?: boolean }) {
  const { isLive, refreshVersion } = usePanelControls()
  const [data, setSnapshot] = useState<Snapshot | null>(null), [settings, setSettings] = useState<CampaignSettings | null>(null)
  const [params] = useSearchParams()
  const requestedPlan = params.get('planId') || 'weekly'
  const [planId, setPlanId] = useState(requestedPlan)
  const initialTab = params.get('tab')
  const [historyVersion, setHistoryVersion] = useState(0)
  const pagedHistory = useRef(false)
  const drafts = useRef(new Map<string, Plan['phrase']>())
  const [phraseRevision, setPhraseRevision] = useState<number>()
  const [checkedPool, setCheckedPool] = useState<CampaignPool | null>(null)
  const poolEpoch = useRef(0)
  const saveRead = useRef<AbortController | null>(null)
  const [poolVersion, setPoolVersion] = useState(0)
  const [poolMessage, setPoolMessage] = useState('')
  const checking = useRef<AbortController | null>(null)
  useEffect(() => () => checking.current?.abort(), [])
  const originalSelection = useRef(new Set<string>())
  const [poolFailed, setPoolFailed] = useState(false)
  const plans = data ? plansFor(data) : []
  const creating = planId === 'new'
  const current = plans.find(plan => plan.planId === planId)
  const snapshot = data && (current ? { ...data, ...current } : data)
  const orderedPlans = data ? plans.map(row => ({ row, timing: campaignTiming(row.settings, data.serverTime) }))
    .sort((a, b) => Number(!a.row.settings.enabled || a.timing.status === '已结束') -
      Number(!b.row.settings.enabled || b.timing.status === '已结束') ||
      a.timing.start - b.timing.start || a.row.planId.localeCompare(b.row.planId)) : []
  const scope = planId === 'weekly' ? {} : { planId }
  const [phrase, setPhrase] = useState(''), [date, setDate] = useState(''), [testAccount, setTestAccount] = useState('')
  const [view, setView] = useState<'today' | 'records' | 'notifications'>(initialTab === 'records' || initialTab === 'notifications' ? initialTab : 'today')
  useEffect(() => { setView(initialTab === 'records' || initialTab === 'notifications' ? initialTab : 'today') }, [initialTab])
  const [editor, setEditor] = useState<'settings' | 'phrase' | null>(null)
  const [accountSearch, setAccountSearch] = useState('')
  const [fixed, setFixed] = useState(false)
  const [busy, setBusy] = useState(''), [error, setError] = useState(''), [notice, setNotice] = useState('')
  const initialized = useRef(false), isLoading = useRef(false)
  const pendingRead = useRef<AbortController | null>(null)
  useEffect(() => {
    initialized.current = false
    return () => {
      pendingRead.current?.abort()
      isLoading.current = false
    }
  }, [requestedPlan])

  const togglePending = useRef(false)
  const [pendingToggle, setPendingToggle] = useState<{ id: string; enabled: boolean } | null>(null)
  const epoch = useRef(0)
  const refresh = useCallback(async () => {
    const token = epoch.current
    if (!authorized || isLoading.current || togglePending.current) return
    isLoading.current = true
    const controller = new AbortController()
    pendingRead.current = controller
    try {
      await Promise.resolve()
      if (controller.signal.aborted) return
      const incoming = await request<Snapshot>('/lingxi/campaign?view=summary', 'GET', undefined, controller.signal)
      if (token !== epoch.current || controller.signal.aborted) return
      pagedHistory.current = Boolean(incoming.pagedHistory)
      setSnapshot(incoming)
      if (!initialized.current) {
        const row = plansFor(incoming).find(plan => plan.planId === requestedPlan) || plansFor(incoming)[0]
        setPlanId(row.planId)
        setSettings(row.settings); setPhrase(row.phrase.message); setDate(row.phrase.date); setPhraseRevision(row.phrase.revision)
        initialized.current = true
      }
      setError(previous => previous.startsWith('刷新失败：') ? '' : previous)
    } catch (failure) { if (!controller.signal.aborted && token === epoch.current) setError(`刷新失败：${failure instanceof Error ? failure.message : '请稍后重试'}`) }
    finally { if (pendingRead.current === controller) isLoading.current = false }
  }, [authorized, requestedPlan])

  const running = data?.testing || data?.runs?.some(run => ['scheduled', 'running'].includes(run.state)) ||
    data?.tasks.some(task => ['scheduled', 'running'].includes(task.state))
  useEffect(() => { void refresh() }, [refreshVersion, refresh])
  useEffect(() => {
    if (!authorized || !isLive || view !== 'today') return
    const timer = window.setInterval(() => { if (!document.hidden) void refresh() }, running ? 3000 : 30000)
    return () => window.clearInterval(timer)
  }, [view, refresh, isLive, running])

  // 刷新只替换账号状态，草稿记录用户的选择意图，保存时才取有效交集。
  useEffect(() => {
    if (editor !== 'settings' || !authorized) return
    const controller = new AbortController()
    const { signal } = controller
    let reading = false, queued = false
    let debounce: number | undefined
    async function readAccounts() {
      if (signal.aborted) return
      if (reading) { queued = true; return }
      reading = true
      const sequence = ++poolEpoch.current
      try {
        const pool = await readCampaignPool(signal)
        if (signal.aborted || queued || sequence !== poolEpoch.current) return
        setCheckedPool(pool)
        setPoolFailed(false)
      } catch {
        if (!signal.aborted && !queued && sequence === poolEpoch.current) {
          setCheckedPool(null)
          setPoolFailed(true)
        }
      } finally {
        reading = false
        if (queued) { queued = false; void readAccounts() }
      }
    }
    void readAccounts()
    const refreshVisible = () => { if (isLive && !document.hidden) void readAccounts() }
    const unsubscribe = onWorkspaceAccountsChanged(() => {
      // 合并批量更新通知。正在读取时，最后一次变更也要再查一次。
      window.clearTimeout(debounce)
      debounce = window.setTimeout(refreshVisible, 180)
    })
    const timer = isLive ? window.setInterval(() => { if (!reading && !saveRead.current) refreshVisible() }, 10000) : undefined
    window.addEventListener('focus', refreshVisible)
    document.addEventListener('visibilitychange', refreshVisible)
    return () => {
      controller.abort()
      poolEpoch.current++
      saveRead.current?.abort()
      unsubscribe()
      window.clearTimeout(debounce)
      window.clearInterval(timer)
      window.removeEventListener('focus', refreshVisible)
      document.removeEventListener('visibilitychange', refreshVisible)
    }
  }, [authorized, editor, planId, refreshVersion, poolVersion, isLive])

  const roster = checkedPool && settings ? campaignRoster(checkedPool, settings.accountIds, originalSelection.current) : null
  const validIds = roster?.ids
  const selectedIds = roster?.selectedIds ?? []
  const unavailableCount = roster && settings ? settings.accountIds.length - selectedIds.length : 0
  const pendingCaptures = roster?.pending ?? []

  const today = snapshot?.serverTime.slice(0, 10) || ''
  const problem = editor && settings && snapshot && (
    (!settings.runDate && date !== today && '北京时间已跨日，请重新打开计划。') ||
    (editor === 'settings' && (fixed && settings.burstCount > 1 && !settings.intervalMs
      ? '请填写大于 0 的发送间隔。' : planProblem({ ...settings, accountIds: selectedIds }, snapshot.serverTime)))
  )

  function openPlan(row: Plan, target: typeof editor) {
    drafts.current.clear()
    setFixed(!!row.settings.intervalMs)
    setAccountSearch('')
    setPlanId(row.planId)
    setCheckedPool(null)
    setPoolFailed(false)
    setPoolMessage('')
    originalSelection.current = new Set(row.settings.accountIds)
    setSettings(row.settings)
    setDate(row.phrase.date)
    setPhrase(row.phrase.message)
    setPhraseRevision(row.phrase.revision)
    setTestAccount('')
    setNotice('')
    setError('')
    setEditor(target)
  }

  const returnId = useRef('weekly')
  function createPlan() {
    returnId.current = planId
    openPlan({ planId: 'new', settings: { name: '', enabled: true, weekdays: [2,4], accountIds: [],
      startTime: '09:49:05.000', endTime: '09:49:10.000', burstCount: 5 },
      phrase: { date: today, message: '', revision: 0 } }, 'settings')
  }

  function closeEditor() {
    if (!busy) openPlan(current || plans.find(p => p.planId === returnId.current) || plans[0], null)
  }

  async function changeDate(runDate: string) {
    if (!settings || busy) return
    const target = runDate || today
    if (target !== date) {
      drafts.current.set(date, { date, message: phrase, revision: phraseRevision })
      const cached = drafts.current.get(target)
      setError('')
      setBusy('date')
      try {
        const next = cached || (creating ? { date: target, message: '', revision: 0 } :
          await request<Plan['phrase']>('/lingxi/campaign/phrase-for-date', 'POST', { ...scope, date: target }))
        if (next.date !== target) throw new Error('请重新选择日期')
        setDate(target)
        setPhrase(next.message)
        setPhraseRevision(next.revision)
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : '读取口令失败，请重新选择日期')
        return
      } finally { setBusy('') }
    }
    setSettings({ ...settings, runDate, weekdays: settings.weekdays.length ? settings.weekdays : [2, 4] })
  }

  async function savePlan() {
    if (!settings || problem || !phrase.trim() || !validIds) return
    // 状态在打开草稿后可能发生变化，不能拿旧交集覆盖刚恢复的原选号码。
    const seq = ++poolEpoch.current
    const controller = new AbortController()
    saveRead.current = controller
    let latest: CampaignPool
    try { latest = await readCampaignPool(controller.signal) }
    finally { saveRead.current = null }
    if (controller.signal.aborted || seq !== poolEpoch.current) throw new Error('账号状态正在更新，请核对后再保存。')
    setCheckedPool(latest)
    const { selectedIds: confirmed, originalAvailable } = campaignRoster(latest, settings.accountIds, originalSelection.current)
    if (confirmed.length !== selectedIds.length || confirmed.some((id, i) => id !== selectedIds[i])) {
      throw new Error('参与账号的授权状态已变化，已更新勾选。请核对后再保存。')
    }
    const saved = await request<Snapshot>('/lingxi/campaign', 'POST', {
      ...settings, accountIds: selectedIds, planId, weekdays: settings.runDate ? [] : settings.weekdays,
      intervalMs: fixed && settings.burstCount > 1 ? settings.intervalMs : 0,
      phrase: { date, message: phrase, revision: phraseRevision },
    })
    const row = plansFor(saved).find(plan => plan.planId === (saved.savedPlanId || planId))
    if (!row || creating && !saved.savedPlanId) throw new Error('没有收到计划保存确认，请刷新核对')
    epoch.current++
    setSnapshot(saved)
    openPlan(row, null)
    if (row.settings.accountIds.some(id => !eligibleIds.has(id))) onAccountsStale?.()
    const removed = (saved.removedAccounts || 0) + (current ? Math.max(0, current.settings.accountIds.length - originalAvailable) : 0)
    setNotice((row.settings.runDate ? '指定日期计划已保存' : '每周计划已保存') + (removed ? '，已剔除 ' + removed + ' 个无效或重复账号' : ''))
  }

  async function savePhrase() {
    if (problem || !phrase.trim()) return
    const result = await request<{phrase: Plan['phrase']}>('/lingxi/campaign/phrase', 'POST',
      { ...scope, date, message: phrase, revision: phraseRevision })
    epoch.current++
    setPhrase(result.phrase.message)
    setPhraseRevision(result.phrase.revision)
    setSnapshot(prev => prev && ({ ...prev, phrase: planId === 'weekly' ? result.phrase : prev.phrase,
      plans: prev.plans?.map(p => p.planId === planId ? { ...p, phrase: result.phrase } : p) }))
    setEditor(null)
    setNotice(settings?.runDate ? '指定日期口令已保存' : '当日口令已保存')
  }

  async function act(key: string, work: () => Promise<void>, refreshAfter = true) {
    if (busy) return
    setBusy(key); setError(''); setNotice('')
    try { await work(); setHistoryVersion(v => v + 1); if (refreshAfter) await refresh() }
    catch (failure) { setError(failure instanceof Error ? failure.message : '操作失败，请稍后重试') }
    finally { setBusy('') }
  }

  const eligible = accounts.filter(account => account.state !== 'disabled')
  async function verifyPending() {
    if (checking.current || !pendingCaptures.length) return
    const batch = new AbortController()
    checking.current = batch
    let failed = 0, syncPending = 0
    try {
      for (const account of pendingCaptures) {
        if (batch.signal.aborted) return
        setPoolMessage('正在核验 ' + account.phoneMasked)
        try {
          const { verification, moduleSync, activitySync } = await verifyWorkspaceAccount(account)
          if (moduleSync?.ok === false || activitySync?.ok === false) syncPending++
          if (!verification.ok) failed++
        } catch { failed++ }
      }
      if (batch.signal.aborted) return
      const summary = failed ? `${failed} 个号码未确认，请查看各号码状态。` : '核验完成，未修改计划。'
      setPoolMessage(summary + (syncPending ? `${syncPending} 个号码的账号中心或活动同步未确认。` : ''))
      setCheckedPool(null)
      setPoolVersion(v => v + 1)
    } finally { checking.current = null }
  }
  const name = (id: string) => !accountsReady ? '账号待核对' : accounts.find(account => account.id === id)?.phoneMasked || '已移除账号'
  const savedPhraseReady = Boolean(current && today && current.phrase.date === today && current.phrase.message.trim())
  const savedIds = new Set(snapshot?.settings.accountIds || [])
  const selected = eligible.filter(a => savedIds.has(a.id))
  const harCount = selected.filter(a => a.credentialKind === 'mobile_cache').length
  const smsCount = selected.filter(a => a.credentialKind === 'sms' || a.source === 'sms').length
  const eligibleIds = new Set(eligible.map(a => a.id))
  const runs = snapshot?.runs || []
  const activeQuery = runs.find(run => run.kind === 'prize-query' && ['scheduled', 'running'].includes(run.state))

  const testing = snapshot?.testing || snapshot?.tasks.some(t => t.isTest && ['scheduled','running'].includes(t.state))
  function testBlock(row: Plan) {
    if (!accountsReady) return '账号待核对'
    if (!row.settings.enabled) return '计划已关闭'
    if (!row.phrase.message.trim()) return '请先填写口令'
    if (!row.settings.accountIds.length) return '请先选择参与账号'
    if (row.settings.accountIds.some(id => !eligibleIds.has(id))) return '有账号已停用或移除，请编辑计划'
    if (!snapshot?.notificationsEnabled) return '请先启用 PushPlus'
    if (testing) return '请等待当前测试完成'
    return ''
  }

  function testPlan(row: Plan) {
    if (busy || testBlock(row)) return
    openPlan(row, null)
    void act('test-all', async () => {
      const result = await request<{ accountIds: string[]; scheduledAt: string }>('/lingxi/campaign/test-all', 'POST', {
        planId: row.planId, revision: row.settings.revision,
        phraseDate: row.phrase.date, phraseRevision: row.phrase.revision,
      })
      setNotice('「' + planName(row) + '」已安排 ' + result.accountIds.length + ' 个账号，每号一次。' +
        stamp(result.scheduledAt) + ' 测试，完成后推送结果。')
    })
  }

  function togglePlan(row: Plan, enabled: boolean) {
    if (busy) return
    epoch.current++
    togglePending.current = true
    setPendingToggle({ id: row.planId, enabled })
    void act('enabled-' + row.planId, async () => {
      const saved = await request<Snapshot>('/lingxi/campaign/enabled', 'POST', {
        planId: row.planId, revision: row.settings.revision, enabled,
      })
      epoch.current++
      setSnapshot(saved)
      const updated = plansFor(saved).find(plan => plan.planId === planId)
      if (updated) setSettings(updated.settings)
      setNotice('「' + planName(row) + '」' + (enabled ? '已开启' : '已关闭，停止后续发送'))
    }, false).finally(() => { togglePending.current = false; setPendingToggle(null) })
  }

  return <div className="campaign-console w-full space-y-5 pb-6" data-workspace-campaign>
    {showTitle && <header className="campaign-toolbar">
      <div><h1 className="mb-1 text-lg font-semibold text-zinc-950">口令任务</h1>
        <p className="text-xs text-zinc-500">北京时间 · {snapshot ? stamp(snapshot.serverTime) : '连接中'}</p>
      </div>
      <button className={button} aria-label="刷新口令任务" onClick={() => void refresh()}><RefreshCw className="h-4 w-4" /></button>
    </header>}
    {(!showTitle || snapshot) && <div className={showTitle ? undefined : 'campaign-nav'}><div role="tablist" onKeyDown={event => {
      if (!['ArrowLeft','ArrowRight'].includes(event.key)) return
      const tabs = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
      const current = tabs.findIndex(tab => tab.getAttribute('aria-selected') === 'true')
      const next = tabs[(current + (event.key === 'ArrowRight' ? 1 : tabs.length-1)) % tabs.length]
      event.preventDefault(); next.focus(); next.click()
    }} aria-label="口令管理视图" className="campaign-tabs">{([['today', '口令与状态'], ['records', '执行记录'], ['notifications', '推送记录']] as const).map(([key, label]) => <button key={key} role="tab" tabIndex={view === key ? 0 : -1} aria-selected={view === key} className={`${buttonBase} flex-1 ${view === key ? 'border-blue-600 bg-blue-50 text-blue-700' : 'border-zinc-300 bg-white text-zinc-700'}`} onClick={() => setView(key)}>{label}</button>)}</div>
      {!showTitle && authorized && <Link className="mr-auto p-2 text-sm text-blue-700" to={logsHref('commands')}>执行日志</Link>}
      {!showTitle && <p>上次同步（北京时间）<time className="inline-block min-w-[18ch]" dateTime={snapshot?.serverTime}>{snapshot ? stamp(snapshot.serverTime) : "—"}</time></p>}
    </div>}
    {!editor && <PanelMessage type="error" text={error} />}
    <PanelMessage type="success" text={notice} />
    {view === 'today' && (!showTitle || snapshot) && <section className="command-plans" aria-label="定时计划列表" aria-busy={!snapshot && !error}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">定时计划 · {snapshot ? plans.length : "—"}</h2>
          <button type="button" className={primary} disabled={!snapshot || !settings || !!busy || !accountsReady} onClick={createPlan}>新增计划</button>
        </div>
        <p className="mt-2 text-xs leading-5 text-zinc-600">开始前 10 分钟自动测试并推送预热结果，正式任务仅发送给预热通过的账号。一键测试在下一分钟整分按原名单每号发送一次。收到回复后仍需核对同一来源的 App 登录，才能参加定时任务。</p>
        <table aria-label="灵犀口令定时计划">
          <thead><tr><th>计划</th><th className="command-enabled-column">启用</th><th>执行日期</th><th>发送时间（北京）</th><th>账号 × 次数</th><th>执行口令</th><th>操作</th></tr></thead>
          <tbody>{orderedPlans.map(({ row, timing }) => {
            const config = row.settings
            const blocked = testBlock(row)
            const latestTest = runs.find(run => run.kind === 'test' && run.planId === row.planId &&
              run.phraseDate === row.phrase.date && run.phraseRevision === row.phrase.revision &&
              run.planRevision === config.revision)
            const ended = timing.status === '已结束'
            return <tr key={row.planId} aria-current={row.planId === planId ? 'true' : undefined}>
              <th scope="row"><button disabled={!!busy} aria-label={'选择 '+planName(row)} onClick={() => openPlan(row,null)}>{planName(row)}</button>
                <small>{timing.status}</small></th>
              <td data-label="启用" className="command-enabled-column"><div className="command-plan-state"><Switch aria-label={'计划开关 '+planName(row)} checked={pendingToggle?.id === row.planId ? pendingToggle.enabled : config.enabled}
                  checkedChildren="开" unCheckedChildren="关" loading={busy === 'enabled-' + row.planId}
                  disabled={!!busy || (!accountsReady || !!ended) && !config.enabled} onChange={enabled => togglePlan(row, enabled)} />
                  </div></td>
              <td data-label="执行日期">{config.runDate ? <>{config.runDate}<small>仅一次</small></> : '每周'+[...config.weekdays].sort().map(d => week[d-1]).join('、')}</td>
              <td data-label="发送时间">{config.startTime}<small>至 {config.endTime < config.startTime && '次日 '}{config.endTime}</small></td>
              <td data-label="账号 × 次数">{config.accountIds.length} × {config.burstCount}
                <small>{config.burstCount === 1 ? '每号一次' : config.intervalMs ? '间隔 '+config.intervalMs+' ms' : '均匀分布'}</small></td>
              <td data-label="执行口令"><span title={row.phrase.message}>{row.phrase.message || '待填写'}</span><small>{config.runDate ? '指定日' : today}</small>
                {latestTest && <small className="command-test-summary">最近测试 · {latestTest.testSummary || states[latestTest.state] || '待确认'}</small>}</td>
              <td className="command-actions"><div>
                <button aria-label={'一键测试 '+planName(row)} title={blocked || '每个账号发送一次已保存的口令'}
                  disabled={!!busy || !!blocked} onClick={() => testPlan(row)}>一键测试</button>
                <button disabled={!!busy || !!ended} onClick={()=>openPlan(row,'phrase')} aria-label={planName(row)+(config.runDate ? ' 的指定日期口令' : ' 的当日口令')}>口令</button>
                <button disabled={!!busy || !accountsReady} onClick={()=>openPlan(row,'settings')} aria-label={'编辑 '+planName(row)}>编辑</button>
              </div>{blocked && <small>{blocked}</small>}</td>
            </tr>
          })}</tbody>
        </table>
      </section>}
    {!settings || !snapshot ? <p role="status" className={showTitle ? 'py-8 text-sm text-zinc-500' : 'sr-only'}>{error ? '暂未取得任务配置' : '正在读取任务配置…'}</p> : <>
      <div className="campaign-operation-grid" hidden={view !== 'today'}>
        <section hidden={view !== 'today'} className="space-y-3 border-b border-zinc-200 pb-5" aria-label="发送测试"><h3 className="text-sm font-semibold">发送测试 · {current && planName(current)}</h3><div className="space-y-2"><p className="text-xs leading-5 text-zinc-500">{!accountsReady ? '账号名单核对中。' : <>一键测试使用已保存计划中的 {savedIds.size} 个账号，其中 HAR {harCount} 个，短信登录 {smsCount} 个，其他或不可用 {savedIds.size - harCount - smsCount} 个。登录状态以发送前验证为准。</>}</p>
        {!savedPhraseReady && <p className="text-xs text-amber-700">{snapshot.phrase.date !== today
          ? '提前验证指定日期的口令，请使用表格里的“一键测试”。单账号测试和奖品查询仅限当天。'
          : '请先保存今天的灵犀口令。'}</p>}
        </div>
        <div className="flex flex-col gap-2 sm:flex-row"><select aria-label="测试账号" className={field} value={testAccount} onChange={event => setTestAccount(event.target.value)}><option value="">选择一个测试号码</option>{eligible.map(account => <option key={account.id} value={account.id}>{account.phoneMasked}</option>)}</select><button className={`${button} shrink-0`} disabled={!accountsReady || !!busy || !testAccount || !savedPhraseReady} onClick={() => { if (window.confirm(`向 ${name(testAccount)} 真实发送一次已保存的当天口令？`)) void act('test', async () => { await request('/lingxi/campaign/test', 'POST', { accountId: testAccount, message: snapshot.phrase.message }); setNotice('单次测试已安排，将在约 5 秒后发送') }) }}><Play className="h-4 w-4" />单账号测试</button></div><div className="flex flex-wrap items-center justify-between gap-2"><span className="text-xs text-zinc-500">{snapshot.notificationsEnabled ? 'PushPlus 已启用' : 'PushPlus 未启用，请在通知设置中配置'}</span><button className={button} disabled={!!busy || !snapshot.notificationsEnabled} onClick={() => void act('notify', async () => { await request('/lingxi/campaign/test-notification', 'POST', {}); setNotice('示例通知已排队，可在下方查看提交状态') })}><Bell className="h-4 w-4" />测试推送</button></div></section><section hidden={view !== 'today'} className="space-y-3 border-b border-zinc-200 pb-5" aria-label="奖品查询">
        <div className="flex flex-wrap items-center justify-between gap-2"><h3 className="text-sm font-semibold">奖品查询</h3><span className="text-xs text-zinc-500">{snapshot.settings.accountIds.length} 个号码 · 每号一次</span></div>
        <p className="text-xs leading-5 text-zinc-500">使用已保存的当天口令，逐号等待完整回复，全部结束后通过 PushPlus 汇总推送。</p>
        <button className={`${button} w-full`} disabled={!accountsReady || !!busy || !!activeQuery || !savedPhraseReady || !snapshot.settings.accountIds.length || !snapshot.notificationsEnabled} onClick={() => void act('query-prizes', async () => { const result = await request<{ accountIds: string[] }>('/lingxi/campaign/query-prizes', 'POST', scope); setNotice(`已安排 ${result.accountIds.length} 个账号逐号查询奖品，全部结束后推送结果`) })}><Search className="h-4 w-4" />{busy === 'query-prizes' ? '正在安排查询…' : activeQuery ? '奖品查询中…' : '查询全部账号奖品'}</button>
        {activeQuery && <p role="status" className="text-xs text-zinc-600">已完成 {activeQuery.completedCount || 0}/{activeQuery.accountCount} 个号码</p>}
      </section></div>
      <Modal open={!!editor} centered width={editor === 'settings' ? 700 : 480}
        title={editor === 'settings' ? (creating ? '新增计划' : '编辑计划') : (current && planName(current)) + ' · 口令'}
        onCancel={closeEditor} maskClosable={false} closable={!busy} className="command-editor"
        footer={<div className="command-footer">
          {(error || problem) && <p role="alert">{error || problem}</p>}
          <button className={button} disabled={!!busy} onClick={closeEditor}>取消</button>
          <button className={primary} disabled={!!busy || (editor === 'settings' && (!accountsReady || !validIds)) || !!problem || !phrase.trim() || (editor === 'settings' && settings.name?.trim() === '')}
            onClick={() => void (editor === 'settings' ? act('settings', savePlan) : act('phrase', savePhrase))}>
            <Save size={16} />{busy === 'date' ? '读取口令中…' : busy ? '保存中…' : editor === 'settings' ? '保存计划' : '保存口令'}
          </button>
        </div>}>
        {editor && <fieldset className="command-fields min-w-0" key={editor + planId} disabled={!!busy}>
        {editor === 'settings' && <>
        <div className="flex items-center justify-between gap-3"><label className="min-w-0 flex-1 text-sm font-medium">计划名称
          <input aria-label="计划名称" maxLength={40} className={field} disabled={!!busy} placeholder="例如 周四上午" value={settings.name ?? '默认计划'} onChange={e => setSettings({...settings,name:e.target.value})} />
        </label><label className="flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" checked={settings.enabled} onChange={event => setSettings({ ...settings, enabled: event.target.checked })} className="h-4 w-4" />启用计划</label></div>
          <div className="command-rule">
            <Radio.Group aria-label="执行方式" optionType="button" buttonStyle="solid" value={settings.runDate ? 'once' : 'weekly'}
              onChange={e => changeDate(e.target.value === 'once' ? today : '')}
              options={[{ label: '每周重复', value: 'weekly' }, { label: '指定日期', value: 'once' }]} />
            {settings.runDate ? <DatePicker aria-label="执行日期" inputReadOnly allowClear={false}
                value={dayjs(settings.runDate)} disabledDate={d => d.format('YYYY-MM-DD') < today}
                onChange={d => d && changeDate(d.format('YYYY-MM-DD'))} />
              : <div className="flex flex-wrap gap-1" role="group" aria-label="执行星期">{week.map((label, index) => <button key={label} className={`${buttonBase} flex-1 px-2 ${settings.weekdays.includes(index + 1) ? 'border-blue-600 bg-blue-50 text-blue-700' : 'border-zinc-300 bg-white text-zinc-700'}`} aria-pressed={settings.weekdays.includes(index + 1)} onClick={() => setSettings({ ...settings, weekdays: settings.weekdays.includes(index + 1) ? settings.weekdays.filter(day => day !== index + 1) : [...settings.weekdays, index + 1] })}>{label}</button>)}</div>}
          </div>
          <div className="command-clocks">
            <WorkspaceTimePicker label="开始时间" value={settings.startTime} onChange={value => setSettings(shiftStart(settings, value))} disabled={!!busy} />
            <WorkspaceTimePicker label="结束时间" value={settings.endTime} onChange={endTime => setSettings({ ...settings, endTime })} disabled={!!busy} />
          </div>
          <div className="command-frequency">
            <label>每号发送次数
              <select aria-label="每号发送次数" className={field} value={settings.burstCount} onChange={e => setSettings({ ...settings, burstCount: Number(e.target.value) })}>
                {Array.from({length:10}, (_, i) => <option key={i} value={i+1}>{i+1} 次</option>)}
              </select>
            </label>
            {settings.burstCount > 1 && <>
              <label>发送频率
                <select aria-label="发送频率" className={field} value={fixed ? 'fixed' : 'auto'} onChange={e => setFixed(e.target.value === 'fixed')}>
                  <option value="auto">窗口内均分</option><option value="fixed">固定间隔</option>
                </select>
              </label>
              {fixed && <label>间隔（毫秒）
                <input type="number" min={1} step={1} inputMode="numeric" className={field} value={settings.intervalMs || ''}
                  onChange={e => setSettings({ ...settings, intervalMs: Number(e.target.value) })} />
              </label>}
            </>}
          </div>
          <p aria-live="polite">{windowHint(settings)}发送窗口为 1 至 30 秒，跨天沿用开始日口令。</p>
        </>}
        <div>
          <label className="text-sm font-medium">{date} 口令 <span className="text-xs text-red-700">必填</span>
            <textarea required aria-label="当日口令" disabled={!!busy} className={field + ' block resize-y'} rows={editor === 'settings' ? 2 : 4}
              maxLength={2000} value={phrase} onChange={e => setPhrase(e.target.value)} placeholder="填写执行口令" />
          </label>
          <p>{settings.runDate ? '仅在指定日期执行一次。' : '每个开始日请单独填写口令。'}启用后推送计划，预热和执行结束后分别推送结果。</p>
        </div>
        {editor === 'settings' && <>
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-500">
            <span>参与账号 · 已选 {validIds ? selectedIds.length : '—'}</span>
            <button type="button" className="min-h-10 text-blue-700 disabled:text-zinc-500" disabled={!validIds?.length}
              onClick={() => setSettings({ ...settings, accountIds: validIds || [] })}>
              {validIds ? '仅选 App 与灵犀均有效（' + validIds.length + '）' : '正在核对账号中心'}
            </button>
            <button type="button" className="min-h-10 px-1 text-blue-700" onClick={() => setPoolVersion(v => v + 1)}>重新核对</button>
            <button type="button" className="min-h-10 px-1 text-blue-700" disabled={!settings.accountIds.length}
              onClick={() => setSettings({ ...settings, accountIds: [] })}>清空选择</button>
          </div>
          {checkedPool && roster && <div className="flex flex-wrap justify-between gap-x-3 gap-y-1 text-xs text-zinc-600">
            <span>{!creating && <>原计划可选 {roster.originalAvailable}/{originalSelection.current.size} · </>}全部可选 {roster.ids.length} 个号码</span>
            <span>本地核验（北京时间）{stamp(checkedPool.checkedAt).slice(0, -4)}</span>
          </div>}
          <Input allowClear aria-label="筛选账号" placeholder="按号码筛选" value={accountSearch} onChange={e => setAccountSearch(e.target.value)} />
          {poolFailed && <p role="alert">无法核对账号，请点击重新核对。已保存的名单不变。</p>}
          {unavailableCount > 0 && <p className="text-xs text-amber-800">
            有 {unavailableCount} 个所选来源暂不可用，当前保存将排除。账号中心可汇总其他来源的授权，口令须同一来源的 App 和灵犀均有效。
          </p>}
          {!!pendingCaptures.length && <div className="flex flex-wrap items-center gap-2 text-xs">
            <button type="button" className={button} onClick={() => void act('verify-selected', verifyPending, false)}>
              核验原选的 {pendingCaptures.length} 个待确认号码
            </button>
            <span className="text-zinc-500">使用缓存逐个验证 App 和灵犀，不发送短信或口令。</span>
          </div>}
          {poolMessage && <p role="status" className="text-xs text-zinc-600">{poolMessage}</p>}
          <div className="grid grid-cols-1 gap-x-4 sm:grid-cols-2">
            {(roster?.accounts ?? eligible.map(a => ({ ...a, label: '待核实', alternatives: [] as string[] }))).filter(a => a.phoneMasked.includes(accountSearch.trim())).map(account =>
              <label key={account.id} className="flex min-h-11 items-center gap-3 border-t border-zinc-100 text-sm">
                <input type="checkbox" className="h-4 w-4" disabled={!validIds?.includes(account.id)}
                  checked={selectedIds.includes(account.id)}
                  onChange={event => setSettings({ ...settings, accountIds: event.target.checked
                    ? [...settings.accountIds.filter(id => !account.alternatives.includes(id)), account.id]
                    : settings.accountIds.filter(id => id !== account.id && !account.alternatives.includes(id)) })} />
                <span>{account.phoneMasked}{account.alternatives.length > 0 &&
                  <small className="ml-1 text-zinc-500">{account.credentialKind === 'mobile_cache' ? 'HAR' : account.credentialKind === 'sms' ? '短信' : '快照'}</small>}</span>
                <span className="ml-auto text-right text-xs text-zinc-500">{account.label}
                  {'appCheckUntil' in account && account.appCheckUntil && <small className="block">App 核验至 {formatBeijingDateTime(account.appCheckUntil)}</small>}
                  {'lingxiCheckUntil' in account && account.lingxiCheckUntil && <small className="block">灵犀核验至 {formatBeijingDateTime(account.lingxiCheckUntil)}</small>}
                </span>
              </label>)}
          </div>
        </div>
        </>}
        </fieldset>}
      </Modal>
    </>}
    {view !== 'today' && (!showTitle || snapshot) && <Suspense fallback={<p role="status" className="text-sm text-zinc-500">正在加载记录…</p>}>
        <CampaignHistory view={view} name={name} snapshot={snapshot} plans={plans}
          paged={!snapshot || pagedHistory.current} busy={!snapshot || !!busy} revision={historyVersion} initialPlan={params.get('planId') || ''}
          stop={taskId => void act('stop', async () => {
            await request(`/lingxi/tasks/${taskId}/stop`, 'POST', {})
            setNotice('已停止该账号本轮任务')
          })} />
    </Suspense>}
  </div>
}
