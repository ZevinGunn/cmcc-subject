import { Tag } from 'antd'
import type { V2StatusTone } from '../lib/types'
const colors: Record<V2StatusTone, string> = { neutral: 'default', info: 'processing', success: 'success', warning: 'warning', danger: 'error' }
export default function V2StatusBadge({ label, tone = 'neutral', className }: { label: string; tone?: V2StatusTone; className?: string }) {
  return <Tag color={colors[tone]} className={className} style={{ marginInlineEnd: 0 }}>{label}</Tag>
}
