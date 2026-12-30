type Counts = { total: number; available: number }

export async function readCounts(signal: AbortSignal): Promise<Counts> {
  const response = await fetch('/api/modules/cmcc-1/api/activity-account-counts', { cache: 'no-store', signal })
  if (!response.ok) throw response
  const { available, total } = await response.json()
  if (!Number.isInteger(available) || !Number.isInteger(total)) throw new Error('工作台授权数量格式错误')
  return { available, total }
}
