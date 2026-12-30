export type LastLoginMethod = 'cmcc_sms' | 'cmcc_qr' | 'yunpan' | 'manual_cookie' | 'app_token'

export function formatBeijingDateTime(isoText?: string): string {
  if (!isoText) return '—'
  const date = new Date(isoText)
  if (Number.isNaN(date.getTime())) return isoText
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(date)

  const map: Record<string, string> = {}
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value
  }
  if (
    !map.year ||
    !map.month ||
    !map.day ||
    !map.hour ||
    !map.minute ||
    !map.second
  ) {
    return isoText
  }
  return `${map.year}年${map.month}月${map.day}日 ${map.hour}:${map.minute}:${map.second}`
}

export function formatLoginMethod(method?: LastLoginMethod): string {
  if (method === 'cmcc_qr') return 'App扫码'
  if (method === 'yunpan') return '云盘'
  if (method === 'manual_cookie') return '手动CK'
  return '验证码'
}

export function onlyDigits(value: string): string {
  return value.replace(/\D+/g, '')
}
