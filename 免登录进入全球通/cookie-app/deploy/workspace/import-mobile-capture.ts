/** 本机手机缓存导入；复用最近登录的有效超级管理员，不创建站点会话。 */
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { loadRuntimeConfig } from '../../api/services/runtimeConfig.js'
import { getPrisma } from '../../api/services/prisma.js'

loadRuntimeConfig()
try {
  const args = process.argv.slice(2)
  if (!args[0] || args.length > 2 || (args[1] && args[1] !== '--renew')) throw new Error('用法：tsx deploy/workspace/import-mobile-capture.ts <私有 HAR 路径> [--renew]')
  const admins = await getPrisma().$queryRawUnsafe<Array<{ id: string; username: string }>>('SELECT id, username FROM "AdminUser" WHERE "disabledAt" IS NULL AND role = $1 ORDER BY "lastLoginAt" DESC NULLS LAST LIMIT 1', 'super_admin')
  if (!admins[0]) throw new Error('没有可用于导入归属的有效超级管理员')
  const result = spawnSync(path.resolve('.workspace/venv/bin/python'), [path.resolve('deploy/workspace/import_mobile_capture.py'), path.resolve(args[0]), '--owner', admins[0].id, ...(admins[0].username === 'admin' ? ['--sync-modules'] : []), ...args.slice(1)], {
    cwd: process.cwd(), env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }, encoding: 'utf8', timeout: 150000, maxBuffer: 16384,
  })
  if (result.stdout) process.stdout.write(result.stdout)
  // 非预期子进程堆栈可能含私有路径/异常参数，不向终端转发。
  if (result.error || result.status !== 0) throw new Error('手机缓存导入未完成；已保存的独立凭据可在工作台核对')
} catch (error) {
  console.error(error instanceof Error ? error.message : '手机缓存导入失败')
  process.exitCode = 1
} finally { await getPrisma().$disconnect() }
