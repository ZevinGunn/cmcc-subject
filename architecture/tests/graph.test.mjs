import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { boundary, cycleEdges, resolveLocal, scriptInfo } from '../graph.mjs'

test('区分值、重导出、类型和延迟导入，不采集注释中的伪引用及配置值', () => {
  const source = [
    'import { type A } from "./a"; export type { B } from "./b"',
    'export * from "./c"; const d = require("./d")',
    'const fetchPage = () => import("./e"); function f(){require("./f")}',
    'if (process.env.TEST_MODE) console.log("fixture") // require("./wrong")',
  ].join('\n')
  const info = scriptInfo('Demo.vue','<template>ignore</template><script setup lang="ts">'+source+'</script>')
  assert.deepEqual(info.refs.map(x=>[x.name,x.kind]), [
    ['./a','type'], ['./b','type'], ['./c','sync'], ['./d','sync'], ['./e','lazy'], ['./f','lazy'],
  ])
  assert.deepEqual(info.env,['TEST_MODE'])
  assert.equal(info.parseErrors,0)
  assert.equal(JSON.stringify(info).includes('fixture'),false)
})

test('映射别名、索引和转译前源文件，区分未解析路径和包依赖', () => {
  const files = new Set(['x/frontend/src/router/index.ts','x/frontend/src/b.tsx'])
  const find = spec => resolveLocal(files,'x','x/frontend/src/a.vue',spec)
  assert.equal(find('@/router'),'x/frontend/src/router/index.ts')
  assert.equal(find('./b.js'),'x/frontend/src/b.tsx')
  assert.equal(find('./gone'),null)
  assert.equal(find('vue'),undefined)
})

test('只返回环内边，类型不成环，延迟加载单独计数', () => {
  const edges = [
    ['a','b','sync'], ['b','a','sync'], ['b','c','sync'], ['c','b','type'],
    ['c','d','lazy'], ['d','c','sync'], ['e','e','sync'], ['f','d','sync'],
  ]
  assert.deepEqual(cycleEdges(edges),[edges[0],edges[1],edges[6]])
  assert.deepEqual(cycleEdges(edges,true),[edges[0],edges[1],edges[4],edges[5],edges[6]])
})

test('共享层和 UI 都不能依赖后端实现，跨仓路径需要显式契约', () => {
  assert.equal(boundary('a/shared/s.ts','a/api/x.ts','a','a'),'跨层')
  assert.equal(boundary('a/web/ui.ts','a/backend/y.js','a','a'),'跨层')
  assert.equal(boundary('a/web/ui.ts','a/shared/s.ts','a','a'),undefined)
  assert.equal(boundary('a/api/a.ts','b/lib/b.ts','a','b'),'跨项目')
})

test('Python 包支持相对导入，延迟加载和 TYPE_CHECKING 分开，绝不执行源码', t => {
  const dir = mkdtempSync(join(tmpdir(),'cmcc-graph-'))
  t.after(() => rmSync(dir,{force:true,recursive:true}))
  writeFileSync(join(dir,'a.py'), [
    'raise Exception("must never execute")', 'from .b import demo', 'def f(): import c',
    'if TYPE_CHECKING:', '    from d import Thing',
  ].join('\n'))
  for (const f of ['b','c','d']) writeFileSync(join(dir, f+'.py'),'')
  const script = fileURLToPath(new URL('../python_graph.py',import.meta.url))
  const result = JSON.parse(execFileSync('python3',['-I',script], {
    cwd:dir, input:JSON.stringify({'a.py':'.','b.py':'.','c.py':'.','d.py':'.'}),
  }))
  assert.deepEqual(result.errors,[])
  assert.deepEqual(result.edges.sort(),[['a.py','b.py','sync'],['a.py','c.py','lazy'],['a.py','d.py','type']])
})

