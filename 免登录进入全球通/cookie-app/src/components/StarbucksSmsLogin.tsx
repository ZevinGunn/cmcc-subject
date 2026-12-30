import { useEffect, useRef, useState } from 'react'
import { ApiClientError, requestApiData } from '@/v2/lib/api'
import { isStarbucksSmsCode, type StarbucksState } from '../../shared/starbucks'

export default function StarbucksSmsLogin({ onLogin, onSiteLoginRequired }: {
  onLogin: (next: StarbucksState & { accountId: string; warning?: string }) => void
  onSiteLoginRequired: () => void
}) {
  const [phone, setPhone] = useState('')
  const [pin, setPin] = useState('')
  const [sentPhone, setSentPhone] = useState('')
  const [cooldowns, setCooldowns] = useState<Record<string, number>>({})
  const [now, setNow] = useState(Date.now())
  const [busy, setBusy] = useState(false)
  const submitting = useRef(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer) }, [])
  const remaining = Math.max(0, Math.ceil(((cooldowns[phone] || 0) - now) / 1000))
  const phoneValid = /^1\d{10}$/.test(phone)
  const smsConfirmed = phoneValid && sentPhone === phone
  const canLogin = smsConfirmed && isStarbucksSmsCode(pin)
  const call = async (action: 'sms' | 'login') => {
    if (submitting.current) return
    if (!phoneValid || (action === 'login' && !canLogin)) {
      setError(!phoneValid ? '请输入有效手机号' : !smsConfirmed ? '请先为当前手机号获取验证码' : '请输入短信中的 4–8 位数字验证码')
      return
    }
    submitting.current = true
    setBusy(true); setError(''); setNotice('')
    if (action === 'sms') {
      setSentPhone(''); setPin('')
      setCooldowns(current => ({ ...current, [phone]: Date.now() + 60000 }))
    }
    try {
      const reply = await requestApiData<StarbucksState & { accountId: string; warning?: string }>(`/api/starbucks/${action === 'sms' ? 'send' : 'login'}`, {
        method: 'POST', headers: { 'x-starbucks-client': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone, ...(action === 'login' ? { code: pin } : {}) }), signal: AbortSignal.timeout(90000),
      })
      if (action === 'sms') { setSentPhone(phone); setNotice('验证码已发送，请输入短信中的验证码') }
      else onLogin(reply)
    } catch (failure) {
      if (failure instanceof ApiClientError && failure.status === 401) { onSiteLoginRequired(); return }
      setError(failure instanceof Error ? failure.message : '请求未完成，请稍后重试')
    } finally { submitting.current = false; setBusy(false) }
  }
  const input = 'w-full min-w-0 rounded-lg border border-zinc-300 bg-white px-3 py-2.5 text-sm outline-none focus:border-emerald-600 focus:ring-2 focus:ring-emerald-100 disabled:opacity-60'
  return <form className="space-y-4" onSubmit={event => { event.preventDefault(); void call('login') }}>
    <label className="block text-sm text-zinc-700">手机号
      <input className={input + ' mt-1'} type="tel" inputMode="tel" autoComplete="tel" maxLength={11} value={phone} disabled={busy}
        onChange={event => {
          const next = event.target.value.replace(/\D/g, '')
          if (next === phone) return
          setPhone(next); setPin(''); setNotice(''); setError('')
        }} />
    </label>
    <div className="flex items-end gap-2">
      <label className="min-w-0 flex-1 text-sm text-zinc-700">短信验证码
        <input className={input + ' mt-1'} inputMode="numeric" autoComplete="one-time-code" maxLength={8} value={pin} disabled={busy || !smsConfirmed}
          onChange={event => setPin(event.target.value.replace(/\D/g, ''))} />
      </label>
      <button type="button" className="shrink-0 rounded-lg border border-zinc-300 px-3 py-2.5 text-sm disabled:opacity-50"
        disabled={busy || remaining > 0 || !phoneValid} onClick={() => void call('sms')}>
        {remaining ? `${remaining} 秒后重发` : '获取验证码'}
      </button>
    </div>
    {smsConfirmed && pin && !isStarbucksSmsCode(pin) ? <p className="text-xs text-zinc-500">请输入短信中的 4–8 位数字验证码</p> : null}
    {notice ? <p role="status" className="text-sm text-emerald-700">{notice}</p> : null}
    {error ? <p role="alert" className="break-words text-sm text-red-700">{error}</p> : null}
    <button type="submit" className="w-full rounded-lg bg-emerald-700 px-4 py-2.5 text-sm font-medium text-white disabled:opacity-50"
      disabled={busy || !canLogin}>{busy ? '正在处理…' : '登录并查询卡券'}</button>
    <p className="text-xs leading-5 text-zinc-500">每次发码后请在当前页面完成登录。若提示安全验证，请按提示在星巴克 App 中完成验证。</p>
  </form>
}
