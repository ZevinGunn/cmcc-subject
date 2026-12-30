import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, copyFileSync, symlinkSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

test('隔离 Git 索引实测完整模式、重复责任、同步与延迟循环和例外失效', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'architecture-check-'))
  t.after(() => rmSync(cwd, {recursive:true, force:true}))
  const git = (...args) => execFileSync('git',args,{cwd})
  function put(file,content) {
    writeFileSync(join(cwd,file),content)
    git('add','--',file)
  }
  function run(status, pattern, ...args) {
    const result = spawnSync(process.execPath,['architecture/inspect.mjs','--check',...args],{cwd,encoding:'utf8'})
    assert.equal(result.status,status,result.stderr)
    assert.match(result.stderr,pattern)
  }
  git('init','-q')
  for (const dir of ['architecture','docs/architecture','project-manager','app'])
    mkdirSync(join(cwd,dir),{recursive:true})
  for (const file of ['inspect.mjs','graph.mjs','report.mjs','python_graph.py'])
    copyFileSync(new URL('../'+file,import.meta.url),join(cwd,'architecture',file))
  symlinkSync(fileURLToPath(new URL('../node_modules',import.meta.url)),join(cwd,'architecture/node_modules'),'junction')
  const table = '| app | 根仓 | API |\n| satellite | 独立仓 | UI |\n'
  put('docs/architecture/map.md',table)
  put('project-manager/services.json','{"services":[{"directory":"app","id":"sample","dependencies":["a-b","a_b","a b"]}]}')
  put('architecture/exceptions.json','{}')
  put('app/a.ts','import "./b"; const a = process.env.MODE ?? "sensitive-value"')
  put('app/b.ts','export type { A } from "./a"; const b = process.env.MODE')
  run(0,/本次未检出 satellite/,'--report')
  const report = readFileSync(join(cwd,'architecture/.reports/report.md'),'utf8')
  assert.deepEqual(report.match(/group0 --> infra\d+/g),['group0 --> infra0','group0 --> infra1','group0 --> infra2'])
  assert.match(report, /MODE.*app\/a.ts.*app\/b.ts/)
  assert.doesNotMatch(report, /sensitive-value/)
  assert.match(report,/2 个源文件，2 条本地依赖。同步环内边 0 条/)
  run(1,/缺少独立仓 satellite/,'--full')
  git('init','-q','satellite')
  writeFileSync(join(cwd,'satellite/main.js'),'export const version = 1')
  const commit = repo => git('-C',repo,'-c','user.name=fixture','-c','user.email=test@example.invalid',
    '-c','commit.gpgsign=false','commit','-qm','fixture')
  const commitChild = () => {
    git('-C','satellite','add','main.js')
    commit('satellite')
  }
  commitChild()
  const pin = git('-C','satellite','rev-parse','HEAD').toString().trim()
  put('docs/architecture/map.md',table.replace('独立仓','子仓'))
  run(1,/缺少父仓指针 satellite/,'--full')
  git('update-index','--add','--cacheinfo','160000',pin,'satellite')
  commit('.')
  run(0,/^$/,'--full','--report')
  const graph = JSON.parse(readFileSync(join(cwd,'architecture/.reports/graph.json'),'utf8'))
  assert.equal(graph.revisions.satellite,pin)
  assert.equal(graph.full,true)
  assert.deepEqual(graph.unexpected,[])
  writeFileSync(join(cwd,'satellite/main.js'),'export const version = 2')
  run(1,/子仓存在未提交改动 satellite/,'--full','--report')
  const failed = JSON.parse(readFileSync(join(cwd,'architecture/.reports/graph.json'),'utf8'))
  assert.deepEqual(failed.unexpected,['子仓存在未提交改动 satellite'])
  assert.match(readFileSync(join(cwd,'architecture/.reports/report.md'),'utf8'),/子仓存在未提交改动 satellite/)
  git('-C','satellite','add','main.js')
  writeFileSync(join(cwd,'satellite/main.js'),'export const version = 1')
  run(1,/子仓存在未提交改动 satellite/,'--full')
  writeFileSync(join(cwd,'satellite/main.js'),'export const version = 2')
  commitChild()
  run(1,/子仓版本不一致 satellite/,'--full')
  git('add','satellite')
  run(1,/父仓版本未提交 satellite/,'--full')
  commit('.')
  run(0,/^$/,'--full')
  put('app/b.ts','export * from "./a"')
  run(1,/同步环 app\/b.ts -> app\/a.ts/)
  put('app/b.ts','function f(){return import("./a")}')
  run(1,/延迟回引 app\/b.ts -> app\/a.ts/)
  put('architecture/exceptions.json','{"延迟回引 app/b.ts -> app/a.ts":"有真实消费者"}')
  run(0,/^$/)
  put('app/b.ts','export const x = 1')
  run(1,/移除已解决例外/)
  put('architecture/exceptions.json','{}')
  const body = '{return "'+'fixture'.repeat(35)+'"}'
  const plugin = 'cmcc_workspace/activities/'
  put('docs/architecture/map.md',table.replace('独立仓','子仓')+'| cmcc_workspace | 根仓 | 独立活动 |\n')
  for (const name of ['first','second']) {
    mkdirSync(join(cwd,plugin,name),{recursive:true})
    put(plugin+name+'/handler.js','function handle()'+body)
  }
  put('app/a.ts','function a()'+body)
  run(0,/^$/)
  put('app/b.ts','function b()'+body)
  run(1,/同一发布单元重复 .*app\/a.ts#a.*app\/b.ts#b/)
  put('app/b.ts','export const b = 1')
  put(plugin+'first/other.js','function other()'+body)
  run(1,/同一发布单元重复 .*first\/handler.js#handle.*first\/other.js#other/)
  put('docs/architecture/map.md',table+table)
  run(1,/重复或非法路径/)
})
