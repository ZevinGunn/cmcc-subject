import type { MessageDialogState } from '@/components/MessageDialog'
import { ApiClientError } from './api'

function failure(error: unknown, fallback: string): MessageDialogState {
  if (error instanceof ApiClientError) {
    return {
      type: 'error',
      title: '操作失败',
      message: error.requestId ? `${error.message}（请求 ${error.requestId}）` : error.message,
      errorCode: error.errorCode,
    }
  }
  return {
    type: 'error',
    title: '操作失败',
    message: error instanceof Error ? error.message : fallback,
  }
}

export const activityErrorDialog = (error: unknown) => failure(error, '请求失败，请稍后重试')
export const broadbandErrorDialog = (error: unknown) => failure(error, '请求失败')
