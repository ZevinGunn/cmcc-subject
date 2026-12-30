import PanelMessage from '../../components/PanelMessage'
import { useRef, useState } from 'react'
import { FileUp, Loader2, X } from 'lucide-react'
import { filterWorkspaceCapture, MAX_MOBILE_HAR_BYTES, MOBILE_CAPTURE_ORIGIN, MOBILE_CAPTURE_PATHS } from '../../../../shared/workspaceCapture'
import { workspaceRequest, syncWarning, type AccountUpdate, type WorkspaceAccount, type WorkspaceCapturePreview } from '../../lib/workspaceApi'

const field = 'min-h-10 w-full min-w-0 rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 outline-none focus:border-blue-600 focus:ring-1 focus:ring-blue-600'

export default function WorkspaceHarImport({ disabled, onBusy, onImported }: {
  disabled: boolean
  onBusy: (busy: boolean) => void
  onImported: (account: WorkspaceAccount, verification: { ok: boolean; message?: string }, warning: string) => Promise<void>
}) {
  const [capture, setCapture] = useState<ReturnType<typeof filterWorkspaceCapture> | null>(null)
  const [previews, setPreviews] = useState<WorkspaceCapturePreview[]>([])
  const [selection, setSelection] = useState(''), [filename, setFilename] = useState('')
  const [busy, setBusy] = useState(''), [error, setError] = useState('')
  const input = useRef<HTMLInputElement>(null), epoch = useRef(0)
  const working = !!busy || disabled
  function clear() { epoch.current++; setCapture(null); setPreviews([]); setSelection(''); setFilename(''); setError('') }

  async function read(file: File) {
    clear()
    const current = epoch.current
    setBusy('preview'); onBusy(true)
    try {
      if (file.size > MAX_MOBILE_HAR_BYTES) throw new Error('HAR 文件超过 32 MB，请只导出一次 App 启动过程。')
      let parsed: unknown
      try { parsed = JSON.parse(await file.text()) } catch { throw new Error('文件不是有效的 HAR JSON，请重新导出 HAR 格式。') }
      const filtered = filterWorkspaceCapture(parsed)
      const result = await workspaceRequest<{ accounts: WorkspaceCapturePreview[] }>('/accounts/import-har/preview', 'POST', { capture: filtered.capture })
      if (current !== epoch.current) return
      setCapture(filtered); setFilename(file.name); setPreviews(result.accounts)
      setSelection(result.accounts.length === 1 ? result.accounts[0].id : '')
    } catch (error) { if (current === epoch.current) setError(error instanceof Error ? error.message : 'HAR 预览失败，请重新选择文件。') }
    finally { setBusy(''); onBusy(false) }
  }

  async function importAccount() {
    if (working || !capture || !selection) return
    setBusy('import'); setError(''); onBusy(true)
    try {
      const result = await workspaceRequest<AccountUpdate>('/accounts/import-har', 'POST', { capture: capture.capture, selectionId: selection, verifyMobileSession: true })
      const verified = result.verification?.ok === true && result.verification.appOk === true && result.account.state === 'ready'
      await onImported(result.account, { ok: verified, message: result.verification?.message }, syncWarning(result))
      clear()
    } catch (error) { setError(error instanceof Error ? error.message : '导入未确认，请先刷新账号列表核对结果。') }
    finally { setBusy(''); onBusy(false) }
  }

  return <section className="min-w-0 space-y-3 border-b border-zinc-200 pb-5" aria-labelledby="har-import-title">
    <div className="flex flex-wrap items-center justify-between gap-2"><h2 id="har-import-title" className="text-sm font-semibold text-zinc-900">手机缓存 HAR 导入</h2><details className="min-w-0 text-xs text-zinc-500"><summary className="cursor-pointer py-1 text-blue-700">抓包要求</summary><div className="mt-2 max-w-xl space-y-2 break-words leading-5">
      <p>保持手机 App 已登录，清空抓包记录后完全关闭并重新打开 App，等待首页加载。导出 HAR 时保留请求、响应正文和完整响应头。</p>
      <p>需要同一次启动中的初始化成功请求，以及任一种缓存登录成功请求（均为 POST）：</p><p className="break-all font-mono">{MOBILE_CAPTURE_ORIGIN}</p><ul className="list-disc space-y-1 pl-4">{MOBILE_CAPTURE_PATHS.map(path => <li key={path} className="break-all font-mono">{path}</li>)}</ul>
      <p>仅支持已验证的 iOS 加密版本 2 / 14。只有灵犀换票、缺少响应正文或已脱敏删除凭据的 HAR 无法恢复缓存登录。</p>
    </div></details></div>
    <p className="text-xs leading-5 text-zinc-500">系统只读取同一次 App 启动中的初始化和缓存登录成功请求，导入后将使用缓存核验 App 会话并验证灵犀。URL 携带查询参数或末尾斜杠也可以识别；原始 HAR 不保存。</p>
    <div className="flex flex-wrap items-center gap-3">
      <input ref={input} className="sr-only" tabIndex={-1} type="file" accept=".har,application/json" aria-label="HAR 抓包文件" disabled={working} onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; if (file) void read(file) }} />
      <button type="button" disabled={working} className="inline-flex min-h-10 items-center gap-2 rounded-md border border-zinc-300 bg-white px-3 text-sm font-medium text-zinc-700 hover:bg-zinc-50 active:bg-zinc-100 disabled:opacity-45" onClick={() => input.current?.click()}>{busy === 'preview' ? <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" /> : <FileUp className="h-4 w-4" />}{busy === 'preview' ? '解析并预览…' : '选择 HAR 文件'}</button>
      {filename && <span className="min-w-0 max-w-full break-all text-xs text-zinc-600">{filename} · {capture?.entryCount} 条登录记录</span>}
      {capture && <button type="button" aria-label="清除 HAR 文件" disabled={working} className="grid h-10 w-10 shrink-0 place-items-center rounded-md text-zinc-500 hover:bg-zinc-100 disabled:opacity-45" onClick={clear}><X className="h-4 w-4" /></button>}
    </div>
    {capture && <div className="flex flex-wrap items-end gap-3"><label className="block w-full max-w-sm space-y-1 text-xs text-zinc-600"><span>识别出的号码</span><select aria-label="识别出的号码" className={field} disabled={working} value={selection} onChange={event => setSelection(event.target.value)}><option value="">请选择本次要导入的号码</option>{previews.map(account => <option key={account.id} value={account.id}>{account.phoneMasked} · iOS {account.appVersion}</option>)}</select></label><button type="button" disabled={working || !selection} onClick={() => void importAccount()} className="inline-flex min-h-10 items-center justify-center gap-2 rounded-md border border-blue-600 bg-blue-600 px-3 text-sm font-medium text-white hover:bg-blue-700 active:bg-blue-800 disabled:opacity-45">{busy === 'import' && <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" />}{busy === 'import' ? '导入并验证中…' : '导入并验证'}</button></div>}
    <PanelMessage type="error" text={error} />
  </section>
}
