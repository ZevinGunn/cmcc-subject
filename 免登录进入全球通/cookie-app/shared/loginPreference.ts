type LoginSource = { lastLoginMethod?: string; cookieSource?: string }

export function prefers10086(account?: LoginSource) {
  if (account?.lastLoginMethod) return ['cmcc_sms', 'cmcc_qr', 'manual_cookie'].includes(account.lastLoginMethod)
  return ['sms', 'qr', 'manual'].includes(account?.cookieSource ?? '')
}

export function usesCloudLogin(account?: LoginSource & { yunpanSession?: unknown } | null) {
  return Boolean(account?.yunpanSession && !prefers10086(account))
}
