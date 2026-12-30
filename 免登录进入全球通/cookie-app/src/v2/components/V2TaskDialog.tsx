import { useEffect, useState } from 'react'
import { Alert, Checkbox, Form, Input, Modal, Radio, Select } from 'antd'
import type { V2TaskType } from '../lib/types'
const TASK_OPTIONS: Array<{ value: V2TaskType; label: string }> = [
  { value: 'ck_maintenance', label: 'CK 自动维护' },
  { value: 'global_telecom_daily', label: '全球通每日签到+补签+抽奖' },
  { value: 'global_telecom_resign', label: '一键补签+一键盲盒' },
  { value: 'refresh_and_sign', label: '刷新 + 签到' },
  { value: 'query_info', label: '同步账号资料' },
  { value: 'cmcc_auto_checkin', label: '移动活动自动化' },
]
const operations = [
  { value: 'sign', label: '主签到与签到页扩展任务' }, { value: 'seed', label: 'AI 豆苗养成记' },
  { value: 'gold', label: 'AI 豆兑换话费券' }, { value: 'rate', label: '评价有礼' },
  { value: 'fee', label: '话费余额查询' }, { value: 'seckill', label: '限时秒杀' }, { value: 'liaoning', label: '辽宁充值领券' },
]
type Props = { open: boolean; initialType?: V2TaskType; accountIds: string[]; totalAccountCount: number; loading?: boolean; error?: string; onClose: () => void; onSubmit: (args: { type: V2TaskType; accountIds: string[]; sspid?: string }) => void }
export default function V2TaskDialog({ open, initialType = 'ck_maintenance', accountIds, totalAccountCount, loading, error, onClose, onSubmit }: Props) {
  const [type, setType] = useState(initialType)
  const [scope, setScope] = useState<'selected' | 'all'>(accountIds.length ? 'selected' : 'all')
  const [sspid, setSspid] = useState('')
  const [autoDryRun, setAutoDryRun] = useState(true)
  const [autoOperations, setAutoOperations] = useState<string[]>(['sign'])
  useEffect(() => { if (open) { setType(initialType); setScope(accountIds.length ? 'selected' : 'all'); setSspid(''); setAutoDryRun(true); setAutoOperations(['sign']) } }, [accountIds.length, initialType, open])
  const count = scope === 'selected' ? accountIds.length : totalAccountCount
  const title = TASK_OPTIONS.find(option => option.value === type)?.label || '批量任务'
  function submit() {
    if (loading || !count) return
    onSubmit({ type, accountIds: scope === 'selected' ? accountIds : [], sspid: type === 'cmcc_auto_checkin' ? JSON.stringify({ operations: autoOperations, dryRun: autoDryRun, allowSideEffects: !autoDryRun, includeAllSignTasks: true }) : sspid.trim() || undefined })
  }
  return <Modal open={open} title="新建批量任务" centered width={560} okText={loading ? '创建中' : '创建并开始'} cancelText="取消"
    confirmLoading={loading} okButtonProps={{ disabled: !count }} cancelButtonProps={{ disabled: loading }} closable={!loading} keyboard={!loading} mask={{ closable: !loading }}
    onCancel={onClose} onOk={submit} styles={{ body: { maxHeight: '65dvh', overflowY: 'auto' } }}>
    <p className="mt-2 text-sm text-zinc-500">最终范围 {count} 个账号</p>
    <Form layout="vertical" className="pt-4"><Form.Item label="任务类型"><Select aria-label="任务类型" value={type} options={TASK_OPTIONS} onChange={setType} disabled={loading} /></Form.Item>
      <Form.Item label="执行范围"><Radio.Group value={scope} onChange={event => setScope(event.target.value)} disabled={loading} className="flex flex-wrap gap-3">
        {accountIds.length > 0 && <Radio value="selected">已选账号 ({accountIds.length})</Radio>}<Radio value="all">全部可用账号 ({totalAccountCount})</Radio>
      </Radio.Group></Form.Item>
      {type === 'cmcc_auto_checkin' ? <><Form.Item label="活动模块"><Checkbox.Group options={operations} value={autoOperations} onChange={values => setAutoOperations(values.map(String))} disabled={loading} className="grid gap-2 sm:grid-cols-2" /></Form.Item>
        <Form.Item><Checkbox checked={!autoDryRun} onChange={event => setAutoDryRun(!event.target.checked)} disabled={loading}>允许真实写操作</Checkbox><p className="mt-1 text-xs text-amber-700">勾选后可能签到、领奖、兑换或参与秒杀。</p></Form.Item></> : ['refresh_and_sign', 'sign', 'global_telecom_resign'].includes(type) && <Form.Item label="SSPID"><Input aria-label="SSPID" value={sspid} onChange={event => setSspid(event.target.value)} placeholder="可留空，使用已有默认配置" disabled={loading} /></Form.Item>}
      <Alert type="info" title={title} description={type === 'cmcc_auto_checkin' ? '默认只查询状态；缺少活动专用凭据的模块会明确跳过。' : '执行结果按账号保存，可在任务中心查看。'} />
      {error && <Alert type="error" showIcon title={error} className="mt-3" />}
    </Form>
  </Modal>
}
