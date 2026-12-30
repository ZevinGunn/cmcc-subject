import PanelMessage from '../../components/PanelMessage'
import { useCallback, useRef, useState } from 'react'
import { Button, Input, Modal } from 'antd'
import { Link } from 'react-router-dom'
import { readEvents, updateMaintenance, type MaintainedAccount } from '../../lib/accountMaintenance'
import { authorization, sources, verifiedTime, type Source } from '../../lib/numberDirectory'
import { usePanelRead } from '../../lib/usePanelRead'
import { syncWarning, verifyWorkspaceAccount } from '../../lib/workspaceApi'

const labels = { active: '正常在线', degraded: '降级重试中', login_required: '需重新验证', risk_blocked: '风控熔断' }

function time(seconds?: number) {
  const date = new Date((seconds || 0) * 1000)
  return seconds && Number.isFinite(date.getTime()) ? verifiedTime(date.toISOString()) : '暂无记录'
}

function MaintenanceEvents({ accountId }: { accountId: string }) {
  const load = useCallback((signal: AbortSignal) => readEvents(accountId, signal), [accountId])
  const { data: events, failed, retry } = usePanelRead(load, { localOnly: true, pollMs: 0 })
  if (failed) return <><PanelMessage type="error" text="读取账号日志失败。" /><Button onClick={retry}>重试</Button></>
  if (!events) return <p role="status">正在读取账号日志…</p>
  return <div className="pool-events">
    {events.length === 0 && '暂无账号日志'}
    {events.map((event, index) => <div key={index}>
      <small>{time(event.created_at)}</small>
      <p><strong>{event.event_type}</strong> {event.code} {event.message}</p>
    </div>)}
  </div>
}

type Access = { locked: boolean; onUpdated: () => void }

export function LoginSource({ source, phoneMasked, locked, onUpdated }: Access & { source: Source; phoneMasked: string }) {
  const [checking, setChecking] = useState(false)
  const [notice, setNotice] = useState('')
  const [warning, setWarning] = useState('')
  const pending = useRef(false)
  async function verify() {
    if (pending.current || locked) return
    pending.current = true
    setChecking(true)
    setWarning(''); setNotice('')
    try {
      const result = await verifyWorkspaceAccount({ id: source.id, credentialKind: source.kind, revision: source.revision, phoneMasked })
      const { verification } = result
      if (verification.ok) setNotice('灵犀已验证')
      setWarning([!verification.ok && (verification.message || '验证未通过，请核对登录状态。'), syncWarning(result)].filter(Boolean).join(' · '))
    } catch (error) {
      setWarning(error instanceof Error ? error.message : '未确认验证结果，请刷新核对。')
    } finally {
      pending.current = false
      setChecking(false)
      onUpdated()
    }
  }
  return <div>
    <div className="pool-source">
      <div>{sources[source.kind]} · App {authorization(source.health)} · 灵犀{authorization(source.lingxi)}
        <small>App · {verifiedTime(source.checkedAt)}</small>
        {source.appCheckUntil && <small>App 本地核验有效至 {verifiedTime(source.appCheckUntil)}</small>}
        {source.verifiedAt && <small>灵犀 · {verifiedTime(source.verifiedAt)}</small>}
        {source.lingxiCheckUntil && <small>灵犀本地核验有效至 {verifiedTime(source.lingxiCheckUntil)}</small>}
      </div>
      <div className="pool-tools">
        <Button size="small" loading={checking} disabled={locked || (source.kind !== 'snapshot' && !source.revision)}
          onClick={() => void verify()}>验证 / 换票</Button>
        <Link to={'/v2/workspace/lingxi?account=' + encodeURIComponent(source.id)}>对话</Link>
      </div>
    </div>
    <PanelMessage text={notice} />
    <PanelMessage text={warning} type="warning" />
  </div>
}

type Props = Access & {
  account: MaintainedAccount
  position: number
  total: number
  onMove?: (id: string, to: number) => void
}

