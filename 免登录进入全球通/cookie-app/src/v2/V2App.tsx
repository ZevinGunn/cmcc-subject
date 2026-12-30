import { lazy, Suspense, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import DeferredOverlay from './components/DeferredOverlay'
import { Popover } from 'antd'
import PanelMessage from './components/PanelMessage'
import { createPanelReader, pollWhileVisible, type RefreshMode } from './lib/panelRequests'
import {
  V2Dashboard, CheckinPage, V2BenefitsPage, ModulePage, WorkspaceActivityPage,
  WorkspacePage, PublicLinksAdmin, UsersAdmin, V2AccountsPage, V2AnnouncementsPage,
  V2AuditPage, V2AutomationsPage, V2LuckyThreeDayPage, V2GlobalTelecomPage, V2BusinessPage,
  V2RetailProductQueryPage, V2UnifiedBusinessOrderPage, ActivityRecords, PanelHealth, PlanCalendar,
  NotificationCenter, V2SettingsPage, V2TasksPage,
} from './lib/panelPages'
import { PanelReadScope, usePanelRead } from './lib/usePanelRead'
import { readPool, needsActivitySync } from './lib/numberDirectory'
import { accountCenterHref, legacyModuleHref } from './lib/activityNavigation'
import { ledgerActivities, ledgerHref, ledgerPath, logActivities, logsHref, useActivityTarget } from './lib/activityLedger'
import ActivityEgressStatus from './components/ActivityEgressStatus'
import OpeningView from '@/components/OpeningView'
import V2Shell, { PanelView } from './components/V2Shell'
import { PanelRouteBoundary } from './components/PanelRouteBoundary'
import V2ConfirmDialog from './components/V2ConfirmDialog'
import { loadTaskOverview, type TaskOverview } from './lib/taskHistory'
import PanelProvider, { usePanelControls } from './components/PanelProvider'
import {
  ApiClientError,
  cancelTask,
  createTaskSchedule,
  deleteAccounts,
  deleteTaskSchedule,
  exportValidQqtTokens,
  getTask,
  loadSchedules,
  loadV2Accounts,
  startBatchTask,
  updateTaskSchedule,
} from './lib/api'
import type {
  CreateTaskScheduleInput,
  V2Account,
  V2BatchTask,
  V2Schedule,
  V2TaskType,
} from './lib/types'

type TaskDialogState = {
  type: V2TaskType
  accountIds: string[]
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiClientError) {
    return error.requestId ? `${error.message}（请求 ${error.requestId}）` : error.message
  }
  return error instanceof Error ? error.message : '请求失败'
}

const ActivityLogs = lazy(() => import('./components/ActivityLogs'))
const AccountLoginDialog = lazy(() => import('@/components/AccountLoginDialog'))
const V2AccountDrawer = lazy(() => import('./components/V2AccountDrawer'))
const V2ScheduleDialog = lazy(() => import('./components/V2ScheduleDialog'))
const V2TaskDialog = lazy(() => import('./components/V2TaskDialog'))
const V2TaskDrawer = lazy(() => import('./components/V2TaskDrawer'))
function routeNeedsAccounts(pathname: string): boolean {
  return pathname === '/v2' || pathname === '/v2/' ||
    pathname.startsWith('/v2/accounts') || pathname === '/v2/benefits' || pathname === '/v2/benefits/' ||
    pathname.startsWith('/v2/benefits/global-telecom') ||
    pathname.startsWith('/v2/business') || pathname.startsWith('/v2/product-query')
}

function routeNeedsTasks(pathname: string): boolean {
  return pathname === '/v2' || pathname === '/v2/' ||
    pathname.startsWith('/v2/tasks') || pathname.startsWith('/v2/audit')
}

function routeNeedsSchedules(pathname: string): boolean {
  return ['/v2', '/v2/', '/v2/calendar','/v2/calendar/'].includes(pathname) || pathname.startsWith('/v2/automations')
}

