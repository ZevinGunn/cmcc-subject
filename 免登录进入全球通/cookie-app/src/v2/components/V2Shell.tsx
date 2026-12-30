import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject, type MouseEvent } from 'react'
import { Link, useLocation, useNavigationType } from 'react-router-dom'
import { Button, Drawer, Tooltip, Dropdown } from 'antd'
import { Moon, Sun, Monitor, ArrowLeft, ChevronRight, LogOut, Menu, PanelLeftClose, PanelLeftOpen, Pause, Play, RefreshCw, Search, X } from 'lucide-react'
import BrandLogo from '@/components/BrandLogo'
import { ACCOUNT_CENTER, ACCOUNT_VIEWS, ACTIVITIES, ACTIVITY_OVERVIEW, CHAT, CHAT_VIEWS, PANEL_GROUPS, panelEntryForPath } from '../lib/panelNavigation'
import { preparePanelPage } from '../lib/panelPages'
import { ActivityMenu } from './ActivityMenu'
import { PanelShortcuts, useShortcuts } from './PanelShortcuts'
import { usePanelControls } from './PanelProvider'

type Props = { children: ReactNode; adminName?: string; onLogout?: () => void }
const sidebarKey = 'cookie-app:sidebar-collapsed'
function initialCollapse() {
  try { return localStorage.getItem(sidebarKey) === 'true' } catch { return false }
}

function slideIn(node: HTMLElement, reverse: boolean, local = false) {
  if (!node.animate || matchMedia('(prefers-reduced-motion: reduce)').matches) return
  const distance = Math.min(local ? 12 : 24, Math.round(node.clientWidth * 0.045))
  for (const animation of node.getAnimations()) {
    if (animation.id === 'panel-slide') animation.cancel()
  }
  return node.animate(
    [{ transform: `translateX(${reverse ? -distance : distance}px)` }, { transform: 'translateX(0)' }],
    { id: 'panel-slide', duration: local ? 170 : 220, easing: 'cubic-bezier(.2,.8,.2,1)' },
  )
}

// 页内标签不改变路由。实际切换成功才滑动，点击当前标签或取消切换时不动。
function onLocalTab(event: MouseEvent<HTMLDivElement>) {
  const panel = event.currentTarget
  const tab = event.target instanceof Element && event.target.closest('button[role="tab"][aria-selected="false"]')
  if (!tab) return
  const previous = tab.closest('[role="tablist"]')?.querySelector('[role="tab"][aria-selected="true"]')
  if (!previous) return
  const reverse = Boolean(previous.compareDocumentPosition(tab) & Node.DOCUMENT_POSITION_PRECEDING)
  requestAnimationFrame(() => {
    if (panel.contains(tab) && tab.getAttribute('aria-selected') === 'true') slideIn(panel, reverse, true)
  })
}

const PanelFrame = createContext<RefObject<HTMLDivElement | null>>({ current: null })

// 挂在路由的 Suspense 内，代码就绪才滑入。固定容器与读取缓存不随页面重建。
export function PanelView({ children }: { children: ReactNode }) {
  const page = useContext(PanelFrame)
  const action = useNavigationType()
  const { pathname, search } = useLocation()
  const params = new URLSearchParams(search)
  const section = [pathname, params.get('view'), params.get('tab'), params.get('source')].join('|')
  useLayoutEffect(() => {
    const node = page.current
    if (!node) return
    const motion = slideIn(node, action === 'POP')
    return () => motion?.cancel()
  }, [section, page])
  return <>{children}</>
}

