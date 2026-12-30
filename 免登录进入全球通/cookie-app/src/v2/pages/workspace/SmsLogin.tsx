import PanelMessage from '../../components/PanelMessage'
import { Button, Input } from 'antd'
import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { ApiClientError } from '../../lib/api'
import { workspaceRequest, verifyWorkspaceAccount, syncWarning, type AccountUpdate, type WorkspaceAccount } from '../../lib/workspaceApi'

const OfficialCaptcha = lazy(() => import('./OfficialCaptcha'))

type Props = {
  publicLink?: boolean
  accounts?: WorkspaceAccount[]
  busy: string
  onBusy: (name: string) => void
  onUpdated: (id: string) => void | Promise<void>
}

export default function SmsLogin({ publicLink, accounts, busy, onBusy, onUpdated }: Props) {
  const [phone, setPhone] = useState('')
  const [code, setCode] = useState('')
  const [attemptId, setAttemptId] = useState('')
  const [retryAt, setRetryAt] = useState(0)
  const [now, setNow] = useState(Date.now)
  const [challenge, setChallenge] = useState<{ root: string; token?: string }>()
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [pending, setPending] = useState<WorkspaceAccount>()
  const updating = useRef(false)
  const remaining = Math.max(0, Math.ceil((retryAt - now) / 1000))
  const canSend = !busy && /^1[3-9]\d{9}$/.test(phone) && !remaining
  const canLogin = !busy && !!attemptId && /^\d{6}$/.test(code) && (!challenge || !!challenge.token)
  const retry = accounts ? accounts.find(a => a.id === pending?.id && a.state === 'app_ready') : pending

  useEffect(() => {
    if (retryAt <= Date.now()) return
    const timer = window.setInterval(() => {
      setNow(Date.now())
      if (Date.now() >= retryAt) window.clearInterval(timer)
    }, 1000)
    return () => window.clearInterval(timer)
  }, [retryAt])

  async function openChallenge() {
    setChallenge({ root: '' })
    const { resourceRoot } = await workspaceRequest<{ resourceRoot: string }>('/auth/challenge', 'POST', { phone, attemptId })
    setChallenge({ root: resourceRoot })
  }

  async function run(name: string, work: () => Promise<void>) {
    if (updating.current || busy) return
    updating.current = true
    onBusy(name)
    setError('')
    setNotice('')
    try { await work() }
    catch (err) {
      if (name === 'login' && err instanceof ApiClientError && err.errorCode === '214100') {
        try { await openChallenge() }
        catch { setError('官方验证暂时无法加载，请重新打开验证。') }
      } else setError(err instanceof Error ? err.message : '请求失败，请稍后重试。')
    } finally {
      updating.current = false
      onBusy('')
    }
  }

  function cooldown(seconds: number) {
    const start = Date.now()
    setNow(start)
    setRetryAt(start + 1000 * (Number.isFinite(seconds) && seconds >= 0 ? seconds : 60))
  }

  function send() {
    if (!canSend) return
    void run('sms', async () => {
      cooldown(60)
      const value = await workspaceRequest<{ attemptId: string; retryAfter: number; phoneMasked: string }>('/auth/sms', 'POST', { phone })
      if (!value?.attemptId) throw new Error('未收到验证码发送结果。')
      setAttemptId(value.attemptId)
      setCode('')
      setChallenge(undefined)
      cooldown(value.retryAfter)
      setNotice('验证码已发送至 ' + value.phoneMasked)
    })
  }

  function login() {
    if (!canLogin) return
    void run('login', async () => {
      const result = await workspaceRequest<AccountUpdate>('/auth/login', 'POST', { phone, code, attemptId, sliderToken: challenge?.token })
      const { account, verification } = result
      if (!account?.id || !account.phoneMasked || !['ready', 'app_ready'].includes(account.state)) {
        throw new Error('未确认 App 登录状态，请刷新账号后核对。')
      }
      setCode('')
      setAttemptId('')
      setChallenge(undefined)
      const verified = verification?.ok && account.state === 'ready'
      setPending(verified ? undefined : account)
      setError(syncWarning(result))
      if (verified) setNotice(account.phoneMasked + ' App 登录成功，灵犀已验证，可用于口令任务')
      await onUpdated(account.id)
    })
  }

  async function verify() {
    if (!retry) return
    const result = await verifyWorkspaceAccount(retry)
    setPending(result.verification.ok ? undefined : result.account)
    setError([!result.verification.ok && (result.verification.message || '灵犀验证未完成，请稍后重试。'), syncWarning(result)].filter(Boolean).join(' · '))
    if (result.verification.ok) setNotice(result.account.phoneMasked + ' 灵犀登录态已验证')
    await onUpdated(result.account.id)
  }

  return <form className="space-y-3" onSubmit={event => { event.preventDefault(); login() }}>
    {publicLink && <h2 className="text-sm font-semibold">短信登录</h2>}
    <label className="block space-y-1 text-sm"><span>手机号码</span>
      <Input aria-label="手机号码" type="tel" inputMode="numeric" autoComplete="tel" maxLength={11} value={phone} disabled={!!busy}
        onChange={e => {
          setPhone(e.target.value.replace(/\D/g, ''))
          setAttemptId(''); setCode(''); setChallenge(undefined); setPending(undefined); setError(''); setNotice('')
        }} />
    </label>
    <div className="flex items-end gap-2">
      <label className="min-w-0 flex-1 space-y-1 text-sm"><span>短信验证码</span>
        <Input aria-label="短信验证码" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code}
          disabled={!!busy} onChange={e => setCode(e.target.value.replace(/\D/g, ''))} />
      </label>
      <Button htmlType="button" disabled={!canSend} onClick={send}>{busy === 'sms' ? '发送中…' : remaining ? remaining + ' 秒' : '获取验证码'}</Button>
    </div>
    {challenge && <div className="space-y-2">
      <p>{challenge.token ? '官方验证已完成，可以继续登录。' : '请手动完成中国移动官方滑块验证。'}</p>
      {challenge.root && !challenge.token && <Suspense fallback={null}>
        <OfficialCaptcha resourceRoot={challenge.root} onSuccess={token => { setChallenge({ ...challenge, token }); setError('') }} />
      </Suspense>}
      <Button disabled={!!busy} onClick={() => void run('captcha', openChallenge)}>重新打开验证</Button>
    </div>}
    <Button htmlType="submit" type="primary" disabled={!canLogin}>{busy === 'login' ? '登录并验证中…' : '登录 App'}</Button>
    <PanelMessage text={error} type="error" />
    <PanelMessage text={notice} />
    {retry && <div className="space-y-2 text-sm" role="status">
      <p>{retry.phoneMasked} App 已登录，灵犀待验证。无需重新获取验证码。</p>
      <Button disabled={!!busy} onClick={() => void run('verify', verify)}>{busy === 'verify' ? '验证中…' : '重试灵犀验证'}</Button>
    </div>}
    <p className="text-xs leading-5">登录后自动验证灵犀。新登录可能改变运营商的同号会话状态。{publicLink ? '仅在当前授权范围内更新。' : '管理员账号会同步至账号中心。'}</p>
  </form>
}
