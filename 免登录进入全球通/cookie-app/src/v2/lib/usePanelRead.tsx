import { createContext, useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import { usePanelControls } from '../components/PanelProvider'
import { pollWhileVisible } from './panelRequests'

type Read<T> = (signal: AbortSignal) => Promise<T>
type Snapshot<T> = { updatedAt?: number; data: T | null; loading: boolean; failed: boolean }
type Options = { localOnly?: boolean; enabled?: boolean; dependsOnAccounts?: boolean; freshMs?: number; pollMs?: number; timeoutMs?: number }

function resource<T>(load: Read<T>) {
  const listeners = new Set<() => void>()
  let value: Snapshot<T> = { data: null, loading: false, failed: false }
  let updatedAt = 0
  let version = -1
  let pending: AbortController | undefined

  function publish(next: Snapshot<T>) {
    value = next
    listeners.forEach(listener => listener())
  }

  function read(nextVersion: number, freshMs: number, timeoutMs: number, force = false) {
    if (nextVersion < version) return
    if (nextVersion === version && !force &&
      (pending || (!value.failed && value.data !== null && Date.now() - updatedAt < freshMs))) return
    version = nextVersion
    pending?.abort()
    const controller = new AbortController()
    pending = controller
    publish({ ...value, loading: true })
    const timeout = window.setTimeout(() => {
      if (pending !== controller) return
      pending = undefined
      controller.abort()
      publish({ ...value, loading: false, failed: true })
    }, timeoutMs)
    Promise.resolve().then(() => load(controller.signal)).then(data => {
      if (pending !== controller) return
      updatedAt = Date.now()
      pending = undefined
      publish({ data, updatedAt, loading: false, failed: false })
    }, error => {
      if (pending !== controller) return
      pending = undefined
      const denied = error?.status === 401 || error?.status === 403
      publish({ updatedAt: denied ? undefined : value.updatedAt, data: denied ? null : value.data, loading: false, failed: true })
    }).finally(() => window.clearTimeout(timeout))
  }
  return {
    read,
    snapshot: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    dispose() { pending?.abort(); pending = undefined },
  }
}

type Resources = Map<Read<unknown>, ReturnType<typeof resource<unknown>>>
const ReadContext = createContext<Resources | null>(null)

// 只在本次管理面板授权有效期间共享，退出、重新鉴权或切换用户时释放。
export function PanelReadScope({ children }: { children: ReactNode }) {
  const [resources] = useState<Resources>(() => new Map())
  useEffect(() => () => {
    resources.forEach(item => item.dispose())
  }, [resources])
  return <ReadContext.Provider value={resources}>{children}</ReadContext.Provider>
}

// 使用模块级稳定读取函数作为键。同一资源的路由、焦点恢复和定时刷新复用在途请求。
export function usePanelRead<T>(load: Read<T>, {
  localOnly = false, enabled = true, dependsOnAccounts = false, freshMs = 15_000, pollMs = 30_000, timeoutMs = 10_000,
}: Options = {}) {
  const { isLive, refreshVersion: manualVersion, accountVersion } = usePanelControls()
  const refreshVersion = manualVersion + (dependsOnAccounts ? accountVersion : 0)
  const context = useContext(ReadContext)
  // 翻页、筛选等动态查询只保留当前请求，避免每次切换都在授权作用域中永久占用一个缓存项。
  const resources = localOnly ? null : context
  const entry = useMemo(() => {
    if (!resources) return resource(load)
    if (!resources.has(load)) resources.set(load, resource(load))
    return resources.get(load) as ReturnType<typeof resource<T>>
  }, [resources, load])
  useEffect(() => {
    if (!resources) return () => entry.dispose()
  }, [resources, entry])
  const snapshot = useSyncExternalStore(entry.subscribe, entry.snapshot, entry.snapshot)
  const retry = useCallback(() => {
    if (enabled) entry.read(refreshVersion, freshMs, timeoutMs, true)
  }, [enabled, entry, refreshVersion, freshMs, timeoutMs])

  useEffect(() => {
    if (!enabled) return
    let active = true
    function enter() {
      if (!active || document.hidden) return
      document.removeEventListener('visibilitychange', enter)
      entry.read(refreshVersion, freshMs, timeoutMs)
    }
    // StrictMode 的试挂载不发请求。
    if (document.hidden) document.addEventListener('visibilitychange', enter)
    else queueMicrotask(enter)
    return () => {
      active = false
      document.removeEventListener('visibilitychange', enter)
    }
  }, [enabled, entry, refreshVersion, freshMs, timeoutMs])
  useEffect(() => {
    if (!enabled || !isLive || pollMs <= 0) return
    const refresh = () => { if (!document.hidden) entry.read(refreshVersion, freshMs, timeoutMs) }
    const stop = pollWhileVisible(refresh, pollMs)
    window.addEventListener('focus', refresh)
    return () => { stop(); window.removeEventListener('focus', refresh) }
  }, [enabled, isLive, pollMs, entry, refreshVersion, freshMs, timeoutMs])
  return { ...snapshot, retry }
}
