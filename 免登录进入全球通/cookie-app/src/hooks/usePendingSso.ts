import { useState } from 'react'
import { copyText, type CopyPolicy } from '@/lib/clipboard'

export function usePendingSso(
  setSuccess: (message: string) => void,
  setError: (message: string) => void,
  policy: CopyPolicy,
) {
  const [pendingSso, setPendingSso] = useState<{ url: string; destination: string } | null>(null)

  function openPendingSsoUrl() {
    if (!pendingSso) return
    window.open(pendingSso.url, '_blank', 'noopener,noreferrer')
    setSuccess(`已在新标签页打开${pendingSso.destination}`)
    setPendingSso(null)
  }

  async function copyPendingSsoUrl() {
    if (!pendingSso) return
    try {
      await copyText(pendingSso.url, policy)
      setSuccess(`${pendingSso.destination}跳转链接已复制`)
      setPendingSso(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : '复制链接失败')
    }
  }

  return { pendingSso, setPendingSso, openPendingSsoUrl, copyPendingSsoUrl }
}
