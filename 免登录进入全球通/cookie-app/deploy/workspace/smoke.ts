/** 仅本机运维验证。手机号从环境变量传入，验证码只从标准输入读取。 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { loadRuntimeConfig } from '../../api/services/runtimeConfig.js'
import { getPrisma } from '../../api/services/prisma.js'
import { workspaceGateway } from '../../api/services/workspace/gateway.js'

loadRuntimeConfig()
const statePath = path.resolve('.workspace/test-login.json')
const action = process.argv[2]
function save(value: unknown) {
  fs.writeFileSync(statePath, JSON.stringify(value), { mode: 0o600 })
}
try {
  if (action === 'sms') {
    const phone = process.env.WORKSPACE_TEST_PHONE || ''
    if (!/^1[3-9]\d{9}$/.test(phone)) throw new Error('缺少有效测试号码')
    const admins = await getPrisma().$queryRawUnsafe<Array<{ id: string }>>('SELECT id FROM "AdminUser" WHERE "disabledAt" IS NULL AND role = $1 ORDER BY "lastLoginAt" DESC NULLS LAST LIMIT 1', 'super_admin')
    if (!admins[0]) throw new Error('没有可用于测试归属的有效管理员')
    const owner = admins[0].id
    const result = await workspaceGateway.json(owner, 'POST', '/v1/auth/sms', { phone })
    save({ owner, phone, attemptId: result.attemptId, createdAt: new Date().toISOString() })
    console.log(JSON.stringify({ sent: true, phoneMasked: result.phoneMasked, expiresIn: result.expiresIn }))
  } else {
    const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    if (action === 'login') {
      const code = fs.readFileSync(0, 'utf8').trim()
      if (!/^\d{6}$/.test(code)) throw new Error('标准输入需要 6 位验证码')
      const result = await workspaceGateway.json(saved.owner, 'POST', '/v1/auth/login', { phone: saved.phone, code, attemptId: saved.attemptId })
      save({ ...saved, accountId: result.account.id })
      console.log(JSON.stringify({ account: result.account }))
    } else if (action === 'verify') {
      const result = await workspaceGateway.json(saved.owner, 'POST', `/v1/accounts/${saved.accountId}/refresh`, {})
      console.log(JSON.stringify(result))
    } else if (action === 'chat') {
      const conversation = saved.conversationId ? { id: saved.conversationId } : (await workspaceGateway.json(saved.owner, 'POST', '/v1/lingxi/conversations', { accountId: saved.accountId })).conversation
      save({ ...saved, conversationId: conversation.id })
      const response = await workspaceGateway.stream(saved.owner, `/v1/lingxi/conversations/${conversation.id}/messages`, { message: process.env.WORKSPACE_TEST_MESSAGE || '你好，请只回复：连接测试成功。', requestId: crypto.randomUUID() }, AbortSignal.timeout(150000))
      const data = await response.text()
      const events = data.split('\n\n').filter(Boolean).map(block => JSON.parse(block.replace(/^data: /, '')))
      // 不将回复正文写入诊断日志，正文可从工作台对话记录查看。
      console.log(JSON.stringify({ eventCount: events.length, textCharacters: events.filter(e => e.type === 'delta').reduce((sum, e) => sum + e.text.length, 0), final: events.findLast(e => e.type === 'done'), errorCodes: events.filter(e => e.type === 'error').map(e => e.code) }))
    } else if (action === 'schedule') {
      const result = await workspaceGateway.json(saved.owner, 'POST', '/v1/lingxi/tasks', { accountId: saved.accountId, message: '你好，请只回复：定时测试成功。', runAt: new Date(Date.now() + 45000).toISOString(), count: 1, intervalSeconds: 0 })
      save({ ...saved, taskId: result.task.id })
      console.log(JSON.stringify({ taskId: result.task.id, dueAt: result.task.dueAt, state: result.task.state }))
    } else if (action === 'status') {
      const { tasks } = await workspaceGateway.json(saved.owner, 'GET', '/v1/lingxi/tasks')
      console.log(JSON.stringify({ tasks: tasks.map((task: any) => ({ id: task.id, state: task.state, completedCount: task.completedCount, lastResult: task.lastResult })) }))
    } else throw new Error('未知测试操作')
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : '工作台测试失败')
  process.exitCode = 1
} finally { await getPrisma().$disconnect() }
