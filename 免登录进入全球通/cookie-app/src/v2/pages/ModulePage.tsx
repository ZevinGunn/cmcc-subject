import { createPortal } from 'react-dom'
import { lazy, useEffect, useRef, useState } from 'react'
import { Button } from 'antd'
import PanelMessage from '../components/PanelMessage'
import { useFrameLoad } from '../lib/useFrameLoad'
import { moduleViews, sharedActivityHref } from '../lib/activityNavigation'
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { usePanelControls } from '../components/PanelProvider'
import { readCounts } from '../lib/activityAvailability'
import { usePanelRead } from '../lib/usePanelRead'

const PoolDashboard = lazy(() => import('./workspace/PoolDashboard'))

type Props = {
  welfare?: boolean
  accounts?: boolean
  activity?: typeof moduleViews[number]
  onDocument?: (doc: Document) => () => void
}

const modulePrefix = '/api/modules/cmcc-1/'
function panelLink(url: URL) {
  if (url.origin !== window.location.origin || !url.pathname.startsWith(modulePrefix)) return
  const path = url.pathname.slice(modulePrefix.length).replace(/\/$/, '')
  if (path === '') return '/v2/benefits'
  if (path === 'accounts') return sharedActivityHref('accounts', url.search)
  const item = moduleViews.find(([, , target]) => target.replace(/\/$/, '') === path)
  if (item) return sharedActivityHref(item[0], url.search, url.hash)
}

export default function ModulePage(props: Props) {
  return props.accounts ? <PoolDashboard /> : <ActivityModule {...props} />
}

function ActivityModule({ welfare = false, activity, onDocument }: Props) {
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const title = welfare ? '灵犀福利官' : activity?.[1] ?? '活动详情'
  const path = welfare ? 'lingxi-welfare' : activity?.[2]
  const location = useLocation()
  const tab = params.get('tab')
  const query = tab && /^[a-z0-9_-]{1,40}$/i.test(tab) ? '?tab=' + tab : ''
  const hash = activity?.[0] === 'wechat-checkin' && params.get('authorize') === '1'
    ? '#authorize' : /^#[a-z0-9_-]{1,64}$/i.test(location.hash) ? location.hash : ''
  const src = modulePrefix + path + query + hash
  const { refreshVersion, accountVersion } = usePanelControls()
  const observer = useRef<ResizeObserver | null>(null)
  const detach = useRef<() => void>()
  useEffect(() => () => {
    observer.current?.disconnect()
    detach.current?.()
  }, [src, refreshVersion])
  const frame = useRef<HTMLIFrameElement>(null)
  const [moduleTools, setModuleTools] = useState<HTMLElement | null>(null)
  const { data: access, failed } = usePanelRead(readCounts, {
    enabled: welfare, dependsOnAccounts: true, timeoutMs: 8000,
  })
  const previousVersion = useRef(accountVersion)
  useEffect(() => {
    if (accountVersion === previousVersion.current) return
    previousVersion.current = accountVersion
    // 福利官视图没有订阅账号变更，复用原有只读刷新以保留草稿和操作状态。
    if (welfare) frame.current?.contentDocument?.getElementById('lw-refresh-btn')?.click()
  }, [accountVersion, welfare])
  const summary = !access ? (failed ? '账号状态暂不可用' : '账号中心')
    : (access.total ? `活动授权 ${access.available} / ${access.total} 可用` : '尚未授权') + (failed ? ' · 上次结果' : '')
  const [selectionFailed, setSelectionFailed] = useState(false)
  function selectNumbers() {
    const win = frame.current?.contentWindow as (Window & {
      panelWelfare?: { version: number; focusAccounts(): boolean }
    }) | null
    const bridge = win?.panelWelfare
    setSelectionFailed(bridge?.version !== 1 || !bridge.focusAccounts())
  }
  const [retry, setRetry] = useState(0)
  const documentKey = src + '-' + refreshVersion + '-' + retry
  const { loading, error, finish } = useFrameLoad(documentKey)
  return <section className="panel-module" aria-label={title}>
    {welfare && !error && (!loading && moduleTools ? createPortal(<>
      <Link to="/v2/modules/accounts" aria-label={'管理账号，' + summary} aria-live="polite">
        {summary.replace(/^活动授权 /, '')}
      </Link>
      <button type="button" onClick={selectNumbers}>选择参与号码</button>
    </>, moduleTools) : <div className="module-account-actions">
      <Link to="/v2/modules/accounts">{summary}</Link>
      <button type="button" disabled={loading} onClick={selectNumbers}>选择参与号码</button>
    </div>)}
    {(error || (selectionFailed && !loading)) && <>
      <PanelMessage type={error ? 'error' : 'warning'} text={error || '当前福利官版本无法定位号码，请刷新模块后重试'} />
      <Button onClick={() => setRetry(n => n + 1)}>{error ? '重试' : '刷新模块'}</Button>
    </>}
    <div className={loading ? 'panel-frame-pending' : 'panel-frame-ready'}>
    <iframe ref={frame} key={documentKey} title={title} data-panel-messages="true"
      data-panel-checkin={onDocument && activity?.[0] === 'checkin' ? 'unified' : undefined} src={src} aria-busy={loading}
      className="panel-activity-frame" style={{ display: error ? 'none' : 'block' }}
      onLoad={event => {
        setSelectionFailed(false)
        const doc = event.currentTarget.contentDocument
        observer.current?.disconnect()
        const shell = doc?.querySelector<HTMLElement>('.portal-shell')
        const iframe = event.currentTarget
        detach.current?.()
        if (shell && welfare) {
          const resize = () => { iframe.style.height = Math.max(360, Math.min(16000, shell.scrollHeight + (doc?.querySelector('.panel-compact-heading') ? 2 : 48))) + 'px' }
          observer.current = new ResizeObserver(resize)
          observer.current.observe(shell)
          resize()
        }
        setModuleTools(doc?.querySelector<HTMLElement>('.panel-module-tools') ?? null)
        if (!doc?.body?.hasAttribute('data-workspace')) {
          finish('模块未能打开，请检查管理员登录状态或稍后重试。')
        } else if (doc.body.classList.contains('workspace-app') &&
          (!doc.querySelector('.workspace-topbar') || !doc.querySelector<HTMLLinkElement>('link[href*="/static/workspace.css"]')?.sheet)) {
          finish('模块样式或脚本加载失败，请重新加载。')
        } else {
          doc.documentElement.classList.add('panel-unified')
          const handleLink = (event: MouseEvent) => {
            const anchor = (event.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null
            if (!anchor || event.defaultPrevented || event.button || event.metaKey || event.ctrlKey ||
              event.shiftKey || event.altKey || anchor.hasAttribute('download')) return
            const target = panelLink(new URL(anchor.href))
            if (target) {
              event.preventDefault()
              navigate(target)
            }
          }
          doc.addEventListener('click', handleLink, true)
          const disconnect = onDocument?.(doc)
          detach.current = () => {
            doc.removeEventListener('click', handleLink, true)
            disconnect?.()
          }
          finish()
        }
      }} />
    </div>
  </section>
}
