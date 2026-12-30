// 旧浏览器需要临时选区。即使聚焦、选择或复制失败，也不能留下带内容的节点。
export function copyWithTextarea(text: string, focus = false): boolean {
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.style.position = 'fixed'
  textarea.style.opacity = '0'
  document.body.appendChild(textarea)
  try {
    if (focus) textarea.focus()
    textarea.select()
    return document.execCommand('copy')
  } finally {
    textarea.value = ''
    textarea.remove()
  }
}

export type CopyPolicy = 'legacy' | 'confirmed'

export async function copyText(text: string, policy: CopyPolicy = 'legacy'): Promise<void> {
  if (!text && policy === 'legacy') return
  if (navigator.clipboard && window.isSecureContext) {
    await navigator.clipboard.writeText(text)
    return
  }
  // 旧管理页只依赖异常，公开页和卡券页还要检查浏览器返回值。
  const copied = copyWithTextarea(text, policy === 'legacy')
  if (!copied && policy === 'confirmed') throw new Error('复制失败，请检查浏览器剪切板权限')
}