function PanelLayout({ children, adminName = '管理员', onLogout }: Props) {
  const page = useRef<HTMLDivElement>(null)
  const location = useLocation()
  const [isCollapsed, setIsCollapsed] = useState(initialCollapse)
  const [isMobileOpen, setIsMobileOpen] = useState(false)
  const { dark,mode,setMode,isLive, setIsLive, refresh, refreshVersion } = usePanelControls()
  const { openSearch } = useShortcuts()
  const current = panelEntryForPath(location.pathname, location.search)
  const root = current?.parent ? panelEntryForPath(current.parent) : current
  const tabs = root?.href === ACCOUNT_CENTER ? ACCOUNT_VIEWS : root?.href === CHAT ? CHAT_VIEWS : null
  const parent = current?.parent && !tabs ? root : null
  const title = current?.href === ACTIVITIES ? ACTIVITY_OVERVIEW.label : (tabs ? root?.label : current?.label) || '移动能力面板'
  const localRefresh = current?.href === '/v2/benefits/lucky-three-day' || current?.href === '/v2/benefits/global-telecom'
  useEffect(() => { setIsMobileOpen(false) }, [location.key])
  const view = current?.href || location.pathname
  useLayoutEffect(() => {
    if (!location.hash) window.scrollTo(0, 0)
  }, [view, location.pathname, location.hash])
  function collapse() {
    try { localStorage.setItem(sidebarKey, String(!isCollapsed)) } catch { /* 浏览器限制持久化 */ }
    setIsCollapsed(!isCollapsed)
  }
  const sidebar = (mobile = false) => {
    const compact = isCollapsed && !mobile
    return <div className="panel-sidebar-inner" data-compact={compact}>
      <div className="panel-brand-row">
        <Link className="panel-brand" to="/v2" aria-label="返回面板首页">
          <BrandLogo className="h-8 w-8" />{!compact && <strong>移动能力面板</strong>}
        </Link>
        {mobile && <button type="button" aria-label="关闭导航" onClick={() => setIsMobileOpen(false)}><X size={18} /></button>}
      </div>
      {!mobile && <button className="panel-nav-search" aria-label="搜索能力" title="搜索能力 (⌘ K / Ctrl K)" onClick={openSearch}>
        <Search size={16} />{!compact && <><span>搜索功能</span><kbd>⌘ K</kbd></>}
      </button>}
      <nav className="panel-navigation" aria-label="V2 管理导航">
        {PANEL_GROUPS.map(group => <section key={group.label} aria-label={group.label}>
          {!compact && <h2>{group.label}</h2>}
          {group.items.map(item => {
            if (item.href === ACTIVITIES) {
              return <ActivityMenu key={item.href} item={item} compact={compact} current={root?.href === ACTIVITIES ? view : undefined} />
            }
            const link = <Link key={item.href} to={item.href} aria-label={item.label}
              aria-current={root?.href === item.href ? 'page' : undefined} className="panel-menu-link">
              <item.icon size={17} strokeWidth={1.8} />{!compact && <span>{item.label}</span>}
            </Link>
            return compact ? <Tooltip key={item.href} title={item.label} placement="right">{link}</Tooltip> : link
          })}
        </section>)}
      </nav>
      <div className="panel-sidebar-footer">
        {!compact && <><span className="panel-initial">{adminName.slice(0, 1)}</span>
          <div className="panel-admin"><strong>{adminName}</strong><span>本地管理</span></div></>}
        {onLogout && <Tooltip title="退出登录"><button aria-label="退出管理员登录" onClick={onLogout}><LogOut size={17} /></button></Tooltip>}
      </div>
    </div>
  }
  return <div data-color={dark?'dark':'light'} onFocusCapture={preparePanelPage} onPointerDownCapture={preparePanelPage} className={`panel-app ${isCollapsed ? 'panel-collapsed' : ''}`}>
    <aside className="panel-desktop-sidebar">{sidebar()}</aside>
    <Drawer title="能力目录" placement="left" size={264} open={isMobileOpen} onClose={() => setIsMobileOpen(false)}
      styles={{ header: { display: 'none' }, body: { padding: 0 } }} destroyOnHidden>
      {sidebar(true)}
    </Drawer>
    <div className="panel-main-layout">
      <header className="panel-topbar">
        <Button type="text" className="panel-mobile-menu" aria-label="打开导航" icon={<Menu size={20} />} onClick={() => setIsMobileOpen(true)} />
        <Button type="text" className="panel-collapse-button" aria-label={isCollapsed ? '展开导航' : '折叠导航'} icon={isCollapsed ? <PanelLeftOpen size={18} /> : <PanelLeftClose size={18} />} onClick={collapse} />
        {parent && <Link to={parent.href} className="panel-parent" aria-label={'返回' + parent.label}>
          <span>{parent.label}<ChevronRight size={14}/></span><ArrowLeft size={16} />
        </Link>}
        <h1 className="panel-page-title" title={title}>{title}</h1>
        <div className="panel-topbar-actions">
          <Button className="panel-mobile-menu" type="text" aria-label="搜索能力" icon={<Search size={18} />} onClick={openSearch} />
          <Dropdown trigger={['click']} menu={{selectable:true,selectedKeys:[mode],items:[
            {key:'light',label:'浅色',icon:<Sun size={15}/>},{key:'dark',label:'深色',icon:<Moon size={15}/>},{key:'system',label:'跟随系统',icon:<Monitor size={15}/>}
          ], onClick:({key})=>setMode(key as typeof mode)}}>
            <Button type="text" aria-label="界面主题" icon={dark?<Moon size={16}/>:<Sun size={16}/>}/>
          </Dropdown>
          <Tooltip title={isLive ? '暂停面板自动刷新' : '恢复面板自动刷新'}>
            <Button type="text" aria-label={isLive ? '暂停实时' : '恢复实时'} className="panel-live" data-live={isLive}
              onClick={() => setIsLive(!isLive)}>
              <span className="panel-live-indicator" /><span className="panel-action-label">{isLive ? '自动刷新' : '已暂停'}</span>
              {isLive ? <Pause size={14} /> : <Play size={14} />}
            </Button>
          </Tooltip>
          {!localRefresh && <Tooltip title="刷新面板"><Button type="text" aria-label="刷新面板" icon={<RefreshCw key={refreshVersion} className="panel-refresh-icon" size={17} />} onClick={refresh} /></Tooltip>}
        </div>
      </header>
      <main className="panel-content">
        {tabs && <nav className="panel-views" aria-label={title + '视图'}>
          {tabs.map(item => <Link key={item.href} to={item.href} aria-current={item.href === current?.href ? 'page' : undefined}>
            {item.label}
          </Link>)}
        </nav>}
        <div className="panel-page" ref={page} onClickCapture={onLocalTab}>
          <PanelFrame.Provider value={page}>{children}</PanelFrame.Provider>
        </div>
      </main>
    </div>
  </div>
}
export default function V2Shell(props: Props) {
  return <PanelShortcuts><PanelLayout {...props} /></PanelShortcuts>
}
