import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'

type ManagedService = { enabled: boolean; pollMinutes: number }
type Event = { title: string; content: string; token?: string; channel?: string; manual?: boolean; commandNotice?: 'warmup' | 'result' }
type Bridge = {
  serviceConfig(id: string): ManagedService | null
  sendEvent(id: string, event: Event): Promise<{ accepted: boolean; skipped?: string } | null>
}
const require = createRequire(import.meta.url)
function bridge(): Bridge | null {
  const file = path.resolve(process.cwd(), '../../project-manager/notification-bridge.cjs')
  return fs.existsSync(file) ? require(file) as Bridge : null
}
export function managedNotificationService(id: string): ManagedService | null {
  return bridge()?.serviceConfig(id) || null
}
export async function sendManagedNotification(id: string, event: Event): Promise<boolean> {
  const result = await bridge()?.sendEvent(id, event)
  return result !== null && result !== undefined
}

export async function submitManagedNotification(id: string, event: Event) {
  return await bridge()?.sendEvent(id, event) ?? null
}
