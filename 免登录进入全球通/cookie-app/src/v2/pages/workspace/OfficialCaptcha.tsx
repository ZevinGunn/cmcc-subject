import { useEffect, useRef, useState } from 'react'

export default function OfficialCaptcha({ resourceRoot, onSuccess }: { resourceRoot: string; onSuccess: (token: string) => void }) {
  const frame = useRef<HTMLIFrameElement>(null), callback = useRef(onSuccess)
  const [source, setSource] = useState(''), [height, setHeight] = useState(330)
  callback.current = onSuccess
  useEffect(() => {
    if (!/^\/api\/workspace-captcha\/[a-f0-9]{64}\/$/.test(resourceRoot)) return
    const nonce = crypto.randomUUID(), origin = window.location.origin
    const listener = (event: MessageEvent) => {
      if (event.source !== frame.current?.contentWindow || event.origin !== 'null' || event.data?.nonce !== nonce) return
      if (event.data.type === 'size' && Number.isFinite(event.data.height)) setHeight(Math.max(100, Math.min(500, event.data.height)))
      if (event.data.type === 'verified' && typeof event.data.token === 'string' && event.data.token.length <= 4096) callback.current(event.data.token)
    }
    window.addEventListener('message', listener)
    setHeight(330)
    // 固定文档地址使验证框独立于表单和倒计时更新。
    setSource(`${resourceRoot}frame?${new URLSearchParams({ nonce, origin })}`)
    return () => window.removeEventListener('message', listener)
  }, [resourceRoot])
  return <iframe ref={frame} title="中国移动官方滑块验证" sandbox="allow-scripts" referrerPolicy="no-referrer" src={source || undefined} className="w-full border-0" style={{ height }} />
}
