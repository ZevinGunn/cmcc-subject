import { Button } from 'antd'
import { usePanelControls } from '../components/PanelProvider'
import { Link } from 'react-router-dom'
import { useCallback, useEffect, useState } from 'react'
import { DatabaseBackup, Eraser, ChevronRight } from 'lucide-react'

type MaintenanceStatus = {
  enabled: boolean
  backupEnabled: boolean
  cleanupEnabled: boolean
  backupIntervalHours: number
  cleanupIntervalHours: number
  retentionDays: Record<string, number>
  backup: { running: boolean; lastSuccessAt?: string; lastError?: string }
  cleanup: { running: boolean; lastSuccessAt?: string; lastError?: string; lastResult?: Record<string, number> }
}

function formatTime(value?: string) {
  return value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '尚未运行'
}

export default function V2SettingsPage() {
  const { refreshVersion } = usePanelControls()
  const [maintenance, setMaintenance] = useState<MaintenanceStatus>()
  const [maintenanceError, setMaintenanceError] = useState('')
  const [runningAction, setRunningAction] = useState<'backup' | 'cleanup'>()

  const loadMaintenance = useCallback(async () => {
    try {
      const response = await fetch('/api/admin/database-maintenance', { credentials: 'same-origin' })
      const body = await response.json() as { ok: boolean; data?: MaintenanceStatus; message?: string }
      if (!response.ok || !body.ok || !body.data) throw new Error(body.message || '加载数据库维护状态失败')
      setMaintenance(body.data)
      setMaintenanceError('')
    } catch (error) {
      setMaintenanceError(error instanceof Error ? error.message : '加载数据库维护状态失败')
    }
  }, [])

  useEffect(() => { void loadMaintenance() }, [loadMaintenance, refreshVersion])

  async function runMaintenance(action: 'backup' | 'cleanup') {
    setRunningAction(action)
    setMaintenanceError('')
    try {
      const response = await fetch(`/api/admin/database-maintenance/${action}`, {
        method: 'POST',
        credentials: 'same-origin',
      })
      const body = await response.json() as { ok: boolean; data?: { status: MaintenanceStatus }; message?: string }
      if (!response.ok || !body.ok || !body.data) throw new Error(body.message || '数据库维护失败')
      setMaintenance(body.data.status)
    } catch (error) {
      setMaintenanceError(error instanceof Error ? error.message : '数据库维护失败')
    } finally {
      setRunningAction(undefined)
    }
  }

  return (
    <div className="mx-auto w-full max-w-[1000px] space-y-5">
      <section className="panel-surface divide-y divide-zinc-100" aria-label="运行配置">
        {[
          ['账号与授权', '/v2/modules/accounts'],
          ['自动化计划', '/v2/automations'],
          ['活动开关与调度', '/v2/activities/platforms'],
          ['口令任务与推送记录', '/v2/workspace/commands'],
        ].map(([label, path]) => <Link key={path} to={path}
          className="flex min-h-12 items-center justify-between px-4 py-2 text-sm text-zinc-800 hover:bg-zinc-50">
          {label}<ChevronRight size={15} />
        </Link>)}
      </section>
      <section aria-busy={!maintenance && !maintenanceError} className="border-y border-zinc-200 bg-white">
        <div className="border-b border-zinc-100 px-4 py-4">
          <h2 className="text-sm font-semibold text-zinc-950">数据库维护</h2>
          <p className="mt-1 text-xs text-zinc-500">
            {!maintenance ? '—' : maintenance.enabled
              ? `备份每 ${maintenance.backupIntervalHours} 小时，清理每 ${maintenance.cleanupIntervalHours} 小时`
              : '自动维护已停用'}
          </p>
        </div>
        <div className="grid gap-4 px-4 py-4 sm:grid-cols-2">
          <div className="space-y-3">
            <div className="flex items-center gap-2">
              <DatabaseBackup className="h-4 w-4 text-emerald-700" />
              <strong className="text-sm text-zinc-900">定期备份</strong>
            </div>
            <p className="text-xs text-zinc-500">最近成功：{maintenance ? formatTime(maintenance.backup.lastSuccessAt) : '—'}</p>
            {maintenance?.backup.lastError ? <p className="text-xs text-red-600">{maintenance.backup.lastError}</p> : null}
            <Button disabled={!maintenance || runningAction !== undefined || maintenance.backup.running} loading={runningAction === 'backup'} icon={<DatabaseBackup size={15} />} onClick={() => void runMaintenance('backup')}>立即备份</Button>
          </div>
          <div className="space-y-3">
            <div className="flex items-center gap-2">
              <Eraser className="h-4 w-4 text-amber-700" />
              <strong className="text-sm text-zinc-900">历史数据清理</strong>
            </div>
            <p className="text-xs text-zinc-500">最近成功：{maintenance ? formatTime(maintenance.cleanup.lastSuccessAt) : '—'}</p>
            {maintenance?.cleanup.lastError ? <p className="text-xs text-red-600">{maintenance.cleanup.lastError}</p> : null}
            <Button disabled={!maintenance || runningAction !== undefined || maintenance.cleanup.running} loading={runningAction === 'cleanup'} icon={<Eraser size={15} />} onClick={() => void runMaintenance('cleanup')}>立即清理</Button>
          </div>
        </div>
        {maintenanceError ? <div className="border-t border-red-100 bg-red-50 px-4 py-3 text-xs text-red-700">{maintenanceError}</div> : null}
      </section>
    </div>
  )
}
