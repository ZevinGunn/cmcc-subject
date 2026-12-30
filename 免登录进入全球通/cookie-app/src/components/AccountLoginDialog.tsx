import { readJsonResponse } from '@/lib/accountResponse'
import { onlyDigits } from '@/lib/accountDisplay'
import type { ApiResponse as ApiResp } from '../../shared/apiResponse'
import PhoneInput from './PhoneInput'
import YunpanSmsVerification from './YunpanSmsVerification'
import { useEffect, useMemo, useState } from 'react'
import { CheckCircle2, FileUp, Info, KeyRound, Loader2, Phone, QrCode, RefreshCcw, Save } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useQrLogin } from '@/hooks/useQrLogin'

export type LoginMethod = 'cmcc_sms' | 'cmcc_qr' | 'manual_cookie' | 'cmcc_app_cookie' | 'yunpan' | 'app_token'

export type LoginAccountSummary = {
  id?: string
  phone?: string
  label?: string
  phoneMasked?: string
  lastLoginMethod?: LoginMethod
  hasCmccNativeAppCookie?: boolean
}

type Props = {
  open: boolean
  title?: string
  account?: LoginAccountSummary
  publicLinkId?: string
  defaultMethod?: LoginMethod
  apiFetch?: typeof fetch
  onClose: () => void
  onSuccess: (args: {
    accountId: string
    account?: LoginAccountSummary
    cookie?: string
    method: LoginMethod
    warning?: string
  }) => void | Promise<void>
}

function methodFromAccount(account?: LoginAccountSummary): LoginMethod {
  if (account?.hasCmccNativeAppCookie) return 'cmcc_app_cookie'
  if (account?.lastLoginMethod === 'yunpan') return 'yunpan'
  if (account?.lastLoginMethod === 'cmcc_qr') return 'cmcc_qr'
  if (account?.lastLoginMethod === 'manual_cookie') return 'manual_cookie'
  if (account?.lastLoginMethod === 'app_token') return 'app_token'
  return 'cmcc_sms'
}

