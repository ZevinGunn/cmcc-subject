import { useEffect, useRef } from 'react'
import { Navigate, useLocation, useNavigate } from 'react-router-dom'
import { Button } from 'antd'
import PanelMessage from '../../components/PanelMessage'
import { useFrameLoad } from '../../lib/useFrameLoad'
import { ACTIVITY_ENTRIES, activityPanelHref } from '../../lib/activityNavigation'
import { usePanelControls } from '../../components/PanelProvider'

const prefix = '/api/workspace/activities-app'
export default function WorkspaceActivityPage() {
  const location = useLocation(), navigate = useNavigate()
  const activity = ACTIVITY_ENTRIES.find(entry => location.pathname === `/v2/activities/${entry.slug}`)
  const frame = useRef<HTMLIFrameElement>(null)
  const syncedHref = useRef(''), frameSrc = useRef('')
  const { refreshVersion, refresh } = usePanelControls()
  const previousRefresh = useRef(refreshVersion)
  const query = new URLSearchParams(location.search)
  for (const key of ['planRef', 'section', 'view', 'link', 'publicLinkId']) query.delete(key)
  query.set('panel', '1')
  const src = activity ? `${prefix}${activity.path}?${query}${location.hash}` : ''
  if (syncedHref.current !== location.pathname + location.search + location.hash || previousRefresh.current !== refreshVersion) frameSrc.current = src
  previousRefresh.current = refreshVersion
  const displayedSrc = frameSrc.current
  const documentKey = displayedSrc + ':' + refreshVersion
  const { loading, error, finish } = useFrameLoad(documentKey)
  useEffect(() => {
    function receive(event: MessageEvent) {
      if (event.origin !== window.location.origin || event.source !== frame.current?.contentWindow) return
      const message = event.data
      if (message?.type === 'cmcc-activity-ready') finish()
      if (message?.type === 'cmcc-activity-navigate' && typeof message.path === 'string') {
        const href = activityPanelHref(message.path)
        if (href) navigate(href)
      }
      if (message?.type === 'cmcc-activity-location' && typeof message.path === 'string') {
        const href = activityPanelHref(message.path)
        if (href?.split(/[?#]/)[0] === location.pathname) {
          const target = new URL(href, window.location.origin)
          const planRef = new URLSearchParams(location.search).get('planRef')
          if (planRef) target.searchParams.set('planRef', planRef)
          syncedHref.current = target.pathname + target.search + target.hash
          navigate(syncedHref.current, { replace: true })
        }
      }
    }
    window.addEventListener('message', receive)
    return () => window.removeEventListener('message', receive)
  }, [finish, navigate, location.pathname, location.search])
  if (!activity) return <Navigate to="/v2/workspace/activities" replace />
  return <section className="panel-activity-page" aria-label={activity.label}>
    {error && <><PanelMessage type="error" text={error} /><Button onClick={refresh}>重试</Button></>}
    <div className={loading ? 'panel-frame-pending' : 'panel-frame-ready'}>
      <iframe key={documentKey} ref={frame} data-panel-activity="true" data-panel-messages="true" title={activity.label} src={displayedSrc}
        className="panel-activity-frame" aria-busy={loading} style={{ display: error ? 'none' : 'block' }} onLoad={event => {
          const doc = event.currentTarget.contentDocument
          finish(doc?.querySelector('[data-workspace]') ? '' : '活动页面未能打开，请检查登录状态或稍后重试。')
        }} />
    </div>
  </section>
}
