import { App } from 'antd'
import { useEffect, useId } from 'react'

type Level = 'info' | 'success' | 'warning' | 'error'
const levels: Level[] = ['info', 'success', 'warning', 'error']

function content(text: string) {
  if (/<!doctype|<html|unexpected token|is not valid json|unexpected end of json/i.test(text)) {
    return '接口返回异常，请先核对执行记录。'
  }
  const masked = text.replace(/\b(1\d{2})\d{4}(\d{4})\b/g, '$1****$2')
  return masked.length > 160 ? masked.slice(0, 159) + '…' : masked
}

export default function PanelMessage({ text, type = 'info' }: { text?: string; type?: Level }) {
  const { message } = App.useApp()
  const key = useId()
  useEffect(() => {
    if (!text) return
    void message.open({ key, type, content: content(text), duration: type === 'error' ? 6 : 3.5 })
  }, [key, message, text, type])
  return null
}

// 只接受本页已挂载的活动框架，不信任其他同源窗口或已切走的页面。
export function ActivityMessages() {
  const { message } = App.useApp()
  useEffect(() => {
    function receive(event: MessageEvent) {
      if (event.origin !== location.origin || event.data?.type !== 'cmcc-panel-message') return
      const { level, text } = event.data
      if (typeof text !== 'string' || !text.trim() || !levels.includes(level)) return
      const frames = document.querySelectorAll<HTMLIFrameElement>('iframe[data-panel-messages="true"]')
      if (!Array.from(frames).some(frame => frame.contentWindow === event.source)) return
      const value = content(text)
      void message.open({ key: 'activity-' + level + value, type: level, content: value, duration: level === 'error' ? 6 : 3.5 })
    }
    window.addEventListener('message', receive)
    return () => window.removeEventListener('message', receive)
  }, [message])
  return null
}