export function AccountMaintenance({ account, position, total, locked, onUpdated, onMove }: Props) {
  const [dialog, setDialog] = useState<'events' | 'rename' | 'reset-breaker'>()
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [warning, setWarning] = useState('')
  const pending = useRef(false)
  const blocked = account.status === 'risk_blocked' || (account.breaker?.state && account.breaker.state !== 'closed')
  async function update(action: 'rename' | 'refresh' | 'reset-breaker') {
    if (pending.current || locked) return
    pending.current = true
    setBusy(true)
    setWarning(''); setNotice('')
    try {
      const result = await updateMaintenance(account.id, action, draft)
      if (action === 'refresh' && result.account.status !== 'active') {
        setWarning(result.account.message || '登录状态仍需核对。')
      } else setNotice(result.message || '已保存')
      setDialog(undefined)
    } catch (error) {
      setWarning(error instanceof Error ? error.message : '操作未确认，请刷新后重试。')
    } finally {
      pending.current = false
      setBusy(false)
      onUpdated()
    }
  }

  return <div>
    <strong>{account.source_app || 'App'} · {labels[account.status] || '待确认'}</strong>
    <small>{[account.package_name, account.credential_revision && '版本 ' + account.credential_revision,
      account.has_auto_login ? '已配置免密模板' : '未配置免密模板'].filter(Boolean).join(' · ')}</small>
    {account.message && <small>{account.message}</small>}
    <small>上次保活 {time(account.keepalive?.last_ok_at)}</small>
    {account.keepalive?.next_due_at ? <small>下次保活 {time(account.keepalive.next_due_at)}</small> : null}
    {blocked && <p role="alert">{account.breaker?.reason_message || '暂停保活中'}</p>}
    <div className="pool-tools">
      <Button size="small" disabled={locked || !!blocked} loading={busy && !dialog} onClick={() => void update('refresh')}>刷新保活</Button>
      <Button size="small" disabled={busy || locked} onClick={() => {
        setDraft(account.name || ''); setWarning(''); setDialog('rename')
      }}>备注</Button>
      <Button size="small" disabled={busy} onClick={() => setDialog('events')}>账号日志</Button>
      {blocked && <Button size="small" disabled={busy || locked} onClick={() => { setWarning(''); setDialog('reset-breaker') }}>解除熔断</Button>}
    </div>
    {onMove && total > 1 && <div className="pool-tools">
      <span>排序 {position + 1} / {total}</span>
      {(['置为主号', '上移', '下移'] as const).map((label, index) =>
        <Button size="small" key={label} disabled={busy || locked || (index === 2 ? position >= total - 1 : !position)}
          onClick={() => onMove(account.id, [0, position - 1, position + 1][index])}>{label}</Button>)}
    </div>}
    <PanelMessage text={notice} />
    {!dialog && <PanelMessage text={warning} type="warning" />}
    <Modal title={((dialog === 'events' ? '账号日志' : dialog === 'rename' ? '账号备注' : '解除熔断') + ' · ' + account.phone_masked)}
      open={!!dialog} okText={dialog === 'rename' ? '保存备注' : '确认解除'} cancelText="取消"
      footer={dialog === 'events' ? null : undefined} destroyOnHidden
      onOk={() => { if (dialog === 'rename' || dialog === 'reset-breaker') void update(dialog) }}
      okButtonProps={{ disabled: locked, danger: dialog === 'reset-breaker' }} confirmLoading={busy}
      onCancel={() => { if (!pending.current) setDialog(undefined) }}>
      {dialog === 'events' && <MaintenanceEvents accountId={account.id} />}
      {dialog === 'rename' && <Input aria-label="账号备注" placeholder="留空清除备注" maxLength={40} value={draft}
        disabled={busy} onChange={e => setDraft(e.target.value)} />}
      {dialog === 'reset-breaker' && <p>该号码将重新参与自动保活。请确认已处理暂停原因。</p>}
      {warning && dialog !== 'events' && <p role="alert">{warning}</p>}
    </Modal>
  </div>
}
