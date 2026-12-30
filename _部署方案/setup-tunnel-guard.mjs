import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { TARGETS, atomicJson, runtimeDirectory, run, pm2Command } from './tunnel-guard.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export function agentPlist({ label, args, directory, environment = {}, interval, keepAlive = false }) {
  const xml = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[char])
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${xml(label)}</string>
<key>ProgramArguments</key><array>${args.map(arg => `<string>${xml(arg)}</string>`).join('')}</array>
<key>WorkingDirectory</key><string>${xml(root)}</string>
<key>EnvironmentVariables</key><dict>${Object.entries(environment).map(([key, value]) => `<key>${xml(key)}</key><string>${xml(value)}</string>`).join('')}</dict>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><${keepAlive ? 'true' : 'false'}/>
${interval ? `<key>StartInterval</key><integer>${interval}</integer>` : ''}
<key>ThrottleInterval</key><integer>10</integer>
<key>StandardOutPath</key><string>${xml(path.join(directory, `${label}.out.log`))}</string>
<key>StandardErrorPath</key><string>${xml(path.join(directory, `${label}.err.log`))}</string>
</dict></plist>
`
}

export async function install() {
  if (process.platform !== 'darwin') throw new Error('仅支持 macOS 本地部署')
  const directory = runtimeDirectory()
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  const config = { node: fs.realpathSync(process.execPath), pm2: fs.realpathSync(execFileSync('/usr/bin/which', ['pm2'], { encoding: 'utf8' }).trim()),
    pm2Home: process.env.PM2_HOME || path.join(os.homedir(), '.pm2'),
    revision: execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim() }
  const processes = JSON.parse(pm2Command(config, ['jlist', '--silent']).trim().split(/\r?\n/).at(-1))
  for (const target of TARGETS) {
    if (!processes.some(item => item.name === target.name && item.pm2_env.status === 'online')) throw new Error(`请先部署并启动 ${target.name}`)
  }
  const previous = path.join(directory, `installation-${Date.now()}`)
  fs.mkdirSync(previous, { mode: 0o700 })
  if (fs.existsSync(path.join(directory, 'config.json'))) fs.copyFileSync(path.join(directory, 'config.json'), path.join(previous, 'config.json'))
  atomicJson(path.join(directory, 'config.json'), config)
  const check = await run({ directory })
  if (Object.values(check.state.targets).some(item => item.status !== 'healthy')) throw new Error('隧道检查未全部通过，未启用巡检任务')
  const agents = [
    { label: 'xyz.1008086.tunnel-guard', args: [config.node, path.join(root, '_部署方案/tunnel-guard.mjs'), '--once'], interval: 60,
      environment: { PM2_HOME: config.pm2Home, PATH: `${path.dirname(config.node)}:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin` } },
    { label: 'xyz.1008086.stay-awake', args: ['/usr/bin/caffeinate', '-s'], keepAlive: true },
  ]
  const domain = `gui/${process.getuid()}`
  for (const agent of agents) {
    const file = path.join(os.homedir(), 'Library/LaunchAgents', `${agent.label}.plist`)
    if (fs.existsSync(file)) fs.copyFileSync(file, path.join(previous, `${agent.label}.plist`))
    const temporary = `${file}.${process.pid}.tmp`
    try {
      fs.writeFileSync(temporary, agentPlist({ ...agent, directory }), { mode: 0o644 })
      execFileSync('/usr/bin/plutil', ['-lint', temporary], { stdio: 'ignore' })
      fs.renameSync(temporary, file)
    } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary) }
    const label = `${domain}/${agent.label}`
    if (spawnSync('/bin/launchctl', ['print', label], { stdio: 'ignore' }).status === 0) execFileSync('/bin/launchctl', ['bootout', label])
    execFileSync('/bin/launchctl', ['enable', label])
    execFileSync('/bin/launchctl', ['bootstrap', domain, file])
  }
  console.log(`已安装每分钟隧道巡检和接电防睡眠，版本 ${config.revision}；状态目录：${directory}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  install().catch(error => { console.error(error.message); process.exitCode = 1 })
}
