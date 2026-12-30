import { Button } from 'antd'
import PanelMessage from './PanelMessage'
import { useEffect, useRef, useState } from 'react'
import { downloadReport, exportFiltered, exportItems } from '../lib/taskReport'
import type { HistoryQuery } from '../lib/taskHistory'
import type { V2BatchTask } from '../lib/types'

type Props = { task: V2BatchTask } | { query: HistoryQuery; count: number; disabled: boolean }

export default function TaskExport(props: Props) {
  const [done, setDone] = useState<number>()
  const [error, setError] = useState('')
  const current = useRef<AbortController>()
  useEffect(() => () => current.current?.abort(), [])
  const items = 'task' in props
  const total = items ? props.task.items.length : props.count
  const disabled = !total || (!items && props.disabled)
  async function start() {
    if (disabled || current.current) return
    const controller = new AbortController()
    current.current = controller
    const options = { signal: controller.signal, progress: setDone }
    setError('')
    setDone(0)
    try {
      const blob = items ? await exportItems(props.task, options) : await exportFiltered(props.query, total, options)
      if (!controller.signal.aborted) downloadReport(blob, items ? '逐号执行明细' : '筛选执行摘要')
    } catch {
      if (!controller.signal.aborted) setError('导出未完成，请刷新后重试')
    } finally {
      if (current.current === controller) {
        current.current = undefined
        setDone(undefined)
      }
    }
  }
  return <div className="flex flex-wrap items-center gap-2">
    {done === undefined
      ? <Button disabled={disabled} size={items ? 'small' : 'middle'} onClick={() => void start()}>
        {items ? '导出逐号明细' : '导出筛选结果'}
      </Button>
      : <><span role="status" className="text-xs">正在导出 {done} / {total}</span>
        <Button onClick={() => current.current?.abort()}>取消导出</Button></>}
    <PanelMessage text={error} type="error" />
  </div>
}