export default function AccountLoginDialog({
  open,
  title,
  account,
  publicLinkId,
  defaultMethod,
  apiFetch = fetch,
  onClose,
  onSuccess,
}: Props) {
  const [method, setMethod] = useState<LoginMethod>(defaultMethod || methodFromAccount(account))
  const [phone, setPhone] = useState(account?.phone || '')
  const [label, setLabel] = useState(account?.label || '')
  const [code, setCode] = useState('')
  const [cookie, setCookie] = useState('')
  const [appCookie, setAppCookie] = useState('')
  const [appToken, setAppToken] = useState('')
  const [appTokenSid, setAppTokenSid] = useState('')
  const [appTokenActivityUrl, setAppTokenActivityUrl] = useState('')
  const [appTokenJson, setAppTokenJson] = useState('')
  const [showAppTokenHelp, setShowAppTokenHelp] = useState(false)
  const [cooldown, setCooldown] = useState(0)
  const [sending, setSending] = useState(false)
  const [loggingIn, setLoggingIn] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    setMethod(defaultMethod || methodFromAccount({ lastLoginMethod: account?.lastLoginMethod, hasCmccNativeAppCookie: account?.hasCmccNativeAppCookie }))
    setPhone(account?.phone || '')
    setLabel(account?.label || '')
    setCode('')
    setCookie('')
    setAppCookie('')
    setAppToken('')
    setAppTokenSid('')
    setAppTokenActivityUrl('')
    setAppTokenJson('')
    setShowAppTokenHelp(false)
    setCooldown(0)
    setMessage(null)
    setError(null)
  }, [open, account?.id, account?.phone, account?.label, account?.lastLoginMethod, defaultMethod])

  useEffect(() => {
    if (!open || cooldown <= 0) return undefined
    const timer = window.setInterval(() => {
      setCooldown((v) => Math.max(0, v - 1))
    }, 1000)
    return () => window.clearInterval(timer)
  }, [open, cooldown])

  const normalizedPhone = useMemo(() => onlyDigits(phone), [phone])
  const normalizedCode = useMemo(() => onlyDigits(code).slice(0, 6), [code])
  const phoneValid = /^1\d{10}$/.test(normalizedPhone)
  const { flow: qrFlow, busy: qrBusy, saving: qrSaving, start: startQrLogin, save: saveQrLogin, poll: pollQrLogin } = useQrLogin<{
    account: LoginAccountSummary & { id: string }; cookie: string
  }>({
    active: open && method === 'cmcc_qr',
    contextKey: `${account?.id || ''}:${publicLinkId || ''}`,
    phone: normalizedPhone,
    label: label.trim() || undefined,
    publicLinkId,
    apiFetch,
    onError: setError,
    onSaved: async (data) => {
      await onSuccess({ accountId: data.account.id, account: data.account, cookie: data.cookie, method: 'cmcc_qr' })
      onClose()
    },
  })
  const codeNeeded = method === 'cmcc_sms' || method === 'yunpan'
  const canSend = phoneValid && codeNeeded && cooldown === 0 && !sending && !loggingIn
  const canLogin = phoneValid && normalizedCode.length === 6 && !loggingIn && codeNeeded
  const canStartQr = method === 'cmcc_qr' && !qrBusy && !qrSaving
  const canSaveQr = phoneValid && method === 'cmcc_qr' && qrFlow?.status === 'success' && !qrSaving
  const canImportCookie =
    method === 'manual_cookie' &&
    Boolean(account?.id || phoneValid) &&
    Boolean(cookie.trim()) &&
    !loggingIn

  const canImportAppCookie =
    method === 'cmcc_app_cookie' &&
    Boolean(account?.id || phoneValid) &&
    Boolean(appCookie.trim()) &&
    !loggingIn

  const canAppTokenLogin = method === 'app_token' && Boolean((appToken.trim() || appTokenJson.trim()) && (account?.id || phoneValid)) && !loggingIn

  async function postJson<T>(url: string, body: unknown): Promise<ApiResp<T>> {
    const res = await apiFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    return readJsonResponse<T>(res, 'account-login-api')
  }

  async function ensureAccountId(): Promise<string> {
    if (account?.id) return account.id
    const r = await postJson<{ account: { id: string } }>('/api/accounts', {
      phone: normalizedPhone,
      label: label.trim() || undefined,
      publicLinkId: publicLinkId || undefined,
    })
    if (!r.ok) throw new Error(r.message || '创建账号失败')
    return r.data.account.id
  }

  async function sendSms(proof?: string): Promise<boolean> {
    setError(null)
    setMessage(null)
    setSending(true)
    try {
      const r = await postJson<{ cooldownSeconds: number }>(
        method === 'yunpan' ? '/api/accounts/yunpan/sms/send' : `/api/accounts/${await ensureAccountId()}/sms/send`,
        {
          phone: normalizedPhone,
          ...(method === 'yunpan' ? { puzzleVerifyCode: proof } : {}),
          publicLinkId: publicLinkId || undefined,
        },
      )
      if (!r.ok) {
        setError(r.message || '发送验证码失败')
        return false
      }
      setMessage('验证码已发送')
      setCooldown(Math.max(1, Math.min(120, r.data.cooldownSeconds || 60)))
      return true
    } catch (e) {
      setError(e instanceof Error ? e.message : '发送验证码失败')
      return false
    } finally {
      setSending(false)
    }
  }

  async function loginByCode() {
    setError(null)
    setMessage(null)
    setLoggingIn(true)
    try {
      const id = method === 'yunpan' ? account?.id : await ensureAccountId()
      const r = await postJson<{ cookie?: string; account?: LoginAccountSummary; warning?: string }>(
        method === 'yunpan' ? '/api/accounts/yunpan/login' : `/api/accounts/${id}/login`, {
        code: normalizedCode,
        phone: normalizedPhone,
        label: label.trim() || undefined,
        publicLinkId: publicLinkId || undefined,
      })
      if (!r.ok) {
        setError(r.message || '登录失败')
        return
      }
      await onSuccess({ accountId: r.data.account?.id || id!, account: r.data.account, cookie: r.data.cookie, method, warning: r.data.warning })
      onClose()
    } catch (e) {
      setError(e instanceof Error ? e.message : '登录失败')
    } finally {
      setLoggingIn(false)
    }
  }

  async function importCookie() {
    setError(null)
    setMessage(null)
    setLoggingIn(true)
    try {
      const id = await ensureAccountId()
      const r = await postJson<{ cookie: string }>(`/api/accounts/${id}/cookie`, {
        cookie: cookie.trim(),
        publicLinkId: publicLinkId || undefined,
      })
      if (!r.ok) {
        setError(r.message || '导入 CK 失败')
        return
      }
      await onSuccess({ accountId: id, cookie: r.data.cookie, method: 'manual_cookie' })
      onClose()
    } catch (e) {
      setError(e instanceof Error ? e.message : '导入 CK 失败')
    } finally {
      setLoggingIn(false)
    }
  }

  async function importAppCookie() {
    setError(null)
    setMessage(null)
    setLoggingIn(true)
    try {
      const id = await ensureAccountId()
      const r = await postJson<{ cookie?: string }>(`/api/accounts/${id}/app-cookie`, {
        cookie: appCookie.trim(),
        publicLinkId: publicLinkId || undefined,
      })
      if (!r.ok) {
        setError(r.message || '导入 App 会话失败')
        return
      }
      await onSuccess({ accountId: id, account: account, method: 'cmcc_app_cookie', warning: '中国移动 App 会话已保存，可用于旧版 App 业务入口' })
      onClose()
    } catch (e) {
      setError(e instanceof Error ? e.message : '导入 App 会话失败')
    } finally {
      setLoggingIn(false)
    }
  }

  function readAppTokenInput(): Record<string, unknown> {
    let parsed: Record<string, unknown> = {}
    if (appTokenJson.trim()) {
      try {
        const value = JSON.parse(appTokenJson) as unknown
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('JSON 必须是对象')
        parsed = value as Record<string, unknown>
      } catch (error) {
        throw new Error(error instanceof Error ? `JSON 格式不正确：${error.message}` : 'JSON 格式不正确')
      }
    }
    return {
      ...parsed,
      appToken: appToken.trim() || parsed.appToken || parsed.token,
      token: appToken.trim() || parsed.token || parsed.appToken,
      sid: appTokenSid.trim() || parsed.sid,
      activityUrl: appTokenActivityUrl.trim() || parsed.activityUrl,
    }
  }

  async function loginByAppToken() {
    setError(null)
    setMessage(null)
    setLoggingIn(true)
    try {
      const id = await ensureAccountId()
      const input = readAppTokenInput()
      const token = String(input.appToken || input.token || '').trim()
      const sid = String(input.sid || '').trim()
      const activityUrl = String(input.activityUrl || '').trim()
      if (!token) throw new Error('请填写 appToken/appCK token')
      if (!sid && !activityUrl && !String(input.loginUrl || '').trim()) throw new Error('请填写活动 sid 或活动 URL')
      const r = await postJson<{ account?: LoginAccountSummary; warning?: string }>(`/api/accounts/${id}/app-token/login`, {
        ...input,
        publicLinkId: publicLinkId || undefined,
      })
      if (!r.ok) {
        setError(r.message || 'appToken 登录失败')
        return
      }
      await onSuccess({ accountId: id, account: r.data.account, method: 'app_token', warning: r.data.warning || 'appToken 登录成功，活动会话已保存' })
      onClose()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'appToken 登录失败')
    } finally {
      setLoggingIn(false)
    }
  }

  async function importAppTokenFile(file?: File) {
    if (!file) return
    try {
      const parsed = JSON.parse(await file.text()) as Record<string, unknown>
      const entries = Array.isArray(parsed.log && typeof parsed.log === 'object' ? (parsed.log as Record<string, unknown>).entries : undefined)
        ? ((parsed.log as Record<string, unknown>).entries as Array<Record<string, unknown>>)
        : []
      const match = entries.find((entry) => String(entry.request && typeof entry.request === 'object' ? (entry.request as Record<string, unknown>).url || '' : '').includes('/qwhdsso/appTokenLogin'))
      const request = match?.request && typeof match.request === 'object' ? match.request as Record<string, unknown> : undefined
      const url = String(request?.url || '').trim()
      const query = url ? new URL(url).searchParams : undefined
      const postData = request?.postData && typeof request.postData === 'object' ? request.postData as Record<string, unknown> : undefined
      const bodyText = String(postData?.text || '').trim()
      const body = bodyText ? JSON.parse(bodyText) as Record<string, unknown> : undefined
      const token = String(body?.token || body?.appToken || '').trim()
      const sid = query?.get('sid') || ''
      if (!token && !body) throw new Error('文件中未找到 appTokenLogin 请求')
      setAppToken(token)
      setAppTokenSid(sid)
      if (url) setAppTokenActivityUrl(url)
      if (body) setAppTokenJson(JSON.stringify(body, null, 2))
      setMessage('已导入 appTokenLogin 参数，请确认后登录')
    } catch (error) {
      setError(error instanceof Error ? error.message : '导入文件失败')
    }
  }

  if (!open) return null

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-2 sm:p-4" onClick={onClose}>
      <div
        className="max-h-[calc(100dvh-1rem)] w-full max-w-xl overflow-y-auto rounded-2xl border border-zinc-200 bg-white p-3 shadow-xl sm:max-h-[calc(100dvh-2rem)] sm:p-4"
        onClick={(e) => e.stopPropagation()}>
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-zinc-900">{title || (method === 'yunpan' ? '云盘登录' : '登录获取 10086 CK')}</h2>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg bg-zinc-100 px-2 py-1 text-xs font-medium text-zinc-600 hover:bg-zinc-200">
            关闭
          </button>
        </div>

        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2 rounded-xl bg-zinc-100 p-1 text-xs font-medium">
            {[
              { key: 'cmcc_sms' as const, label: '验证码登录' },
              { key: 'cmcc_qr' as const, label: 'App扫码登录' },
              { key: 'yunpan' as const, label: '云盘登录' },
              { key: 'manual_cookie' as const, label: '导入 CK' },
              { key: 'cmcc_app_cookie' as const, label: '中国移动 App' },
              { key: 'app_token' as const, label: 'appToken / appCK' },
            ].map((item) => (
              <button
                key={item.key}
                type="button"
                disabled={sending || loggingIn}
                onClick={() => { setMethod(item.key); setCode(''); setError(null); setMessage(null) }}
                className={cn(
                  'flex-1 whitespace-nowrap rounded-md px-2 py-2 transition active:scale-[0.97]',
                  method === item.key ? 'bg-white text-zinc-900 shadow-sm' : 'text-zinc-500',
                )}>
                {item.label}
              </button>
            ))}
          </div>
          <p className="text-xs leading-5 text-zinc-500">同一号码可以同时保存多种登录态，系统会按操作需要优先使用仍有效的凭据。</p>

          <div className="space-y-2">
            <label className="text-xs font-medium text-zinc-700">手机号</label>
            <div className="flex items-center gap-2 rounded-xl border border-zinc-200 bg-white px-3 py-2 focus-within:border-blue-500 focus-within:ring-2 focus-within:ring-blue-200">
              <Phone className="h-4 w-4 text-zinc-500" />
              <PhoneInput
                value={phone}
                disabled={qrSaving || sending || loggingIn}
                onValueChange={setPhone}
                placeholder="请输入 11 位手机号"
                className="w-full bg-transparent text-sm outline-none"
              />
            </div>
            <p className={cn('text-xs', phone.length === 0 || phoneValid ? 'text-zinc-500' : 'text-red-600')}>
              新增账号需填写手机号，成功后会绑定到账号。
            </p>
          </div>

          {!account?.id ? (
            <input
              value={label}
              disabled={qrSaving}
              onChange={(e) => setLabel(e.target.value)}
              placeholder="备注(可选)"
              className="h-10 w-full rounded-xl border border-zinc-200 bg-white px-3 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-200"
            />
          ) : null}

          {method === 'cmcc_app_cookie' ? (
            <div className="space-y-3 rounded-xl border border-amber-100 bg-amber-50/60 p-3">
              <div>
                <div className="text-sm font-semibold text-zinc-900">中国移动 App 会话导入</div>
                <p className="mt-1 text-xs leading-5 text-zinc-600">原生 App 的 x-qen=14 动态加密需要官方 App 运行时生成，当前先保存官方 App 登录后的会话 Cookie。至少包含 JSESSIONID 和 UID，供旧版 App 业务单点登录使用。</p>
              </div>
              <textarea value={appCookie} onChange={(event) => setAppCookie(event.target.value)} rows={5} spellCheck={false} placeholder="粘贴中国移动 App 登录后的完整 Cookie" className="w-full resize-y rounded-lg border border-zinc-200 bg-white px-3 py-2 font-mono text-xs leading-5 outline-none focus:border-amber-500 focus:ring-2 focus:ring-amber-200" />
              <button type="button" onClick={() => void importAppCookie()} disabled={!canImportAppCookie} className={cn('inline-flex h-11 w-full items-center justify-center gap-2 rounded-lg px-4 text-sm font-medium transition', canImportAppCookie ? 'bg-amber-600 text-white hover:bg-amber-700' : 'cursor-not-allowed bg-zinc-100 text-zinc-400')}>{loggingIn ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}保存 App 登录态</button>
            </div>
          ) : method === 'app_token' ? (
            <div className="space-y-3 rounded-xl border border-blue-100 bg-blue-50/60 p-3">
              <div className="flex items-center justify-between gap-2">
                <div className="text-sm font-semibold text-zinc-900">appToken / appCK 登录</div>
                <button type="button" aria-label="查看 appToken 使用说明" onClick={() => setShowAppTokenHelp((value) => !value)} className="grid h-7 w-7 place-items-center rounded-full text-blue-700 hover:bg-blue-100"><Info className="h-4 w-4" /></button>
              </div>
              {showAppTokenHelp ? <div className="rounded-lg border border-blue-100 bg-white p-3 text-xs leading-5 text-zinc-600"><div className="font-medium text-zinc-900">如何获取和使用</div><ol className="mt-1 list-decimal space-y-1 pl-4"><li>在中国移动 App 或活动页完成登录，抓取 `qwhdsso/appTokenLogin` 请求。</li><li>复制请求体中的 token，或直接导入完整 JSON；同时填写请求 URL 中的 sid，或粘贴活动 URL。</li><li>点击登录后，系统只保存活动会话，不会在界面或响应中回显 token。</li></ol></div> : null}
              <label className="block space-y-1"><span className="text-xs font-medium text-zinc-700">appToken / appCK token</span><input value={appToken} onChange={(event) => setAppToken(event.target.value)} type="password" autoComplete="off" spellCheck={false} placeholder="粘贴 token" className="h-10 w-full rounded-lg border border-zinc-200 bg-white px-3 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-200" /></label>
              <div className="grid gap-2 sm:grid-cols-2"><label className="block space-y-1"><span className="text-xs font-medium text-zinc-700">活动 sid（可选）</span><input value={appTokenSid} onChange={(event) => setAppTokenSid(event.target.value)} spellCheck={false} placeholder="从请求 URL 复制" className="h-10 w-full rounded-lg border border-zinc-200 bg-white px-3 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-200" /></label><label className="block space-y-1"><span className="text-xs font-medium text-zinc-700">活动 URL（可选）</span><input value={appTokenActivityUrl} onChange={(event) => setAppTokenActivityUrl(event.target.value)} spellCheck={false} placeholder="带 sid/token 的活动地址" className="h-10 w-full rounded-lg border border-zinc-200 bg-white px-3 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-200" /></label></div>
              <label className="block space-y-1"><span className="text-xs font-medium text-zinc-700">完整 appTokenLogin JSON（可选）</span><textarea value={appTokenJson} onChange={(event) => setAppTokenJson(event.target.value)} rows={5} spellCheck={false} placeholder='粘贴完整请求体 JSON，例如 {"token":"...","userCheckId":"..."}' className="w-full resize-y rounded-lg border border-zinc-200 bg-white px-3 py-2 font-mono text-xs leading-5 outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-200" /></label>
              <label className="inline-flex h-9 cursor-pointer items-center justify-center gap-2 rounded-lg border border-blue-200 bg-white px-3 text-xs font-medium text-blue-700 hover:bg-blue-50"><FileUp className="h-3.5 w-3.5" />导入 HAR / JSON<input type="file" accept=".har,.json,application/json" className="sr-only" onChange={(event) => { void importAppTokenFile(event.target.files?.[0]); event.currentTarget.value = '' }} /></label>
              <button type="button" onClick={() => void loginByAppToken()} disabled={!canAppTokenLogin} className={cn('inline-flex h-11 w-full items-center justify-center gap-2 rounded-lg px-4 text-sm font-medium transition', canAppTokenLogin ? 'bg-blue-600 text-white hover:bg-blue-700' : 'cursor-not-allowed bg-zinc-100 text-zinc-400')}>{loggingIn ? <Loader2 className="h-4 w-4 animate-spin" /> : <KeyRound className="h-4 w-4" />}登录并保存活动会话</button>
            </div>
          ) : method === 'cmcc_qr' ? (
            <div className="space-y-3 rounded-xl border border-zinc-200 bg-zinc-50 p-3">
              <div className="flex items-center justify-between gap-2">
                <div className="text-sm font-semibold text-zinc-900">中国移动 App 扫码登录</div>
                <button
                  type="button"
                  onClick={startQrLogin}
                  disabled={!canStartQr}
                  className={cn(
                    'inline-flex h-9 items-center justify-center gap-2 rounded-lg px-3 text-xs font-medium transition',
                    canStartQr ? 'bg-blue-600 text-white hover:bg-blue-700' : 'cursor-not-allowed bg-zinc-100 text-zinc-400',
                  )}>
                  {qrBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCcw className="h-3.5 w-3.5" />}
                  {qrBusy ? '正在生成' : '刷新二维码'}
                </button>
              </div>
              <div className="grid gap-3 sm:grid-cols-[176px_1fr]">
                <div className="flex aspect-square h-44 w-44 items-center justify-center rounded-xl border border-zinc-200 bg-white p-2">
                  {qrFlow?.qrImage ? (
                    <img src={qrFlow.qrImage} alt="中国移动 App 扫码登录二维码" className="h-full w-full object-contain" />
                  ) : (
                    <QrCode className="h-16 w-16 text-zinc-300" />
                  )}
                </div>
                <div className="space-y-2 text-xs text-zinc-600">
                  <div className="rounded-lg bg-white p-3">
                    <div role="status" className="font-medium text-zinc-900">{qrSaving ? '正在完成登录' : qrFlow?.status === 'success' && !phoneValid ? '扫码成功，请填写手机号' : qrFlow?.message || '正在生成二维码'}</div>
                    {qrFlow?.expiresInSeconds !== undefined ? <div className="mt-1">剩余约 {qrFlow.expiresInSeconds}s</div> : null}
                    {qrFlow?.cookieLength ? <div className="mt-1">Cookie 长度 {qrFlow.cookieLength}</div> : null}
                  </div>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={pollQrLogin}
                      disabled={qrFlow?.status !== 'pending' || qrBusy || qrSaving}
                      className="inline-flex h-10 flex-1 items-center justify-center gap-2 rounded-lg bg-white px-3 text-xs font-medium text-zinc-700 hover:bg-zinc-100">
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      检查状态
                    </button>
                    <button
                      type="button"
                      onClick={saveQrLogin}
                      disabled={!canSaveQr}
                      className={cn(
                        'inline-flex h-10 flex-1 items-center justify-center gap-2 rounded-lg px-3 text-xs font-medium transition',
                        canSaveQr ? 'bg-emerald-600 text-white hover:bg-emerald-700' : 'cursor-not-allowed bg-zinc-100 text-zinc-400',
                      )}>
                      {qrSaving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
                      保存 CK
                    </button>
                  </div>
                </div>
              </div>
            </div>
          ) : method === 'manual_cookie' ? (
            <div className="space-y-3">
              <div className="space-y-2">
                <label className="text-xs font-medium text-zinc-700">Cookie / CK</label>
                <textarea
                  value={cookie}
                  onChange={(event) => setCookie(event.target.value)}
                  rows={5}
                  spellCheck={false}
                  placeholder="粘贴完整 CK"
                  className="w-full resize-y rounded-lg border border-zinc-200 bg-white px-3 py-2 font-mono text-xs leading-5 outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-200"
                />
              </div>
              <button
                type="button"
                onClick={importCookie}
                disabled={!canImportCookie}
                className={cn(
                  'inline-flex h-11 w-full items-center justify-center gap-2 rounded-lg px-4 text-sm font-medium transition active:scale-[0.97]',
                  canImportCookie
                    ? 'bg-zinc-900 text-white hover:bg-zinc-800'
                    : 'cursor-not-allowed bg-zinc-100 text-zinc-400',
                )}>
                {loggingIn ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
                导入并保存 CK
              </button>
            </div>
          ) : (
            <>
              <div className="space-y-2">
                <label className="text-xs font-medium text-zinc-700">
                  {method === 'yunpan' ? '移动云盘短信验证码' : '中国移动短信验证码'}
                </label>
                <div className="flex items-center gap-2">
                  <div className="flex flex-1 items-center gap-2 rounded-xl border border-zinc-200 bg-white px-3 py-2 focus-within:border-blue-500 focus-within:ring-2 focus-within:ring-blue-200">
                    <KeyRound className="h-4 w-4 text-zinc-500" />
                    <input
                      value={code}
                      onChange={(e) => setCode(onlyDigits(e.target.value).slice(0, 6))}
                      type="text"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      maxLength={6}
                      placeholder="请输入 6 位验证码"
                      className="w-full bg-transparent text-sm outline-none"
                    />
                  </div>
                  {method !== 'yunpan' ? (
                  <button
                    type="button"
                    onClick={() => void sendSms()}
                    disabled={!canSend}
                    className={cn(
                      'inline-flex h-10 items-center justify-center gap-2 rounded-xl px-3 text-sm font-medium transition',
                      canSend ? 'bg-blue-600 text-white hover:bg-blue-700' : 'cursor-not-allowed bg-zinc-100 text-zinc-400',
                    )}>
                    {sending ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                    {cooldown > 0 ? `重新获取(${cooldown}s)` : '获取验证码'}
                  </button>
                  ) : null}
                </div>
              </div>

              {method === 'yunpan' ? <YunpanSmsVerification phone={normalizedPhone} disabled={!canSend}
                cooldown={cooldown} onVerified={(proof) => sendSms(proof)} /> : null}
              <button
                type="button"
                onClick={loginByCode}
                disabled={!canLogin}
                className={cn(
                  'inline-flex h-11 w-full items-center justify-center gap-2 rounded-xl px-4 text-sm font-medium transition',
                  canLogin ? 'bg-zinc-900 text-white hover:bg-zinc-800' : 'cursor-not-allowed bg-zinc-100 text-zinc-400',
                )}>
                {loggingIn ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                {method === 'yunpan' ? '登录云盘并置换全球通 Token' : '确认登录 / 获取 CK'}
              </button>
            </>
          )}

          {message ? <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-2 text-xs text-emerald-700">{message}</div> : null}
          {error ? <div className="rounded-xl border border-red-200 bg-red-50 p-2 text-xs text-red-700">{error}</div> : null}
        </div>
      </div>
    </div>
  )
}
