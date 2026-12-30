import { useEffect, useState } from 'react'
import { Alert, Button, Form, Input, Modal, Select, TimePicker } from 'antd'
import dayjs from 'dayjs'
import { scheduleNeedsSspid } from '../../../shared/taskSchedule'
import { getTaskTypeLabel } from '../lib/accountHealth'
import type { CreateTaskScheduleInput, V2Schedule, V2TaskType } from '../lib/types'

const ACTIONS: Array<{ value: V2TaskType; label: string }> = [
  { value: 'global_telecom_daily', label: '全球通每日签到+补签+抽奖' },
  { value: 'refresh_and_sign', label: '刷新 + 签到' },
  { value: 'ck_maintenance', label: 'CK 自动维护' },
  { value: 'query_info', label: '同步账号资料' },
  { value: 'cmcc_auto_checkin', label: '移动活动自动化（默认 dry-run）' },
]

type Props = {
  open: boolean
  editing?: V2Schedule
  loading?: boolean
  error?: string
  onClose: () => void
  onSubmit: (input: CreateTaskScheduleInput) => void
}

export default function V2ScheduleDialog({ open, editing, loading, error, onClose, onSubmit }: Props) {
  const [name, setName] = useState('')
  const [action, setAction] = useState<V2TaskType>('refresh_and_sign')
  const [times, setTimes] = useState(['09:00'])
  const [sspid, setSspid] = useState('')
  useEffect(() => {
    if (open) {
      setName(editing?.name ?? '每日刷新签到')
      setAction(editing?.action ?? 'refresh_and_sign')
      setTimes(editing?.times.length ? editing.times : ['09:00'])
      setSspid(editing?.sspid || '')
    }
  }, [open, editing])

  const repeated = new Set(times).size !== times.length
  const requiresId = scheduleNeedsSspid(action)
  const invalid = !name.trim() || repeated || times.some(t => !t) || (requiresId && !sspid.trim())
  const timezone = editing?.timezone && editing.timezone !== 'Asia/Shanghai' ? editing.timezone : '北京时间'
  function submit() {
    if (loading || invalid) return
    const common = { name: name.trim(), times: times.slice().sort() }
    if (editing) {
      // 编辑只更新可见字段，保留任务类型、原时区、启停和参与范围。
      const changed = sspid.trim() !== (editing.sspid || '').trim()
      onSubmit({ ...common, ...(changed ? { sspid: sspid.trim() } : {}) })
    } else {
      onSubmit({ ...common, action, sspid: sspid.trim() || undefined, enabled: true, timezone: 'Asia/Shanghai' })
    }
  }

  return <Modal open={open} title={editing ? '编辑自动化计划' : '新建自动化计划'} centered width={480}
    styles={{ body: { maxHeight: '65dvh', overflowY: 'auto', paddingInline: 3 } }}
    confirmLoading={loading} okText={editing ? '保存修改' : '创建计划'} cancelText="取消"
    closable={!loading} keyboard={!loading} mask={{ closable: !loading }} cancelButtonProps={{ disabled: loading }}
    okButtonProps={{ disabled: invalid }} onCancel={onClose} onOk={submit}>
    <Form layout="vertical" className="pt-4">
      <Form.Item label="计划名称">
        <Input aria-label="计划名称" value={name} onChange={event => setName(event.target.value)} disabled={loading} />
      </Form.Item>
      <Form.Item label="任务">
        {editing ? <span>{getTaskTypeLabel(editing.action) || editing.action}</span> :
          <Select aria-label="计划任务" value={action} options={ACTIONS}
            onChange={value => { setAction(value); setSspid('') }} disabled={loading} />}
      </Form.Item>
      <Form.Item label={`每天执行时间（${timezone}，按分钟）`} validateStatus={repeated ? 'error' : undefined}
        help={repeated ? '请删除或调整重复的时间' : undefined}>
        {times.map((time, i) => <div key={i} className="mb-2 flex items-center gap-2">
          <TimePicker aria-label={i === 0 ? '每天执行时间' : '每天执行时间 ' + (i + 1)} format="HH:mm"
            value={time ? dayjs('2000-01-01T' + time) : null} placeholder="选择时间"
            onChange={next => setTimes(prev => prev.map((t, j) => i === j ? next?.format('HH:mm') || '' : t))}
            allowClear={false} inputReadOnly disabled={loading} style={{ width: '100%', minWidth: 0 }} />
          {times.length > 1 && <Button type="text" disabled={loading} aria-label={'移除时间 ' + (i + 1)}
            onClick={() => setTimes(prev => prev.filter((_, j) => j !== i))}>移除</Button>}
        </div>)}
        <Button type="link" style={{ paddingInline: 0 }} disabled={loading || times.includes('')}
          onClick={() => setTimes(prev => [...prev, ''])}>添加时间</Button>
      </Form.Item>
      {(requiresId || action === 'cmcc_auto_checkin') && <Form.Item label="SSPID" required={requiresId}>
        <Input aria-label="SSPID" value={sspid} onChange={event => setSspid(event.target.value)}
          placeholder={requiresId ? '该计划需要填写 SSPID' : '可留空，或填写 JSON 活动配置'} disabled={loading} />
      </Form.Item>}
      {error && <Alert type="error" showIcon title={error} />}
    </Form>
  </Modal>
}
