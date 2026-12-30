import { lazy, Suspense, useEffect, useState } from 'react'
import { BrowserRouter as Router, Routes, Route, Navigate, useLocation } from 'react-router-dom'
import { canInspectActivityEgress } from '../shared/activityEgress'
import GlobalDialogDrag from '@/components/GlobalDialogDrag'
import AccessPageTracker from '@/components/AccessPageTracker'
import BrandDocument from '@/components/BrandDocument'
import OpeningView from '@/components/OpeningView'

const Home = lazy(() => import('@/pages/Home'))
const PublicLogin = lazy(() => import('@/pages/PublicLogin'))
const AdminLogin = lazy(() => import('@/pages/AdminLogin'))
const PublicLinksAdmin = lazy(() => import('@/pages/PublicLinksAdmin'))
const UsersAdmin = lazy(() => import('@/pages/UsersAdmin'))
const BusinessQueryAdmin = lazy(() => import('@/pages/BusinessQueryAdmin'))
const ShopQueryPage = lazy(() => import('@/pages/ShopQueryPage'))
const LegacyBusinessQueryPage = lazy(() => import('@/pages/LegacyBusinessQueryPage'))
const BusinessOrderPage = lazy(() => import('@/pages/BusinessOrderPage'))
const V2App = lazy(() => import('@/v2/V2App'))
const WorkspacePage = lazy(() => import('@/v2/pages/workspace/WorkspacePage'))
const V2LuckyThreeDayPage = lazy(() => import('@/v2/pages/V2LuckyThreeDayPage'))
const V2GlobalTelecomPage = lazy(() => import('@/v2/pages/V2GlobalTelecomPage'))
const StarbucksPage = lazy(() => import('@/pages/StarbucksPage'))

type AdminMeResp =
  | { ok: true; data: { admin: { username: string; role?: string; id?: string } } }
  | { ok: false; message?: string }

function AdminRoute({ children, next = '/' }: { children: JSX.Element; next?: string }) {
  const [ready, setReady] = useState(false)
  const [authorized, setAuthorized] = useState(false)

  useEffect(() => {
    let alive = true
    void fetch('/api/admin/me', { credentials: 'same-origin' })
      .then(async (res) => ({ res, body: (await res.json()) as AdminMeResp }))
      .then(({ res, body }) => {
        if (!alive) return
        setAuthorized(Boolean(res.ok && body.ok))
      })
      .catch(() => {
        if (!alive) return
        setAuthorized(false)
      })
      .finally(() => {
        if (!alive) return
        setReady(true)
      })
    return () => {
      alive = false
    }
  }, [])

  if (!ready) return <AppFallback checking />
  if (!authorized) {
    return <Navigate to={`/admin-login?next=${encodeURIComponent(next)}`} replace />
  }
  return children
}

function AdminHome({ v2Enabled }: { v2Enabled: boolean }) {
  return v2Enabled ? <Navigate to="/v2" replace /> : <AdminRoute><Home /></AdminRoute>
}

function WorkspacePublicFrame() {
  const location = useLocation()
  const query = new URLSearchParams(location.search)
  const linkId = query.get('publicLinkId') || query.get('link') || ''
  const backHref = linkId ? `/public?link=${encodeURIComponent(linkId)}` : '/public'
  return (
    <div className="brand-page min-h-screen px-3 py-4 text-zinc-900 sm:px-6 sm:py-6">
      <div className="mx-auto w-full max-w-[1400px] space-y-4">
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-200 pb-3">
          <div>
            <div className="text-sm font-semibold text-zinc-950">移动工作台</div>
            <div className="mt-1 text-xs text-zinc-500">公开用户 · 口令管理</div>
          </div>
          <a className="text-sm font-medium text-blue-700 hover:text-blue-800" href={backHref}>返回公开页</a>
        </header>
        <WorkspacePage />
      </div>
    </div>
  )
}

// 保持管理导航挂载。跨工作台边界时仍重新校验，校验完成前不挂载目标业务页。
type PanelAccess = { scope: string; mode: 'admin' | 'public' | 'denied'; canReadEgress?: boolean }

