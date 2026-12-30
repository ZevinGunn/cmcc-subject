// 通用计划的创建、编辑与启停使用同一组参数约束。
const optionalSspid = new Set([
  'refresh', 'keepalive', 'ck_maintenance', 'activity_session_refresh',
  'cmcc_session_exchange', 'global_telecom_daily', 'cmcc_auto_checkin',
])

export function scheduleNeedsSspid(action: string) {
  return !optionalSspid.has(action)
}
