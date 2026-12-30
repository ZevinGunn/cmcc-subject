import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { Button, Input, Modal, type InputRef } from 'antd'
import { CornerDownLeft, Search, Star } from 'lucide-react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { findPanelEntries, PANEL_ENTRIES, panelEntryForPath, type PanelEntry } from '../lib/panelNavigation'

const storageKey = 'cookie-app:shortcuts:v1'
const defaults = ['/v2/workspace/commands', '/v2/modules/lingxi-welfare', '/v2/activities/checkin', '/v2/activities/recharge', '/v2/activities/coupons', '/v2/workspace/cloud-drive']
const byHref = new Map(PANEL_ENTRIES.map(item => [item.href, item]))
function readShortcuts() {
  try {
    const stored = JSON.parse(localStorage.getItem(storageKey) ?? 'null')
    if (Array.isArray(stored)) return Array.from(new Set<string>(stored.flatMap(key => {
      if (typeof key !== 'string' || (key !== '/v2' && !key.startsWith('/v2/'))) return []
      const [path, search] = key.split('?')
      const entry = panelEntryForPath(path, search)
      return entry ? [entry.href] : []
    })))
  } catch { /* 在不允许持久存储的浏览器中使用会话内设置。 */ }
  return defaults
}
const Context = createContext({ shortcuts: defaults.map(key => byHref.get(key)!), openSearch: () => {} })
export const useShortcuts = () => useContext(Context)

export function PanelShortcuts({ children }: { children: ReactNode }) {
  const [pinned, setPinned] = useState(readShortcuts)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState(0)
  const input = useRef<InputRef>(null)
  const navigate = useNavigate()
  const location=useLocation()
  const [recent,setRecent]=useState<string[]>(()=>{
    try {
      const stored:unknown=JSON.parse(sessionStorage.getItem('panel-recent')||'[]')
      return Array.isArray(stored)?stored.filter(key=>byHref.has(key)).slice(0,5):[]
    } catch { return [] }
  })
  useEffect(()=>{
    const current=panelEntryForPath(location.pathname, location.search)
    if (!current) return
    setRecent(previous=>[current.href,...previous.filter(key=>key!==current.href)].slice(0,5))
  },[location.pathname,location.search])
  useEffect(()=>{try{sessionStorage.setItem('panel-recent',JSON.stringify(recent))}catch{/* 隐私模式 */}},[recent])
  const results = query.trim()?findPanelEntries(query):[...recent.map(key=>byHref.get(key)!),...PANEL_ENTRIES.filter(e=>!recent.includes(e.href))]
  function openSearch() {
    setQuery('')
    setSelected(0)
    setOpen(true)
  }
  function togglePin(href: string) {
    const next = pinned.includes(href) ? pinned.filter(id => id !== href) : [...pinned, href]
    setPinned(next)
    try { localStorage.setItem(storageKey, JSON.stringify(next)) } catch { /* 保留当前会话设置。 */ }
  }
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'k' || event.isComposing || event.defaultPrevented) return
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return
      event.preventDefault()
      openSearch()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  function choose(entry: PanelEntry) {
    setOpen(false)
    navigate(entry.href)
  }
  return <Context.Provider value={{ shortcuts: pinned.map(href => byHref.get(href)!), openSearch }}>
    {children}
    <Modal open={open} title="搜索能力" width={560} footer={null} onCancel={() => setOpen(false)}
      afterOpenChange={visible => { if (visible) input.current?.focus() }} destroyOnHidden className="panel-finder">
      <Input ref={input} aria-label="搜索页面或活动" allowClear size="large" prefix={<Search size={17} />}
        placeholder="输入名称或关键词" value={query} onChange={e => { setQuery(e.target.value); setSelected(0) }}
        aria-controls="panel-choices" aria-activedescendant={results.length ? 'panel-choice-' + selected : undefined}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || !results.length) return
          if (event.key === 'Enter') { event.preventDefault(); choose(results[selected]); return }
          if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return
          event.preventDefault()
          const next = (selected + (event.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length
          setSelected(next)
          document.getElementById('panel-choice-' + next)?.scrollIntoView({ block: 'nearest' })
        }} />
      <div className="panel-choices" id="panel-choices" key={query}>
        {results.map((item, i) => {
          const active = pinned.includes(item.href)
          return <div key={item.href} data-selected={i === selected}>
            <Link to={item.href} aria-label={item.label} id={'panel-choice-' + i} onClick={() => setOpen(false)}>
              <item.icon size={17} /><span>{item.label}</span><small>{!query.trim()&&recent.includes(item.href)?'最近访问':item.parent ? byHref.get(item.parent)?.label : ''}</small>
            </Link>
            <Button type="text" aria-pressed={active} aria-label={(active ? '取消常用 ' : '设为常用 ') + item.label}
              onClick={() => togglePin(item.href)} icon={<Star size={16} fill={active ? 'currentColor' : 'none'} />} />
          </div>
        })}
        {!results.length && <p role="status">没有匹配的功能</p>}
      </div>
      <div className="finder-help"><span>点星标设置首页常用入口</span><span>↑ ↓ 选择 · <CornerDownLeft size={13} /> 打开</span></div>
    </Modal>
  </Context.Provider>
}
