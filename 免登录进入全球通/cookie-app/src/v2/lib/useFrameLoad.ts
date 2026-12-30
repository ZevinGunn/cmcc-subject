import { useCallback, useLayoutEffect, useRef, useState } from 'react'

// 只在真实文档地址或主动刷新序号改变时重置。内嵌页同步页签不应重新进入加载状态。
export function useFrameLoad(documentKey: string) {
  const [loading, setLoading] = useState(Boolean(documentKey))
  const [error, setError] = useState('')
  const timer = useRef<number>()
  useLayoutEffect(() => {
    setError('')
    setLoading(Boolean(documentKey))
    if (!documentKey) return
    timer.current = window.setTimeout(() => {
      setLoading(false)
      setError('页面加载超时，请检查网络后重试。')
    }, 20000)
    return () => window.clearTimeout(timer.current)
  }, [documentKey])

  const finish = useCallback((message = '') => {
    window.clearTimeout(timer.current)
    setError(message)
    setLoading(false)
  }, [])
  return { loading, error, finish }
}
