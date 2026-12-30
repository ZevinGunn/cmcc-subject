import { useEffect } from 'react'

// 仅统一滚动锁和 Escape。焦点管理与具体表单的关闭条件由调用者决定。
export function useDialogDismiss(
  onClose: () => void,
  { open = true, saving = false }: { open?: boolean; saving?: boolean } = {},
) {
  useEffect(() => {
    if (!open) return
    const previousOverflow = document.body.style.overflow
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !saving) onClose()
    }
    document.body.style.overflow = 'hidden'
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.body.style.overflow = previousOverflow
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [onClose, open, saving])
}