function PanelAccessRoute() {
  const { pathname, search } = useLocation()
  const workspace = /^\/v2\/workspace(?:\/|$)/.test(pathname)
  const params = new URLSearchParams(search)
  const publicId = workspace && (params.get('publicLinkId') || params.get('link'))
  const scope = publicId ? 'public:' + publicId : workspace ? 'workspace' : 'panel'
  const [access, setAccess] = useState<PanelAccess>()
  const [unavailable, setUnavailable] = useState<string>()
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let active = true
    setUnavailable(undefined)
    const controller = new AbortController()
    const timer = window.setTimeout(() => controller.abort(), 15000)
    const options = { credentials: 'same-origin' as const, signal: controller.signal }
    async function check(): Promise<Omit<PanelAccess, 'scope'>> {
      const response = await fetch('/api/admin/me', options)
      if (response.ok) {
        const body = await response.json() as AdminMeResp
        if (!body.ok) return { mode: 'denied' }
        return { mode: 'admin', canReadEgress: canInspectActivityEgress(body.data.admin) }
      }
      if (response.status !== 401 && response.status !== 403) throw new Error()
      if (scope === 'panel') return { mode: 'denied' }
      const url = new URL('/api/workspace/v1/status', window.location.origin)
      if (scope.startsWith('public:')) url.searchParams.set('publicLinkId', scope.slice(7))
      const result = await fetch(url, { ...options, headers: { 'X-Workspace-Client': '1' } })
      if (result.status === 401 || result.status === 403) return { mode: 'denied' }
      if (!result.ok) throw new Error()
      const body = await result.json() as { ok?: boolean; data?: { canManageCommands?: boolean } }
      return { mode: body.ok && body.data?.canManageCommands ? 'public' : 'denied' }
    }
    // 不在开发模式的试挂载中重复启动请求。
    queueMicrotask(async () => {
      if (!active) return
      try {
        const current = await check()
        if (active) setAccess({ scope, ...current })
      } catch {
        if (active) setUnavailable(scope)
      } finally {
        window.clearTimeout(timer)
      }
    })
    return () => {
      active = false
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [scope, attempt])

  const pending = access?.scope !== scope
  const issue = pending && unavailable === scope ? (
    <section className="mx-auto max-w-md rounded-lg border border-zinc-200 bg-white p-5 text-center" role="alert">
      <h2 className="text-base font-semibold">暂时无法确认访问权限</h2>
      <p className="mt-2 text-sm text-zinc-500">连接超时或服务暂不可用，请稍后重试。</p>
      <button type="button" className="mt-5 min-h-10 rounded-lg bg-blue-600 px-5 text-sm font-medium text-white hover:bg-blue-700 focus-visible:outline-offset-4"
        onClick={() => { setUnavailable(undefined); setAttempt(value => value + 1) }}>重新检查权限</button>
    </section>
  ) : null
  if (access?.mode === 'admin' && (!pending || (!publicId && !access.scope.startsWith('public:')))) {
    const canReadEgress = access.canReadEgress && !params.has('publicLinkId') && !params.has('link')
    return <V2App checkingAccess={pending} accessIssue={issue} canReadEgress={canReadEgress} />
  }
  if (pending) return issue ? <div className="opening-screen opening-error">{issue}</div> : <AppFallback checking />
  if (access?.mode === 'public' && workspace) return <WorkspacePublicFrame key={scope} />
  if (!workspace) {
    // 保留受保护页面的路由和视图，不复制分享标识或账号查询参数。
    const target = /^\/v2\/(?:modules\/(accounts|cmcc-1|lingxi-welfare)|activities\/[a-z0-9-]+|benefits)$/.test(pathname)
      ? pathname : '/v2'
    const next = new URL(target, window.location.origin)
    if (target !== '/v2') for (const key of ['view', 'activity', 'tab', 'authorize']) {
      const value = params.get(key)
      if (value && /^[a-z0-9_-]{1,40}$/i.test(value)) next.searchParams.set(key, value)
    }
    return <Navigate to={`/admin-login?next=${encodeURIComponent(next.pathname + next.search)}`} replace />
  }
  return (
    <div className="brand-page flex min-h-screen items-center justify-center px-4 text-zinc-900">
      <div className="w-full max-w-md border border-zinc-200 bg-white p-5 text-center">
        <h1 className="text-base font-semibold text-zinc-950">没有移动工作台入口权限</h1>
        <p className="mt-2 text-sm text-zinc-500">请从已授权的公开链接或管理员账号进入。</p>
        <a className="mt-4 inline-flex text-sm font-medium text-blue-700" href="/public">返回公开页</a>
      </div>
    </div>
  )
}

