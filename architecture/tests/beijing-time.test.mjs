import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { beijingTime } from '../../bj-mobile-business-local/backend/src/services/quickOrders/adapters/common.js'

const panel = new URL('../../免登录进入全球通/cookie-app/', import.meta.url)
const cases = [
  ['2026-12-31T15:59:59.999Z', '2026-12-31 23:59:59'],
  ['2026-12-31T16:00:00.000Z', '2027-01-01 00:00:00'],
  ['2024-02-28T18:03:04Z', '2024-02-29 02:03:04'],
  ['2026-06-01T18:30:09+09:00', '2026-06-01 17:30:09'],
]

function verify(format) {
  for (const [time, expected] of cases) assert.equal(format(new Date(time)), expected)
}

test('北京门户格式化北京时间，跨年度、闰日和时区保持秒精度', () => {
  verify(beijingTime)
})

test('独立部署的面板使用相同的北京时间契约', {
  skip: !existsSync(new URL('.git', panel)) && '单仓未检出移动面板',
}, () => {
  // 交易模块有独立运行依赖。只为本地测试编译纯格式函数，不启动服务。
  const code = readFileSync(new URL('api/services/cmccBenefitOrder.ts', panel), 'utf8')
  const ast = ts.createSourceFile('panel.ts', code, ts.ScriptTarget.Latest, true)
  const declarations = ast.statements.filter(node =>
    ts.isFunctionDeclaration(node) && node.name?.text === 'formatBeijingTime')
  assert.equal(declarations.length, 1)
  const js = ts.transpileModule(declarations[0].getText(ast), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText
  const actual = runInNewContext(js + '\n inputs.map(value => formatBeijingTime(new Date(value)))',
    { inputs: cases.map(([input]) => input) }, { timeout: 1000 })
  assert.deepEqual(Array.from(actual), cases.map(([, expected]) => expected))
})
