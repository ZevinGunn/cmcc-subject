import { useEffect, useRef, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { ApiClientError, requestApiData } from '@/v2/lib/api'
import type { StarbucksQrView, StarbucksState } from '../../shared/starbucks'

type LoginResult = StarbucksState & { accountId: string; warning?: string }
const call = <T,>(action: string, id?: string) => requestApiData<T>(`/api/starbucks/auth/qr/${action}`, {
  method: 'POST', headers: { 'x-starbucks-client': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(id ? { id } : {}),
  signal: AbortSignal.timeout(action === 'finish' ? 90000 : 20000),
})
export default function StarbucksQrLogin({ onLogin, onSiteLoginRequired }: {
  onLogin: (next: LoginResult) => void
  onSiteLoginRequired: () => void
}) {
  const [attempt, setAttempt] = useState(0)
  const [qr, setQr] = useState<StarbucksQrView | null>(null)
  const [error, setError] = useState('')
  const [retrying, setRetrying] = useState(false)
  const [canResume, setCanResume] = useState(false)
  const resume = useRef<() => void>(() => {})
  const callbacks = useRef({ onLogin, onSiteLoginRequired })
  callbacks.current = { onLogin, onSiteLoginRequired }
  useEffect(() => {
    let active = true, id: string | undefined, timer: number | undefined, failures = 0, finishing = false
    setQr(null)
    setError('')
    setRetrying(false)
    setCanResume(false)
    const handleFailure = (failure: unknown) => {
      if (!active) return
      if (failure instanceof ApiClientError && failure.errorCode === 'SITE_LOGIN_REQUIRED') {
        callbacks.current.onSiteLoginRequired()
        return
      }
      const transient = failure instanceof ApiClientError && [0, 502, 503, 504, 520, 521, 522, 524, 530].includes(failure.status)
      if (transient && id) {
        if (++failures <= 3) {
          setRetrying(true)
          setError('连接暂时中断，正在继续当前登录…')
          timer = window.setTimeout(poll, failures * 2000)
          return
        }
        setCanResume(true)
      }
      setRetrying(false)
      setError(failure instanceof Error ? failure.message : '扫码登录失败，请重新获取二维码')
    }
    async function poll() {
      try {
        if (!active) return
        setCanResume(false)
        if (!finishing) {
          const next = await call<StarbucksQrView>('status', id)
          if (!active) return
          setQr(next)
          finishing = next.status === 'authorized'
          if (!finishing) {
            failures = 0
            setError('')
            setRetrying(false)
            if (next.status !== 'expired' && next.status !== 'error') timer = window.setTimeout(poll, 3000)
            return
          }
        }
        const account = await call<LoginResult>('finish', id)
        if (active) callbacks.current.onLogin(account)
      } catch (failure) { handleFailure(failure) }
    }
    resume.current = () => { failures = 0; setError(''); setRetrying(false); void poll() }
    void call<StarbucksQrView>('start').then(next => {
      id = next.id
      if (!active) { void call('cancel', id).catch(() => {}); return }
      setQr(next)
      timer = window.setTimeout(poll, 1000)
    }).catch(handleFailure)
    return () => {
      active = false
      window.clearTimeout(timer)
      if (id) void call('cancel', id).catch(() => {})
    }
  }, [attempt])
  const failed = (Boolean(error) && !retrying) || qr?.status === 'expired' || qr?.status === 'error'
  const label = error || qr?.message || (qr?.status === 'expired' ? '二维码已过期' : qr?.status === 'authorized'
    ? '正在保存账号并查询卡券…' : qr?.status === 'verifying' ? 'App 已确认，正在由官网验证账号…'
    : qr?.status === 'scanned' ? '已扫码，请在星巴克 App 中确认登录' : qr?.status === 'waiting' ? '使用星巴克 App 扫码并确认登录' : '正在获取官网登录二维码…')
  return <div className="flex flex-col items-center gap-4">
    <div className="flex aspect-square w-full max-w-[280px] items-center justify-center rounded-md border border-zinc-200 bg-white">
      {qr?.image && !failed && ['waiting', 'scanned'].includes(qr.status) ? <img src={qr.image} alt="星巴克官网登录二维码" className="h-full w-full object-contain" />
        : !failed ? <Loader2 aria-label="正在加载" className="h-6 w-6 animate-spin text-emerald-800 motion-reduce:animate-none" /> : null}
    </div>
    <p role={failed ? 'alert' : 'status'} className={`text-center text-sm leading-6 ${failed ? 'text-red-700' : 'text-zinc-600'}`}>{label}</p>
    {canResume || qr?.status === 'expired' || qr?.status === 'error' || (error && !retrying) ? <button
      className="min-h-10 rounded-md border border-zinc-300 px-4 text-sm hover:bg-zinc-50 focus-visible:ring-2 focus-visible:ring-emerald-700"
      onClick={() => canResume ? resume.current() : setAttempt(current => current + 1)}>{canResume ? '继续当前登录' : '重新获取二维码'}</button> : null}
  </div>
}
