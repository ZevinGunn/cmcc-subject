export type RefreshMode = 'enter' | 'manual' | 'poll'

// 只在当前面板实例内复用结果。返回列表时先展示上次成功的数据，过期才重新读取。
const FRESH_MS = 30_000

export function createPanelReader<T>(
  load: () => Promise<T>,
  handlers: { success: (value: T) => void; failure: (error: unknown) => void; loading: (busy: boolean) => void },
) {
  let active: Promise<void> | undefined
  let updatedAt: number | undefined

  function refresh(mode: RefreshMode = 'manual'): Promise<void> {
    if (active) return active
    if (mode === 'enter' && updatedAt !== undefined && Date.now() - updatedAt < FRESH_MS) return Promise.resolve()
    if (mode === 'manual' || updatedAt === undefined) handlers.loading(true)
    const request = Promise.resolve().then(load).then(value => {
      if (active !== request) return
      handlers.success(value)
      updatedAt = Date.now()
    }).catch(error => {
      if (active !== request) return
      updatedAt = undefined
      handlers.failure(error)
    }).finally(() => {
      if (active !== request) return
      active = undefined
      handlers.loading(false)
    })
    active = request
    return request
  }

  // 写入成功后，旧快照和旧错误都不得覆盖新数据。若有读取正在进行，补读一次最新值。
  function invalidate() {
    const pending = Boolean(active)
    active = undefined
    updatedAt = undefined
    return pending
  }

  return { refresh, invalidate }
}

export function pollWhileVisible(
  poll: () => void, interval: number,
  source: Pick<Document, 'hidden' | 'addEventListener' | 'removeEventListener'> = document,
) {
  let timer: ReturnType<typeof setInterval> | undefined
  function resume() {
    if (source.hidden) {
      clearInterval(timer)
      timer = undefined
    } else if (timer === undefined) {
      timer = setInterval(poll, interval)
      poll()
    }
  }
  if (!source.hidden) timer = setInterval(poll, interval)
  source.addEventListener('visibilitychange', resume)
  return () => {
    clearInterval(timer)
    source.removeEventListener('visibilitychange', resume)
  }
}
