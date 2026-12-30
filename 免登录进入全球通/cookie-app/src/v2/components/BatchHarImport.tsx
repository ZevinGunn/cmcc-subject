import { useRef, useState } from 'react'
import { Alert, Button, Modal, Table } from 'antd'
import { FileUp } from 'lucide-react'
import { filterWorkspaceCapture, MAX_MOBILE_HAR_BYTES } from '../../../shared/workspaceCapture'
import { verifyWorkspaceAccount, workspaceRequest, syncWarning, type AccountUpdate, type WorkspaceAccount, type WorkspaceCapturePreview } from '../lib/workspaceApi'

type Result = { account?: WorkspaceAccount; verified?: boolean; appOk?: boolean; shared: boolean; syncError?: string; activityError?: string; error?: string }

function ImportForm({ onBusy, onUpdated }: { onBusy: (value: boolean) => void; onUpdated: () => void }) {
  const input = useRef<HTMLInputElement>(null)
  const [capture, setCapture] = useState<ReturnType<typeof filterWorkspaceCapture>['capture']>()
  const [rows, setRows] = useState<WorkspaceCapturePreview[]>([])
  const [selected, setSelected] = useState<string[]>([])
  const [results, setResults] = useState<Record<string, Result>>({})
  const [working, setWorking] = useState('')
  const [error, setError] = useState('')
  const [files, setFiles] = useState<string[]>([])
  const [current, setCurrent] = useState('')
  const pendingRequest = useRef(false)
  async function read(files: File[]) {
    if (pendingRequest.current || working || !files.length) return
    pendingRequest.current = true
    setWorking('preview'); onBusy(true); setError(''); setResults({}); setRows([]); setCapture(undefined); setFiles([])
    try {
      if (files.length > 20 || files.reduce((total, f) => total + f.size, 0) > 128 * 1024 * 1024) {
        throw new Error('每批最多选择 20 个文件，总大小不超过 128 MB。')
      }
      const entries: ReturnType<typeof filterWorkspaceCapture>['capture']['log']['entries'] = []
      for (const file of files) {
        if (file.size > MAX_MOBILE_HAR_BYTES) throw new Error(`${file.name} 超过单文件 32 MB 限制。`)
        let value: unknown
        try { value = JSON.parse((await file.text()).replace(/^\uFEFF/, '')) }
        catch { throw new Error(`${file.name} 不是有效的 HAR JSON。`) }
        // 初始化和登录记录可能分在不同文件，合并后统一匹配。
        entries.push(...filterWorkspaceCapture(value).capture.log.entries)
      }
      const filtered = filterWorkspaceCapture({ log: { entries } })
      const preview = await workspaceRequest<{ accounts: WorkspaceCapturePreview[] }>('/accounts/import-har/preview', 'POST', { capture: filtered.capture })
      if (!preview.accounts.length) throw new Error('未识别到可导入的缓存登录记录。')
      setCapture(filtered.capture); setRows(preview.accounts); setSelected(preview.accounts.map(a => a.id)); setFiles(files.map(f => f.name))
    } catch (e) { setError(e instanceof Error ? e.message : 'HAR 解析失败，请重新选择文件。') }
    finally { pendingRequest.current = false; setWorking(''); onBusy(false) }
  }
  async function run(mode: 'update' | 'save' | 'verify') {
    if (pendingRequest.current || working || !capture) return
    pendingRequest.current = true
    setWorking(mode); onBusy(true); setError('')
    try {
      for (const row of rows.filter(r => selected.includes(r.id))) {
        let result = results[row.id]
        const needsSave = mode !== 'verify' && !(result?.account && result.shared)
        if (!needsSave && (mode === 'save' || !result?.account || result.verified)) continue
        setCurrent(row.phoneMasked)
        if (needsSave) {
          try {
            const { account, moduleSync, activitySync } = await workspaceRequest<AccountUpdate>('/accounts/import-har', 'POST', { capture, selectionId: row.id, syncModules: true, deferVerification: true })
            if (!account?.id || account.phoneMasked !== row.phoneMasked || account.credentialKind !== 'mobile_cache') {
              throw new Error('账号与预览不符，请刷新核对')
            }
            const unchanged = result?.account?.id === account.id && result.account.revision === account.revision
            result = {
              account, shared: moduleSync?.ok === true, activityError: syncWarning({ activitySync }),
              syncError: moduleSync?.ok === true ? undefined : moduleSync?.message || '账号中心同步待重试',
              appOk: unchanged && result.appOk, verified: unchanged && result.verified,
            }
          } catch (e) {
            result = { ...result, shared: false, syncError: e instanceof Error ? e.message : '导入结果未确认' }
            setResults(previous => ({ ...previous, [row.id]: result }))
            continue
          }
          const saved = result
          setResults(previous => ({ ...previous, [row.id]: saved }))
        }
        if (mode !== 'save' && result.account && !result.verified) {
          try {
            const { account, verification, moduleSync, activitySync } = await verifyWorkspaceAccount(result.account)
            result = {
              ...result, account, appOk: verification.appOk, verified: verification.ok, error: verification.message,
              shared: moduleSync?.ok ?? result.shared,
              syncError: moduleSync ? syncWarning({ moduleSync }) : result.syncError,
              activityError: activitySync ? syncWarning({ activitySync }) : result.activityError,
            }
          } catch (e) {
            result = { ...result, error: e instanceof Error ? e.message : '核验结果未确认，缓存已保留' }
          }
          setResults(previous => ({ ...previous, [row.id]: result }))
        }
      }
    } finally { pendingRequest.current = false; setWorking(''); setCurrent(''); onBusy(false); onUpdated() }
  }
  const done = Object.values(results)
  const activityPending = done.filter(row => row.activityError).length
  const pending = selected.some(id => !(results[id]?.account && results[id]?.shared))
  const toVerify = selected.some(id => results[id]?.account && !results[id]?.verified)
  return <div className="space-y-4">
    <p className="text-sm text-zinc-600">可一次选择多份 HAR，每个文件最大 32 MB。浏览器只上传初始化和缓存登录记录，按号码合并更新，已有任务和历史保留。</p>
    <input ref={input} className="sr-only" type="file" multiple accept=".har,application/json" aria-label="批量 HAR 文件"
      disabled={!!working} onChange={e => { const files = Array.from(e.target.files || []); e.target.value = ''; void read(files) }} />
    <Button icon={<FileUp size={16} />} disabled={!!working} loading={working === 'preview'} onClick={() => input.current?.click()}>选择 HAR 文件</Button>
    {!!files.length && <div className="break-all text-xs text-zinc-500">{files.join('、')}<p className="mt-2">识别 {rows.length} 个号码，已选 {selected.length} 个</p></div>}
    {error && <Alert type="error" showIcon title={error} />}
    {!!rows.length && <Table<WorkspaceCapturePreview> size="small" rowKey="id" dataSource={rows} pagination={false} scroll={{ y: 280, x: 460 }}
      rowSelection={{ selectedRowKeys: selected, onChange: ids => setSelected(ids.map(String)), getCheckboxProps: () => ({ disabled: !!working }) }}
      columns={[
        { title: '号码', dataIndex: 'phoneMasked', width: 164, render: (phone, row) => {
          const result = results[row.id]
          return <div><span className="whitespace-nowrap tabular-nums">{phone}</span>
            {(result?.syncError || result?.activityError || result?.error) && <small role="status" className="block max-w-56 break-words text-red-700">
              {[result.syncError, result.activityError, result.error].filter(Boolean).join(' · ')}
            </small>}
          </div>
        } },
        { title: 'App 与灵犀', key: 'verified', width: 145, render: (_, row) => {
          const result = results[row.id]
          if (current === row.phoneMasked) return '处理中…'
          if (result?.verified) return '均有效'
          if (result?.appOk) return '灵犀待验证'
          if (result?.account) return 'App 待验证'
          return result ? '待重试' : '待更新'
        } },
        { title: '账号中心', key: 'shared', width: 110, render: (_, row) => results[row.id]?.shared ? '已同步' : results[row.id] ? '待重试' : '待同步' },
      ]} />}
    {!!done.length && <div role="status" className="text-sm text-zinc-600">缓存保存 {done.filter(r => r.account).length} 个，App 与灵犀均有效 {done.filter(r => r.verified).length} 个，账号中心同步 {done.filter(r => r.shared).length} 个。</div>}
    {activityPending > 0 && <p role="alert" className="text-sm text-amber-800">有 {activityPending} 个号码的活动同步未确认，请核对各号码详情。</p>}
    <p className="text-xs leading-5 text-zinc-500">更新并验证会按所选号码核验 App 会话并完成灵犀换票，不发送短信或口令。仅保存缓存会推迟验证。</p>
    <div className="flex flex-wrap items-center gap-3">
      {pending || !done.length ? <>
        <Button type="primary" disabled={!capture || !pending || !!working} loading={working === 'update'} onClick={() => void run('update')}>
          {done.length ? '重试未完成号码' : '更新并验证'}
        </Button>
        <Button disabled={!capture || !pending || !!working} loading={working === 'save'} onClick={() => void run('save')}>仅保存缓存</Button>
      </> : toVerify && <Button type="primary" disabled={!!working} loading={working === 'verify'} onClick={() => void run('verify')}>验证未通过的号码</Button>}
      {current && <span role="status" className="text-sm text-zinc-500">正在更新 {current}</span>}
    </div>
  </div>
}

export default function BatchHarImport({ onUpdated, open, onClose }: { onUpdated: () => void; open: boolean; onClose: () => void }) {
  const [busy, setBusy] = useState(false)
  return <>
    <Modal title="导入与更新账号缓存" open={open} onCancel={() => { if (!busy) onClose() }} footer={null} width={680}
      closable={!busy} keyboard={!busy} mask={{ closable: !busy }} destroyOnHidden>
      <ImportForm onBusy={setBusy} onUpdated={onUpdated} />
    </Modal>
  </>
}