test('Vue 报告使用原始源码行号，环境配置只计静态键', () => {
  const source = [
    '<template>ignored</template>', '<script lang="ts">',
    'const key = process.env["STATIC_KEY"] ?? "sensitive-value"', '</script>',
    '<script setup lang="ts">', 'const url = import.meta.env.VITE_ENDPOINT',
    'const value = process.env[key]', 'const hidden = process.env["not/a/key"]',
    'function fixture() { /*' + 'x'.repeat(220) + '*/ }', '</script>',
  ].join('\n')
  const info = scriptInfo('App.vue', source)
  assert.equal(info.functions[0].line,9)
  assert.deepEqual(info.env,['STATIC_KEY','VITE_ENDPOINT'])
  assert.doesNotMatch(JSON.stringify(info), /sensitive-value|not\/a\/key/)
})

test('Go 与 Python 只登记静态环境键，不执行初始化或泄露默认值', t => {
  const cwd = mkdtempSync(join(tmpdir(),'cmcc-env-'))
  t.after(() => rmSync(cwd,{force:true,recursive:true}))
  writeFileSync(join(cwd,'app.go'), [
    'package app', 'import sys "os"', 'import "local/dep"',
    'func init(){sys.Getenv("GO_API"); sys.LookupEnv("GO_MODE"); sys.Getenv(dynamic); sys.Getenv("not/a/key"); panic("sensitive-value")}',
  ].join('\n'))
  writeFileSync(join(cwd,'app.py'), [
    'import os', 'os.getenv("PY_API","sensitive-value")', 'os.environ.get("PY_MODE")',
    'os.environ["PY_HOST"]', 'os.environ[dynamic]', 'os.getenv("not/a/key")',
  ].join('\n'))
  const run = (bin,args,input) => {
    const out = execFileSync(bin,args,{cwd,input:JSON.stringify(input),encoding:'utf8', env:{...process.env,GOPROXY:'off',GOTOOLCHAIN:'local',GOWORK:'off'}})
    assert.doesNotMatch(out,/sensitive-value|not\/a\/key|dynamic/)
    return JSON.parse(out)
  }
  const go = run('go',['run',fileURLToPath(new URL('../go_graph.go',import.meta.url))],['app.go'])
  assert.deepEqual(go.imports['.'],['os','local/dep'])
  assert.deepEqual(go.env['app.go'],['GO_API','GO_MODE'])
  const py = run('python3',['-I',fileURLToPath(new URL('../python_graph.py',import.meta.url))],{'app.py':'.'})
  assert.deepEqual(py.env['app.py'],['PY_API','PY_HOST','PY_MODE'])
})

test('同行普通脚本与 setup 不会互相吞掉注释后的引用', () => {
  const info = scriptInfo('App.vue','<script>// note</script><script setup>const x=process.env.MODE</script>')
  assert.deepEqual(info.env,['MODE'])
  assert.equal(scriptInfo('App.vue','<script>const a=1</script><script setup>const b=2</script>').parseErrors,0)
})

test('跟踪环境参数和常量的静态键，区分闭包引用、同名局部变量与动态键', () => {
  const source = [
    'function paths(env = process.env) {',
    '  const fromChild = () => env.ACCOUNTS_STORE_PATH',
    '  const fallback = env["PUBLIC_LINKS_STORE_PATH"] ?? "private-default"',
    '  function shadow(env) { return env.UNRELATED }',
    '  { const env = {}; void env.DIFFERENT }',
    '  return env[dynamic] ?? env["not-a-key"]',
    '}',
    'const settings = import.meta.env',
    'const client = settings?.VITE_API_ROOT',
    'function another(env) { return env.IGNORE }',
    'function mutable() { let env = process.env; env = {}; return env.UNRELATED }',
  ].join('\n')
  for (const file of ['paths.ts', 'paths.mjs']) {
    assert.deepEqual(scriptInfo(file,source).env.sort(), [
      'ACCOUNTS_STORE_PATH','PUBLIC_LINKS_STORE_PATH','VITE_API_ROOT',
    ])
  }
})
