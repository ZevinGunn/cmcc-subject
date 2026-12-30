import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { currentRelease, serverStartedAt } from './releaseInfo.js'
import { getPrisma } from './prisma.js'
import { schedulerHealth } from './batchTasks.js'

type Guard = {
  checkedAt?: number
  direct?: { status?: string; checkedAt?: number }
  applicationProxy?: { status?: string; checkedAt?: number; byService?: Record<string, number> }
  targets?: Record<string, { observation?: { origin?: number; edge?: number; connections?: number; status?: string } }>
}

export function publicObservations(snapshot: Guard | null, now = Date.now()) {
  const time = (at?: number) => at && at <= now && now - at <= 20 * 60_000 ? at : null
  const obs = snapshot?.targets?.['cmcc-main-tunnel-backup']?.observation
  const current = time(snapshot?.checkedAt)
  const direct = snapshot?.direct
  const apps = snapshot?.applicationProxy
  const observed = ['cookie-app','cookie-lingxi-workspace','cookie-lingxi-activities','cookie-cmcc-1']
    .some(name => (apps?.byService?.[name] ?? 0) > 0)
  return {
    at: current,
    origin: current && obs?.origin != null ? obs.origin === 200 : null,
    edge: current && obs?.edge != null ? obs.edge === 200 : null,
    connections: current && Number.isInteger(obs?.connections) ? obs?.connections : null,
    directAt: time(direct?.checkedAt),
    direct: time(direct?.checkedAt) && direct?.status && direct.status !== 'unknown' ? direct.status === 'direct' : null,
    appAt: time(apps?.checkedAt),
    localProxy: time(apps?.checkedAt) && apps?.status && apps.status !== 'unknown' ? observed : null,
  }
}

export async function panelHealth() {
  const file = path.join(process.env.PM2_HOME || path.join(os.homedir(), '.pm2'), 'cmcc-tunnel-guard/status.json')
  const [observation, database] = await Promise.all([
    readFile(file, 'utf8').then(text => publicObservations(JSON.parse(text))).catch(() => publicObservations(null)),
    getPrisma().$queryRaw`SELECT 1`.then(() => true, () => false),
  ])
  return { observation, database, scheduler: schedulerHealth(), checkedAt: Date.now(), release: currentRelease, serverStartedAt }
}
