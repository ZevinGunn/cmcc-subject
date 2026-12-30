import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { getCredentialsDatabaseUrl, loadRuntimeConfig } from '../../api/services/runtimeConfig.js'

loadRuntimeConfig()
const root = process.cwd()
if (!process.env.DATABASE_URL) throw new Error('缺少数据库管理连接')
const result = spawnSync(path.join(root, '.workspace/venv/bin/python'), ['integrations/lingxi-workspace/server/initialize.py'], {
  cwd: root, input: JSON.stringify({ adminUrl: process.env.DATABASE_URL, credentialsUrl: getCredentialsDatabaseUrl(), configPath: path.join(root, '.workspace/config.json'), recoverEmpty: process.argv.includes('--recover-empty') }),
  encoding: 'utf8', env: { PATH: process.env.PATH },
})
// Python 入口只输出脱敏的执行状态。
process.stdout.write(result.stdout || '')
process.stderr.write(result.stderr || '')
process.exit(result.status ?? 1)
