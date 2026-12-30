import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const identity = entry => JSON.stringify([entry.name, entry.pm_cwd, entry.pm_exec_path])

// Refuse to replace the recovery snapshot with a partially running daemon.
export function validateSave(saved, current) {
  if (!Array.isArray(saved) || !Array.isArray(current) || !current.length) throw new Error('进程清单无效或为空，未覆盖恢复快照')
  const available = new Map()
  for (const entry of current) {
    if (!entry?.name || !entry.pm_exec_path || !entry.pm_cwd) throw new Error('当前进程清单缺少必要字段')
    const key = identity(entry)
    available.set(key, (available.get(key) || 0) + 1)
  }
  for (const entry of saved) {
    const key = identity(entry), count = available.get(key) || 0
    if (!count) throw new Error(`已保存服务尚未恢复：${entry.name}；未覆盖恢复快照`)
    available.set(key, count - 1)
    if (entry.status === 'online' && !current.some(item => identity(item) === key && item.status === 'online')) {
      throw new Error(`已保存服务未在线：${entry.name}；未覆盖恢复快照`)
    }
  }
}

export function launchAgent(node, pm2, home, pm2Home) {
  const xml = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[char])
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.PM2</string>
  <key>ProgramArguments</key><array><string>${xml(node)}</string><string>${xml(pm2)}</string><string>resurrect</string></array>
  <key>WorkingDirectory</key><string>${xml(home)}</string>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>${xml(path.dirname(node))}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>PM2_HOME</key><string>${xml(pm2Home)}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><false/>
  <key>StandardOutPath</key><string>${xml(path.join(pm2Home, 'launchd.out.log'))}</string>
  <key>StandardErrorPath</key><string>${xml(path.join(pm2Home, 'launchd.err.log'))}</string>
</dict></plist>
`
}

export function install() {
  if (process.platform !== 'darwin') throw new Error('此安装入口仅适用于 macOS')
  const home = os.homedir(), pm2Home = process.env.PM2_HOME || path.join(home, '.pm2')
  const node = fs.realpathSync(process.execPath)
  const pm2 = fs.realpathSync(execFileSync('/usr/bin/which', ['pm2'], { encoding: 'utf8' }).trim())
  const run = args => {
    try { return execFileSync(node, [pm2, ...args], { encoding: 'utf8', timeout: 30000, maxBuffer: 20 * 1024 * 1024, env: { ...process.env, PM2_HOME: pm2Home }, stdio: ['ignore', 'pipe', 'pipe'] }) }
    catch { throw new Error(`PM2 ${args[0]} 失败，请检查 PM2 日志`) }
  }
  const current = JSON.parse(run(['jlist'])).filter(item => !item.pm2_env.pmx_module).map(item => ({ ...item.pm2_env, name: item.name }))
  const dump = path.join(pm2Home, 'dump.pm2')
  const saved = fs.existsSync(dump) ? JSON.parse(fs.readFileSync(dump, 'utf8')) : []
  validateSave(saved, current)
  const backup = path.join(pm2Home, 'autostart-backups', `${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`)
  fs.mkdirSync(backup, { recursive: true, mode: 0o700 })
  if (fs.existsSync(dump)) fs.writeFileSync(path.join(backup, 'dump.pm2'), fs.readFileSync(dump), { mode: 0o600 })
  const agent = path.join(home, 'Library/LaunchAgents', `pm2.${os.userInfo().username}.plist`)
  if (fs.existsSync(agent)) fs.writeFileSync(path.join(backup, 'previous.plist'), fs.readFileSync(agent), { mode: 0o600 })
  run(['save'])
  validateSave(current, JSON.parse(fs.readFileSync(dump, 'utf8')))
  fs.chmodSync(dump, 0o600)
  fs.mkdirSync(path.dirname(agent), { recursive: true })
  const temporary = `${agent}.${process.pid}.tmp`
  try {
    fs.writeFileSync(temporary, launchAgent(node, pm2, home, pm2Home), { mode: 0o644 })
    execFileSync('/usr/bin/plutil', ['-lint', temporary], { stdio: 'ignore' })
    fs.renameSync(temporary, agent)
  } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary) }
  const domain = `gui/${process.getuid()}`, label = `${domain}/com.PM2`
  execFileSync('/bin/launchctl', ['enable', label])
  const loaded = spawnSync('/bin/launchctl', ['print', label], { stdio: 'ignore' }).status === 0
  if (!loaded) execFileSync('/bin/launchctl', ['bootstrap', domain, agent])
  console.log(`已保存 ${current.length} 个进程，并启用 PM2 登录自启。原配置已备份至 ${backup}`)
  console.log('恢复采用 pm2 resurrect：仅补齐快照中缺失的服务，保留当前已存在进程。Docker、nginx 和主隧道须各自保持原有自启配置。')
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { install() } catch (error) { console.error(error.message); process.exitCode = 1 }
}