function usePanelList<T>(load: () => Promise<T[] | {tasks:T[];summary?:TaskOverview}>, needed: boolean, reconcile?: (rows: T[]) => void) {
  const [rows, setRows] = useState<T[]>([])
  const [overview, setOverview] = useState<TaskOverview>()
  const [loaded, setLoaded] = useState(false)
  const [loading, setLoading] = useState(needed)
  const [error, setError] = useState<string>()
  const reader = useMemo(() => createPanelReader(load, {
    loading: setLoading,
    success: value => {
      const next = Array.isArray(value) ? value : value.tasks
      if (!Array.isArray(value)) setOverview(value.summary)
      setRows(next)
      reconcile?.(next)
      setLoaded(true)
      setError(undefined)
    },
    failure: reason => setError(errorMessage(reason)),
  }), [load, reconcile])

  function commit(update: (current: T[]) => T[]) {
    setRows(update)
    setError(undefined)
    if (reader.invalidate()) void reader.refresh()
  }

  return { rows, overview, loading: loading || (needed && !loaded && !error), loaded, error, setError, commit, ...reader }
}

function taskRunning(task: V2BatchTask) {
  return task.status === 'pending' || task.status === 'running'
}

export default function V2App({ checkingAccess = false, accessIssue, canReadEgress = false }: { checkingAccess?: boolean; accessIssue?: ReactNode; canReadEgress?: boolean }) {
  const navigate = useNavigate()
  async function logout() {
    try {
      await fetch('/api/admin/logout', {
        method: 'POST',
        credentials: 'same-origin',
      })
    } finally {
      navigate('/admin-login?next=%2Fv2', { replace: true })
    }
  }

  return <PanelProvider adminPanel><V2Shell onLogout={() => void logout()}>
    {checkingAccess ? (accessIssue ?? <OpeningView label="正在确认访问权限" />) : <PanelReadScope>
      {canReadEgress && <ActivityEgressStatus />}
      <PanelContent />
    </PanelReadScope>}
  </V2Shell></PanelProvider>
}

function PendingAuthorizations() {
  const { data, failed } = usePanelRead(readPool, { dependsOnAccounts: true })
  if (!data || failed || data.unavailable?.includes('账号中心')) return null
  const numbers = data.numbers.filter(n => n.removalVersion && needsActivitySync(n))
  if (!numbers.length) return null
  return <Popover trigger="click" placement="bottomRight" title="待同步的已登录号码" content={<div style={{width:'min(320px, 72vw)'}}>
    <p className="mb-3 text-xs">选择号码，在账号中心核对登录后同步。现有定时计划保持原设置。</p>
    <div className="flex flex-wrap gap-3">{numbers.map(n =>
      <Link className="text-blue-700" key={n.id} to={'/v2/modules/accounts?number=' + encodeURIComponent(n.id)}>{n.phoneMasked}</Link>
    )}</div>
  </div>}>
    <button type="button" className="text-blue-700">待同步 {numbers.length}</button>
  </Popover>
}

function LogNav({ slug }: { slug: string }) {
  return <nav className="panel-source" aria-label="活动管理"><Link to={logsHref(slug)}>执行日志</Link></nav>
}

function ActivityRoute({ workspace = false }: { workspace?: boolean }) {
  const { pathname, search, hash } = useLocation()
  const { item, slug, isModule, ref, plan, loading, failed, retry } = useActivityTarget()
  const query = new URLSearchParams(search)
  const view = query.get('view')
  if (view === 'shared' || view === 'activity') {
    query.delete('view')
    if (slug === 'platforms' && view === 'shared') query.set('section', 'packages')
    return <Navigate replace to={{ pathname, search: query.toString(), hash }} />
  }
  if (workspace && !ref) {
    if (pathname.replace(/\/$/, '') === ledgerPath && query.get('tab') === 'logs') {
      return <ActivityLogs key={query.get('slug')} />
    }
    return <>
      {['cloud-drive', 'lingxi-tasks'].includes(slug) && <LogNav slug={slug} />}
      <WorkspacePage />
    </>
  }
  if (loading) return <OpeningView label="正在核对计划" />
  if (ref && (!plan || failed)) return <div className="panel-source" role="alert">
    {failed ? <button onClick={retry}>计划暂时无法核对，点击重试</button> : <span>此计划已变更或不可用</span>}
    <Link to={ledgerHref(slug)}>返回活动计划</Link>
  </div>
  const platforms = slug === 'platforms'
  return <>
    <nav className="panel-source" aria-label="活动管理">
      {platforms ? <>
        <Link to={pathname} aria-current={!isModule ? 'page' : undefined}>活动开关</Link>
        <Link to={pathname + '?section=packages'} aria-current={isModule ? 'page' : undefined}>活动包管理</Link>
      </> : <>
        <div className="flex flex-wrap items-center gap-4">
          {ledgerActivities.some(a => a.slug === slug) &&
            <Link to={ledgerHref(slug)}>{ref ? '返回活动计划' : '计划与记录'}</Link>}
          {!(isModule && slug === 'checkin') && logActivities.some(a => a.slug === slug) && <Link to={logsHref(slug)}>执行日志</Link>}
        </div>
        {plan && <span>原有计划 · {plan.taskKind || plan.title} {plan.phoneMasked} {plan.time}</span>}
      </>}
      <div className="flex items-center gap-4">
        {isModule && !platforms && !ref && <PendingAuthorizations />}
        <Link to="/v2/modules/accounts">账号中心</Link>
      </div>
    </nav>
    {item && isModule ? item[0] === 'checkin'
      ? <CheckinPage renderManager={onDocument => <ModulePage activity={item} onDocument={onDocument} />} />
      : <ModulePage key={item[0]} activity={item} welfare={item[0] === 'lingxi-welfare'} />
      : <WorkspaceActivityPage />}
  </>
}

