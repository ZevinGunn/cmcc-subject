import { Button, Empty } from 'antd'
import PanelMessage from '../components/PanelMessage'
import { useState } from 'react'
import { Link } from 'react-router-dom'
import { readNotices, commands, type Notice } from '../lib/panelAgenda'
import { usePanelRead } from '../lib/usePanelRead'
import { formatBeijingDateTime } from '../lib/format'

const stateNames: Record<string, string> = {
  submitted: '平台已受理',
  submitting: '提交中',
  pending: '等待提交',
  failed: '提交失败',
  unknown: '待核对',
  delivered: '已确认送达',
}
export function NoticeItem({ item }: { item: Notice }) {
  return (
    <div className="hub-notice">
      <div>
        <b>{item.title}</b>
        <small>{formatBeijingDateTime(item.updatedAt)}</small>
      </div>
      <div>
        {stateNames[item.state] ?? '待核对'}
        {item.deliveryMessage && (
          <small>{item.deliveryMessage.replace(/1\d{10}/g, (s) => s.slice(0, 3) + '****' + s.slice(-4))}</small>
        )}
      </div>
    </div>
  )
}
export default function NotificationCenter() {
  const { data, failed, retry } = usePanelRead(readNotices)
  const [attention, showAttention] = useState(false)
  const items = (data?.notifications ?? []).filter(
    (item) => !attention || ['unknown', 'failed', 'pending', 'submitting'].includes(item.state),
  )
  return (
    <div className="panel-page-stack" aria-busy={!data && !failed}>
      <section className="hub-box panel-surface">
        <header>
          <h2>通知设置</h2>
          <a href="https://project.1008086.xyz/notifications" target="_blank" rel="noreferrer">
            平台通知配置 ↗
          </a>
        </header>
        <p>
          灵犀口令 · PushPlus {typeof data?.notificationsEnabled === 'boolean' ? (data.notificationsEnabled ? '已启用' : '未启用') : '—'}
          。平台受理后，需有送达回执才能确认收到。其他渠道的配置和记录由运维后台按权限管理。
        </p>
      </section>
      <section className="hub-box panel-surface">
        <header>
          <h2>口令通知 · 最近 10 条</h2>
          <Link to={commands + '?tab=notifications'}>全部推送记录 →</Link>
        </header>
        <PanelMessage type="warning" text={failed ? '推送记录未能刷新' : undefined} />
        <div className="hub-controls">
          <Button type={!attention ? 'primary' : 'default'} onClick={() => showAttention(false)}>
            全部
          </Button>
          <Button type={attention ? 'primary' : 'default'} onClick={() => showAttention(true)}>
            异常与待核对
          </Button>
          {failed && <Button onClick={retry}>重试</Button>}
        </div>
        {items.map((n) => (
          <NoticeItem item={n} key={n.id} />
        ))}
        {data && !failed && !items.length && <Empty description="没有符合条件的记录" />}
      </section>
    </div>
  )
}
