import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { scan } from './check-architecture.mjs'

function fixture(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'cookie-architecture-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const config = { compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] }, moduleResolution: 'bundler' } }
  for (const [name, body] of Object.entries({ ...files, 'tsconfig.json': JSON.stringify(config) })) {
    const file = join(root, name)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, body)
  }
  return scan(root)
}

test('按配置解析别名、动态加载和重导出，纯类型依赖不会构成运行时环', t => {
  const { issues, files } = fixture(t, {
    'src/a.ts': "import('./b.js')",
    'src/b.tsx': "export { x } from '@/a'; import type { C } from './c'",
    'src/c.ts': "export * from './b'",
    'src/tests/a.test.ts': "import '../../api/route'",
  })
  assert.equal(files.length, 3)
  assert.deepEqual(issues, ['循环 dynamic src/a.ts -> src/b.tsx', '循环 export src/b.tsx -> src/a.ts'])
})

test('共享契约不能依赖服务端，服务不能反向导入路由，路由错误格式由一个模块定义', t => {
  const { issues } = fixture(t, {
    'api/routes/x.ts': "function fail(res) {}",
    'api/services/y.ts': "require('../routes/x')",
    'shared/z.ts': "import { type Y } from '../api/services/y.js'",
    'src/v2/lib/data.ts': "import { type Z } from '../../../shared/z'; import '../pages/test'",
    'src/v2/pages/test.tsx': "export default 1",
  })
  assert.equal(issues.length, 4)
  assert.ok(issues.includes('跨层 type shared/z.ts -> api/services/y.ts'))
  assert.ok(issues.includes('跨层 import src/v2/lib/data.ts -> src/v2/pages/test.tsx'))
  assert.ok(issues.includes('跨层 dynamic api/services/y.ts -> api/routes/x.ts'))
  assert.ok(issues.some(issue => issue.startsWith('路由错误')))
})

test('账号激活判定和摘要只在共享层定义', t => {
  const { issues } = fixture(t, {
    'shared/accountActivation.ts': 'export function computeCookieValid() {}',
    'api/services/batch.ts': 'function computeActivationCookieValidity() {}',
    'src/home.tsx': 'function parseActivationSummary() {}',
  })
  assert.equal(issues.length, 2)
  assert.ok(issues.every(issue => issue.startsWith('账号激活规则')))
})

test('入口复用请求守卫，业务适配器保留独立的 Cookie 解析契约', t => {
  const { issues } = fixture(t, {
    'api/app.ts': 'function isLocalRequest() {}',
    'api/routes/tasks.ts': 'function isAdminRequest() {}',
    'api/services/cookieUtils.ts': 'export function parseCookieHeader() {}',
    'api/services/serviceLoginGuard.ts': 'export function isAdminRequest() {}',
  })
  assert.equal(issues.length, 2)
  assert.ok(issues.every(issue => issue.startsWith('入口请求校验')))
})

test('通用响应联合类型由共享契约定义，保留业务特定响应', t => {
  const { issues } = fixture(t, {
    'shared/apiResponse.ts': 'export type ApiResponse<T> = T | Error',
    'api/routes/orders.ts': 'type ApiResp<T> = T | Error',
    'src/detail.tsx': 'type OrderResponse = number | string',
  })
  assert.deepEqual(issues, ['通用响应联合类型请使用 shared/apiResponse.ts api/routes/orders.ts'])
})
