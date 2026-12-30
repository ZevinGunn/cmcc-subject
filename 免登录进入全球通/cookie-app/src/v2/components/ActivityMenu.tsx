import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { Popover } from 'antd'
import { ChevronDown, Search, X } from 'lucide-react'
import { ACTIVITY_MENU_GROUPS, ACTIVITY_OVERVIEW, findPanelEntries, type PanelEntry } from '../lib/panelNavigation'

type Props = { item: PanelEntry; current?: string; compact: boolean }

function ActivityDirectory({ id, current, compact }: { id: string; current?: string; compact: boolean }) {
  const [query, setQuery] = useState('')
  const directory = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const groups = ACTIVITY_MENU_GROUPS.map(group => ({
    label: group.label, items: findPanelEntries(query, group.items),
  })).filter(group => group.items.length)
  const overview = findPanelEntries(query, [ACTIVITY_OVERVIEW]).length > 0

  useLayoutEffect(() => {
    const list = directory.current
    if (!list || compact) return
    const viewport = list.closest('.panel-navigation')
    if (!viewport) return
    // 手机抽屉和隐藏的桌面导航挂载时可能没有高度。等容器可见再定位，之后允许自由滚动。
    const observer = new ResizeObserver(() => {
      if (!viewport.clientHeight) return
      observer.disconnect()
      const top = viewport.getBoundingClientRect().top
      const header = list.previousElementSibling?.clientHeight ?? 0
      const start = list.getBoundingClientRect().top - top - header - 8
      const selected = list.querySelector('[aria-current="page"]')?.getBoundingClientRect()
      const end = (selected?.bottom ?? top) - top - viewport.clientHeight + 12
      if (start > viewport.clientHeight / 3 || (selected && selected.top < top + header)) {
        viewport.scrollTop += Math.max(start, end)
      } else if (end > 0) {
        viewport.scrollTop += end
      }
    })
    observer.observe(viewport)
    return () => observer.disconnect()
  }, [compact, current])

  function reset() {
    setQuery('')
    input.current?.focus()
  }
  function link(entry: PanelEntry) {
    return <Link key={entry.href} className="activity-submenu-link" to={entry.href}
      aria-current={current === entry.href ? 'page' : undefined}>
      <entry.icon size={15} strokeWidth={1.8} aria-hidden />{entry.label}
    </Link>
  }
  return <div id={id} className="activity-submenu" role="region" aria-label="活动目录" ref={directory}>
    <div className="activity-submenu-search">
      <Search size={14} aria-hidden />
      <input ref={input} aria-label="搜索活动或权益" placeholder="搜索活动或权益"
        value={query} onChange={event => setQuery(event.target.value)} />
      {query && <button type="button" onClick={reset} aria-label="清空搜索"><X size={14} /></button>}
    </div>
    {overview && link(ACTIVITY_OVERVIEW)}
    {groups.map(group => <div key={group.label}>
      <h3>{group.label}</h3>
      {group.items.map(link)}
    </div>)}
    {!overview && !groups.length && <div className="activity-submenu-empty" role="status">
      没有匹配的活动<button type="button" onClick={reset}>重置搜索</button>
    </div>}
  </div>
}

export function ActivityMenu({ item, current, compact }: Props) {
  const { key } = useLocation()
  const id = useId()
  const button = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(Boolean(current) && !compact)
  useLayoutEffect(() => {
    setOpen(Boolean(current) && !compact)
  }, [key, current, compact])
  useEffect(() => {
    if (!open || !compact) return
    const narrow = matchMedia('(max-width: 991px)')
    const close = () => setOpen(false)
    narrow.addEventListener('change', close)
    return () => narrow.removeEventListener('change', close)
  }, [open, compact])

  function focusPopup(visible: boolean) {
    if (!visible) return
    const list = document.getElementById(id)
    if (!list) return
    const selected = list.querySelector('[aria-current="page"]')
    if (selected) {
      list.scrollTop = Math.max(0, selected.getBoundingClientRect().bottom - list.getBoundingClientRect().bottom + 12)
    }
    if (document.activeElement === button.current || document.activeElement === document.body) {
      list.querySelector('input')?.focus({ preventScroll: true })
    }
  }

  function handleKey(event: KeyboardEvent) {
    if (!open || event.key !== 'Escape' || event.nativeEvent.isComposing) return
    event.preventDefault()
    event.stopPropagation()
    setOpen(false)
    button.current?.focus()
  }
  const trigger = <button type="button" className="panel-menu-link activity-menu-trigger" ref={button}
    aria-label={item.label} aria-expanded={open} aria-controls={open ? id : undefined}
    data-current={Boolean(current)} title={compact ? item.label : undefined}
    onClick={compact ? undefined : () => setOpen(!open)}>
    <item.icon size={17} strokeWidth={1.8} aria-hidden />
    {!compact && <><span>{item.label}</span><ChevronDown size={15} aria-hidden /></>}
  </button>
  const menu = <ActivityDirectory key={key} id={id} current={current} compact={compact} />
  return <div className="activity-menu" onKeyDown={handleKey}>
    {compact ? <Popover placement="right" trigger="click" arrow={false} open={open} onOpenChange={setOpen} afterOpenChange={focusPopup}
      classNames={{ root: 'activity-menu-popup' }} styles={{ container: { padding: 0, background: '#14233d' } }}
      destroyOnHidden content={menu}>{trigger}</Popover> : <>{trigger}{open && menu}</>}
  </div>
}