// 只在入口脚本下载和首次身份确认期间出现，受保护内容需等权限确认。
function AppFallback({ checking = false, publicEntry = false }: { checking?: boolean; publicEntry?: boolean }) {
  const { pathname } = useLocation()
  const panel = !publicEntry && (pathname === '/' || /^\/v2(?:\/|$)/.test(pathname))
  const brand = panel ? '移动能力面板' : /^\/starbucks\/?$/.test(pathname) ? '星巴克卡券' : '中国移动'
  return <OpeningView brand={brand} label={checking ? '正在确认访问权限' : '正在载入应用'} />
}

export default function App() {
  const pathname = window.location.pathname
  const v2Enabled = String(import.meta.env.VITE_UI_V2_ENABLED ?? '1').toLowerCase() !== '0'
  if (pathname.startsWith('/app/cmcc-public')) {
    return (
      <>
        <GlobalDialogDrag />
        <Router basename="/app/cmcc-public">
          <BrandDocument />
          <AccessPageTracker />
          <Suspense fallback={<AppFallback publicEntry />}>
          <Routes>
            <Route path="/" element={<PublicLogin />} />
            <Route path="/public" element={<PublicLogin />} />
            <Route path="/legacy-business-query" element={<LegacyBusinessQueryPage />} />
            <Route path="/benefits/wed-puzzle" element={<Navigate replace to={{ pathname: "/public", search: window.location.search }} />} />
            <Route path="/business-order" element={<BusinessOrderPage />} />
            <Route path="/business-order/ai-bean-contract" element={<BusinessOrderPage experience="ai_bean_contract" />} />
            <Route path="/business-order/fly-card-8" element={<BusinessOrderPage experience="fly_card_8" />} />
            <Route path="/benefits/global-telecom" element={<V2GlobalTelecomPage publicMode />} />
            <Route path="/benefits/lucky-three-day" element={<V2LuckyThreeDayPage publicMode />} />
            <Route path="/benefits/lucky-three-day/:batchId/:skuId" element={<V2LuckyThreeDayPage publicMode />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
          </Suspense>
        </Router>
      </>
    )
  }
  const basename = pathname.startsWith('/app/cmcc-user') ? '/app/cmcc-user' : undefined
  return (
    <>
      {!pathname.startsWith('/v2') && !pathname.startsWith('/app/cmcc-user/v2') ? (
        <GlobalDialogDrag />
      ) : null}
      <Router basename={basename}>
      <BrandDocument />
      <AccessPageTracker />
      <Suspense fallback={<AppFallback />}>
      <Routes>
        <Route path="/" element={<AdminHome v2Enabled={v2Enabled} />} />
        <Route
          path="/links"
          element={
            <AdminRoute>
              <PublicLinksAdmin />
            </AdminRoute>
          }
        />
        <Route
          path="/users"
          element={
            <AdminRoute>
              <UsersAdmin />
            </AdminRoute>
          }
        />
        <Route path="/v2/*" element={v2Enabled ? <PanelAccessRoute /> : <Navigate to="/" replace />} />
        <Route
          path="/business-query"
          element={<BusinessQueryAdmin />}
        />
        <Route path="/shop-query" element={<ShopQueryPage />} />
        <Route path="/legacy-business-query" element={<LegacyBusinessQueryPage />} />
        <Route path="/benefits/wed-puzzle" element={<Navigate replace to={{ pathname: "/public", search: window.location.search }} />} />
        <Route path="/starbucks" element={<StarbucksPage />} />
        <Route path="/business-order" element={<BusinessOrderPage backHref="/users" backLabel="返回用户管理" />} />
        <Route path="/business-order/ai-bean-contract" element={<BusinessOrderPage experience="ai_bean_contract" backHref="/users" backLabel="返回用户管理" />} />
        <Route path="/business-order/fly-card-8" element={<BusinessOrderPage experience="fly_card_8" backHref="/users" backLabel="返回用户管理" />} />
        <Route path="/benefits/global-telecom" element={<V2GlobalTelecomPage publicMode />} />
        <Route path="/benefits/lucky-three-day" element={<V2LuckyThreeDayPage publicMode />} />
        <Route path="/benefits/lucky-three-day/:batchId/:skuId" element={<V2LuckyThreeDayPage publicMode />} />
        <Route path="/public" element={<PublicLogin />} />
        <Route path="/admin-login" element={<AdminLogin />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
      </Suspense>
      </Router>
    </>
  )
}
