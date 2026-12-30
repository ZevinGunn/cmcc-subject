import { useId, useState } from 'react'
import { Button, DatePicker, InputNumber, Modal, Select } from 'antd'
import dayjs from 'dayjs'
import { CalendarClock, Clock } from 'lucide-react'

const parts = [{ label: '小时', size: 24 }, { label: '分钟', size: 60 }, { label: '秒', size: 60 }]
const pad = (value: number) => String(value).padStart(2, '0')
export function WorkspaceTimePicker({ label, name = label, value, onChange, withDate = false, disabled = false }: {
  label: string; name?: string; value: string; onChange: (value: string) => void; withDate?: boolean; disabled?: boolean
}) {
  const id = useId()
  const [isOpen, setIsOpen] = useState(false)
  const [date, setDate] = useState('')
  const [time, setTime] = useState(['00', '00', '00'])
  const [milliseconds, setMilliseconds] = useState<number | null>(0)
  function open() {
    const match = (withDate ? /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?/ : /^(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?/).exec(value)
    const offset = withDate ? 2 : 1
    setDate(withDate && match?.[1] || new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()))
    setTime([match?.[offset] || '00', match?.[offset + 1] || '00', match?.[offset + 2] || '00'])
    setMilliseconds(Number((match?.[offset + 3] || '000').padEnd(3, '0')))
    setIsOpen(true)
  }
  function confirm() {
    if (milliseconds === null || !Number.isInteger(milliseconds)) return
    const clock = `${time.join(':')}.${String(milliseconds).padStart(3, '0')}`
    onChange(withDate ? `${date}T${clock}` : clock)
    setIsOpen(false)
  }
  return <div className="panel-time-control">
    <span id={`${id}-label`} className="panel-time-control-label">{label}</span>
    <Button block aria-label={name} aria-haspopup="dialog" disabled={disabled} onClick={open} className="panel-time-trigger" icon={withDate ? <CalendarClock size={16} /> : <Clock size={16} />}>
      {value ? value.replace('T', ' ') : withDate ? '选择日期和时间' : '选择时间'}
    </Button>
    <Modal open={isOpen} title={name} centered width={380} okText="确定" cancelText="取消" onCancel={() => setIsOpen(false)} onOk={confirm}
      okButtonProps={{ disabled: !date || milliseconds === null || milliseconds < 0 || milliseconds > 999 || !Number.isInteger(milliseconds) }}>
      <p className="mb-4 text-xs text-zinc-500">北京时间</p>
      {withDate && <div className="mb-4"><label htmlFor={`${id}-date`} className="mb-1 block text-xs text-zinc-600">日期</label><DatePicker id={`${id}-date`} aria-label="日期" style={{ width: '100%' }} value={date ? dayjs(date) : null} onChange={next => setDate(next?.format('YYYY-MM-DD') || '')} allowClear={false} inputReadOnly /></div>}
      <div className="panel-time-parts">{parts.map(({ label: part, size }, index) => <div key={part}><label htmlFor={`${id}-${index}`}>{part}</label><Select id={`${id}-${index}`} aria-label={part} style={{ width: '100%' }} virtual={false} value={time[index]} onChange={next => setTime(current => current.map((item, i) => i === index ? next : item))} options={Array.from({ length: size }, (_, number) => ({ value: pad(number), label: pad(number) }))} /></div>)}
        <div><label htmlFor={`${id}-ms`}>毫秒</label><InputNumber<number> id={`${id}-ms`} aria-label="毫秒" style={{ width: '100%' }} value={milliseconds} onChange={setMilliseconds} min={0} max={999} step={1} precision={0} inputMode="numeric" /></div>
      </div>
    </Modal>
  </div>
}