function PanelContent() {
  const { isLive, refreshVersion, accountVersion } = usePanelControls()
  const navigate = useNavigate()
  const location = useLocation()
  const isWorkspace = /^\/v2\/workspace(?:\/|$)/.test(location.pathname)
  const routeKey = isWorkspace ? 'workspace' : location.pathname
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [selectedAccount, setSelectedAccount] = useState<V2Account | null>(null)
  const [loginAccount, setLoginAccount] = useState<V2Account | null | undefined>(undefined)
  const [selectedTask, setSelectedTask] = useState<V2BatchTask | null>(null)
  const [taskDialog, setTaskDialog] = useState<TaskDialogState | null>(null)
  const [scheduleDialogOpen, setScheduleDialogOpen] = useState(false)
  const reconcileAccounts = useCallback((next: V2Account[]) => {
    const byId = new Map(next.map(account => [account.id, account]))
    setSelectedIds(current => current.length ? current.filter(id => byId.has(id)) : current)
    setSelectedAccount(current => current ? byId.get(current.id) ?? null : null)
  }, [])
  const needsAccounts = routeNeedsAccounts(location.pathname)
  const needsTasks = routeNeedsTasks(location.pathname)
  const needsSchedules = routeNeedsSchedules(location.pathname)
  const { rows: accounts, loading: loadingAccounts, loaded: hasLoadedAccounts, refresh: refreshAccounts,
    error: accountError, setError: setAccountError, invalidate: invalidateAccounts } = usePanelList(loadV2Accounts, needsAccounts, reconcileAccounts)
  const { rows: tasks, overview, loading: loadingTasks, refresh: refreshTasks,
    error: taskError, setError: setTaskError, commit: commitTasks } = usePanelList<V2BatchTask>(loadTaskOverview, needsTasks)
  const { rows: schedules, loading: loadingSchedules, refresh: refreshSchedules,
    error: scheduleError, setError: setScheduleError, commit: commitSchedules } = usePanelList(loadSchedules, needsSchedules)
  const [taskSubmitting, setTaskSubmitting] = useState(false)
  const [taskSubmitError, setTaskSubmitError] = useState<string>()
  const [taskCancelling, setTaskCancelling] = useState(false)
  const [taskToStop, setTaskToStop] = useState<V2BatchTask | null>(null)
  const [scheduleToDelete, setScheduleToDelete] = useState<V2Schedule | null>(null)
  const [scheduleDeleting, setScheduleDeleting] = useState(false)
  const [scheduleSubmitting, setScheduleSubmitting] = useState(false)
  const [toast, setToast] = useState<string>()
  const [copyingTokens, setCopyingTokens] = useState(false)
  const [accountIdsToDelete, setAccountIdsToDelete] = useState<string[]>([])
  const [deletingAccounts, setDeletingAccounts] = useState(false)

  // 列表接口的 items 始终为空，详情单独读取，不能用摘要清空已展示的账号明细。
  const detailRequest = useRef<{ id: string; promise: Promise<void> }>()
  const refreshDetail = useCallback((id: string) => {
    if (detailRequest.current?.id === id) return detailRequest.current.promise
    const promise = getTask(id).then(detail => {
      if (!detail || detailRequest.current?.promise !== promise) return
      setSelectedTask(current => current?.id === id && current.updatedAt <= detail.updatedAt ? detail : current)
    }).catch(error => {
      if (detailRequest.current?.promise === promise) setToast('任务详情加载失败，' + errorMessage(error))
    }).finally(() => {
      if (detailRequest.current?.promise === promise) detailRequest.current = undefined
    })
    detailRequest.current = { id, promise }
    return promise
  }, [])

  const refreshRoute = useCallback((mode: RefreshMode) => {
    if (needsAccounts) void refreshAccounts(mode)
    if (needsTasks) void refreshTasks(mode)
    if (needsSchedules) void refreshSchedules(mode)
  }, [needsAccounts, needsTasks, needsSchedules, refreshAccounts, refreshTasks, refreshSchedules])

  const previousAccounts = useRef(accountVersion)
  useEffect(() => {
    if (previousAccounts.current === accountVersion) return
    previousAccounts.current = accountVersion
    invalidateAccounts()
    if (needsAccounts) void refreshAccounts()
  }, [accountVersion, invalidateAccounts, needsAccounts, refreshAccounts])

  const lastRefresh = useRef(refreshVersion)
  useEffect(() => {
    refreshRoute(lastRefresh.current === refreshVersion ? 'enter' : 'manual')
    lastRefresh.current = refreshVersion
  }, [refreshVersion, refreshRoute, location.pathname])

  const runningDetailId = selectedTask && taskRunning(selectedTask) ? selectedTask.id : undefined
  const runningTasks = tasks.some(taskRunning)
  useEffect(() => {
    if (!isLive || (!needsTasks && !runningDetailId)) return
    return pollWhileVisible(() => {
      if (needsTasks) void refreshTasks('poll')
      if (runningDetailId) void refreshDetail(runningDetailId)
    }, runningTasks || runningDetailId ? 2500 : 30_000)
  }, [isLive, needsTasks, runningTasks, runningDetailId, refreshTasks, refreshDetail])

  useEffect(() => {
    if (!toast) return undefined
    const timer = window.setTimeout(() => setToast(undefined), 3200)
    return () => window.clearTimeout(timer)
  }, [toast])

  const usableAccounts = useMemo(
    () => accounts.filter((account) => account.health.status !== 'disabled'),
    [accounts],
  )
  function openTaskDialog(type: V2TaskType = 'ck_maintenance', accountIds: string[] = []) {
    setTaskSubmitError(undefined)
    if (!needsAccounts) void refreshAccounts('enter')
    setTaskDialog({ type, accountIds })
  }

  function openTask(task: V2BatchTask) {
    setSelectedTask(task)
    void refreshDetail(task.id)
  }

  function closeTask() {
    detailRequest.current = undefined
    setSelectedTask(null)
  }

  async function submitTask(args: { type: V2TaskType; accountIds: string[]; sspid?: string }) {
    setTaskSubmitting(true)
    setTaskSubmitError(undefined)
    try {
      const result = await startBatchTask(args.type, {
        scopeType: args.accountIds.length > 0 ? 'selected_accounts' : 'admin_all',
        accountIds: args.accountIds.length > 0 ? args.accountIds : undefined,
        sspid: args.sspid,
        timezone: 'Asia/Shanghai',
      })
      setTaskDialog(null)
      detailRequest.current = undefined
      setSelectedTask(result.task)
      commitTasks((current) => [result.task, ...current.filter((task) => task.id !== result.task.id)])
      setToast(result.reused ? '已恢复相同范围的进行中任务' : '任务已创建并开始执行')
      navigate('/v2/tasks')
    } catch (error) {
      setTaskSubmitError(errorMessage(error))
    } finally {
      setTaskSubmitting(false)
    }
  }

  async function stopTask(task: V2BatchTask) {
    setTaskCancelling(true)
    try {
      const next = await cancelTask(task.id)
      if (next) {
        detailRequest.current = undefined
        setSelectedTask(current => current?.id === next.id ? next : current)
        commitTasks((current) => [next, ...current.filter((item) => item.id !== next.id)])
      }
      setToast('任务已停止，已完成账号不会回滚')
      setTaskToStop(null)
    } catch (error) {
      setTaskError(errorMessage(error))
    } finally {
      setTaskCancelling(false)
    }
  }

  async function toggleSchedule(schedule: V2Schedule, enabled: boolean) {
    try {
      const next = await updateTaskSchedule(schedule.id, { enabled })
      commitSchedules((current) => current.map((item) => item.id === next.id ? next : item))
      setToast(enabled ? '计划已启用' : '计划已暂停')
    } catch (error) {
      setScheduleError(errorMessage(error))
    }
  }

  async function removeSchedule(schedule: V2Schedule) {
    setScheduleDeleting(true)
    try {
      await deleteTaskSchedule(schedule.id)
      commitSchedules((current) => current.filter((item) => item.id !== schedule.id))
      setScheduleToDelete(null)
      setToast('计划已删除')
    } catch (error) {
      setScheduleError(errorMessage(error))
    } finally {
      setScheduleDeleting(false)
    }
  }

  async function createSchedule(input: CreateTaskScheduleInput) {
    setScheduleSubmitting(true)
    setScheduleError(undefined)
    try {
      const next = await createTaskSchedule(input)
      commitSchedules((current) => [next, ...current])
      setScheduleDialogOpen(false)
      setToast('自动化计划已创建')
    } catch (error) {
      setScheduleError(errorMessage(error))
    } finally {
      setScheduleSubmitting(false)
    }
  }

  async function copyValidTokens() {
    setCopyingTokens(true)
    try {
      const result = await exportValidQqtTokens()
      const text = result.tokens.map((item) => item.accessToken).filter(Boolean).join('\n')
      if (!text) {
        setToast('当前没有符合条件的有效 Token')
        return
      }
      await navigator.clipboard.writeText(text)
      setToast(`已复制 ${result.total} 个有效 Token`)
    } catch (error) {
      setTaskError(errorMessage(error))
    } finally {
      setCopyingTokens(false)
    }
  }

  async function removeSelectedAccounts() {
    if (accountIdsToDelete.length === 0 || deletingAccounts) return
    setDeletingAccounts(true)
    setAccountError(undefined)
    try {
      const deleted = await deleteAccounts(accountIdsToDelete)
      const deletedSet = new Set(deleted)
      setSelectedIds((current) => current.filter((id) => !deletedSet.has(id)))
      setSelectedAccount((current) => current && deletedSet.has(current.id) ? null : current)
      setAccountIdsToDelete([])
      invalidateAccounts()
      await refreshAccounts()
      setToast(`已删除 ${deleted.length} 个账号`)
    } catch (error) {
      setAccountError(errorMessage(error))
    } finally {
      setDeletingAccounts(false)
    }
  }

  return (
    <>
      <PanelRouteBoundary key={routeKey}>
      <Suspense fallback={<OpeningView label="正在载入页面内容" />}>
      <PanelView>
      <Routes>
        <Route path="modules/accounts" element={new URLSearchParams(location.search).has('view')
          ? <Navigate replace to={accountCenterHref(location.search)} /> : <ModulePage key="accounts" accounts />} />
        {['workspace/accounts', 'activities/accounts'].map(path =>
          <Route key={path} path={path} element={<Navigate replace to={accountCenterHref(location.search)} />} />)}
        <Route path="modules/cmcc-1" element={<Navigate replace to={legacyModuleHref(location.search, location.hash)} />} />
        <Route path="activities/overview" element={<Navigate replace to="/v2/benefits" />} />
        <Route path="modules/lingxi-welfare" element={<ActivityRoute />} />
        <Route path="activities/*" element={<ActivityRoute />} />
        <Route path="workspace/*" element={<ActivityRoute workspace />} />
        <Route
          index
          element={
            <V2Dashboard
              onStartTask={openTaskDialog}
              onAddAccount={() => setLoginAccount(null)}
              accounts={accounts}
              tasks={tasks}
              overview={overview}
              schedules={schedules}
              scheduleLoading={loadingSchedules}
              scheduleError={scheduleError}
              loading={loadingAccounts}
              taskLoading={loadingTasks}
              error={accountError}
              taskError={taskError}
              onRefresh={() => refreshRoute('manual')}
              onNavigate={navigate}
              onOpenAccount={setSelectedAccount}
              onOpenTask={openTask}
            />
          }
        />
        <Route
          path="accounts"
          element={
            <V2AccountsPage
              accounts={accounts}
              loading={loadingAccounts}
              error={accountError}
              selectedIds={selectedIds}
              onSelectionChange={setSelectedIds}
              onRefresh={() => {
                void refreshAccounts()
              }}
              onOpenAccount={setSelectedAccount}
              onAddAccount={() => setLoginAccount(null)}
              onStartTask={openTaskDialog}
              onDeleteSelected={(ids) => setAccountIdsToDelete(Array.from(new Set(ids)))}
              deleting={deletingAccounts}
            />
          }
        />
        <Route path="tasks" element={<div className="panel-page-stack">
          <nav className="hub-controls hub-history" aria-label="记录来源">
            <Link to="/v2/tasks" aria-current={location.search!=='?source=activities'?'page':undefined}>通用任务</Link>
            <Link to="/v2/tasks?source=activities" aria-current={location.search==='?source=activities'?'page':undefined}>活动时间线</Link>
            <Link to="/v2/workspace/commands?tab=records">口令批次</Link>
            <Link to="/v2/activities/recharge?tab=tasks">充值记录</Link>
          </nav>
          {location.search==='?source=activities'?<ActivityRecords/>:<V2TasksPage tasks={tasks} loading={loadingTasks} error={taskError} onRefresh={() => void refreshTasks()} onCreate={() => openTaskDialog()} onOpen={openTask} />}</div>} />
        <Route path="automations" element={<V2AutomationsPage schedules={schedules} loading={loadingSchedules} error={scheduleError} onRefresh={() => void refreshSchedules()} onToggle={toggleSchedule} onDelete={setScheduleToDelete} onCreate={() => setScheduleDialogOpen(true)} />} />
        <Route path="benefits" element={<V2BenefitsPage accounts={accounts} loading={loadingAccounts} error={accountError} onStartTask={openTaskDialog} />} />
        <Route path="benefits/wed-puzzle" element={<Navigate replace to="/v2/benefits" />} />
        <Route path="benefits/global-telecom" element={<><LogNav slug="global-telecom" /><V2GlobalTelecomPage accounts={accounts} pendingAccounts={loadingAccounts && !accounts.length} /></>} />
        <Route path="benefits/lucky-three-day" element={<><LogNav slug="lucky-three-day" /><V2LuckyThreeDayPage /></>} />
        <Route path="benefits/lucky-three-day/:batchId/:skuId" element={<><LogNav slug="lucky-three-day" /><V2LuckyThreeDayPage /></>} />
        <Route path="business" element={<V2BusinessPage accounts={accounts} pendingAccounts={loadingAccounts && !accounts.length} />} />
        <Route path="business/order" element={<V2UnifiedBusinessOrderPage accounts={accounts} />} />
        <Route path="business/order/ai-bean-contract" element={<Navigate to={{ pathname: '/business-order/ai-bean-contract', search: location.search }} replace />} />
        <Route path="business/order/fly-card-8" element={<Navigate to={{ pathname: '/business-order/fly-card-8', search: location.search }} replace />} />
        <Route path="product-query" element={<V2RetailProductQueryPage accounts={accounts} />} />
        <Route path="links" element={<PublicLinksAdmin embedded refreshVersion={refreshVersion} />} />
        <Route path="users" element={<UsersAdmin embedded refreshVersion={refreshVersion} />} />
        <Route path="announcements" element={<V2AnnouncementsPage />} />
        <Route path="audit" element={<V2AuditPage tasks={tasks} taskLoading={loadingTasks} taskError={taskError} onOpenTask={openTask} />} />
        <Route path="calendar" element={<PlanCalendar schedules={schedules} scheduleLoading={loadingSchedules} error={scheduleError}/>} />
        <Route path="notifications" element={<NotificationCenter/>} />
        <Route path="health" element={<PanelHealth/>} />
        <Route path="settings" element={<V2SettingsPage />} />
        <Route path="*" element={<Navigate to="/v2" replace />} />
      </Routes>
      </PanelView>
      </Suspense>
      </PanelRouteBoundary>

      <DeferredOverlay open={Boolean(selectedAccount)} onClose={() => setSelectedAccount(null)}>
        <V2AccountDrawer
          account={selectedAccount}
          tasks={tasks}
          onClose={() => setSelectedAccount(null)}
          onLogin={(account) => {
            setSelectedAccount(null)
            setLoginAccount(account)
          }}
          onStartTask={(type, ids) => {
            setSelectedAccount(null)
            openTaskDialog(type, ids)
          }}
          onOpenBusiness={(account) => {
            navigate(`/business-query?accountId=${encodeURIComponent(account.id)}`)
          }}
        />
      </DeferredOverlay>

      <DeferredOverlay open={Boolean(selectedTask)} onClose={closeTask}>
        <V2TaskDrawer task={selectedTask} cancelling={taskCancelling} copyingTokens={copyingTokens} onClose={closeTask} onCancel={setTaskToStop} onCopyTokens={() => void copyValidTokens()} />
      </DeferredOverlay>

      <DeferredOverlay open={Boolean(taskDialog)} onClose={() => setTaskDialog(null)}>
        <V2TaskDialog
          open={Boolean(taskDialog)}
          initialType={taskDialog?.type}
          accountIds={taskDialog?.accountIds ?? []}
          totalAccountCount={usableAccounts.length}
          loading={taskSubmitting}
          error={taskSubmitError || (!hasLoadedAccounts ? accountError : undefined)}
          onClose={() => setTaskDialog(null)}
          onSubmit={(args) => void submitTask(args)}
        />
      </DeferredOverlay>

      <DeferredOverlay open={scheduleDialogOpen} onClose={() => setScheduleDialogOpen(false)}>
        <V2ScheduleDialog open={scheduleDialogOpen} loading={scheduleSubmitting} error={scheduleError} onClose={() => setScheduleDialogOpen(false)} onSubmit={(input) => void createSchedule(input)} />
      </DeferredOverlay>

      <V2ConfirmDialog
        open={accountIdsToDelete.length > 0}
        title="永久删除选中的账号？"
        description={`将删除 ${accountIdsToDelete.length} 个账号及其登录凭据和关联数据，此操作无法撤销。`}
        confirmLabel="删除账号"
        destructive
        loading={deletingAccounts}
        onClose={() => setAccountIdsToDelete([])}
        onConfirm={() => void removeSelectedAccounts()}
      />

      <V2ConfirmDialog
        open={Boolean(taskToStop)}
        title="停止正在执行的任务？"
        description={taskToStop ? `已完成 ${taskToStop.completedCount} / ${taskToStop.totalCount} 个账号，已完成结果不会回滚。` : ''}
        confirmLabel="停止任务"
        destructive
        loading={taskCancelling}
        onClose={() => setTaskToStop(null)}
        onConfirm={() => {
          if (taskToStop) void stopTask(taskToStop)
        }}
      />

      <V2ConfirmDialog
        open={Boolean(scheduleToDelete)}
        title="删除自动化计划？"
        description={scheduleToDelete ? `计划“${scheduleToDelete.name}”将不再自动触发，历史任务不会删除。` : ''}
        confirmLabel="删除计划"
        destructive
        loading={scheduleDeleting}
        onClose={() => setScheduleToDelete(null)}
        onConfirm={() => {
          if (scheduleToDelete) void removeSchedule(scheduleToDelete)
        }}
      />

      <DeferredOverlay open={loginAccount !== undefined} onClose={() => setLoginAccount(undefined)}>
        <AccountLoginDialog
          open={loginAccount !== undefined}
          title={loginAccount ? '重新登录账号' : '添加账号'}
          account={loginAccount ? {
            id: loginAccount.id,
            phone: loginAccount.raw?.phone,
            phoneMasked: loginAccount.phoneMasked,
            label: loginAccount.label,
            lastLoginMethod: loginAccount.raw?.lastLoginMethod,
          } : undefined}
          defaultMethod={
            loginAccount?.raw?.lastLoginMethod === 'cmcc_qr' || loginAccount?.raw?.lastLoginMethod === 'manual_cookie' || loginAccount?.raw?.lastLoginMethod === 'app_token'
              ? loginAccount.raw.lastLoginMethod
              : 'cmcc_sms'
          }
          onClose={() => setLoginAccount(undefined)}
          onSuccess={async () => {
            setLoginAccount(undefined)
            invalidateAccounts()
            await refreshAccounts()
            setToast('账号登录状态已更新')
          }}
        />
      </DeferredOverlay>

      <PanelMessage text={toast} />
    </>
  )
}
