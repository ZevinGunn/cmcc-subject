import type { TracedApiResponse as ApiResponse } from '../../shared/apiResponse'

export async function requestAnnouncement<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    credentials: 'same-origin',
    ...init,
    headers: init?.body ? { 'Content-Type': 'application/json', ...init.headers } : init?.headers,
  })
  const payload = await response.json() as ApiResponse<T>
  if (!payload.ok) {
    const failure = payload as Extract<ApiResponse<T>, { ok: false }>
    throw new Error(failure.message || '请求失败')
  }
  return payload.data
}
