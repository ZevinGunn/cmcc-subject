import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { posix as path } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe } from './report.mjs'
import { boundary, cycleEdges, resolveLocal, scriptInfo } from './graph.mjs'

process.chdir(fileURLToPath(new URL('../', import.meta.url)))
const read = file => readFileSync(file, 'utf8')
const options = new Set(process.argv.slice(2))
const rows = [...read('docs/architecture/map.md').matchAll(/^\| ([^|]+?) \| (根仓|子仓|独立仓|参考仓) \|/gm)]
const projects = new Map()
for (const [, dir, kind] of rows) {
  if (projects.has(dir) || path.isAbsolute(dir) || dir.split('/').some(p => !p || p === '.' || p === '..'))
    throw new Error('归属表含重复或非法路径 ' + dir)
  projects.set(dir,kind)
}
if (projects.size === 0) throw new Error('项目归属表为空')
const byLength = [...projects.keys()].sort((a,b) => b.length - a.length)
const owner = file => byLength.find(dir => file === dir || file.startsWith(dir + '/'))
const services = JSON.parse(read('project-manager/services.json')).services
const issues = new Set()
const files = new Set(), missing = [], inventory = {}, unclassified = new Set()
const revisions = {}, links = new Map()
const repositories = ['.', ...[...projects.keys()].filter(p => projects.get(p) !== '根仓')]
for (const repo of repositories) {
  if (!existsSync(repo + '/.git')) {
    missing.push(repo)
    continue
  }
  const entries = execFileSync('git', ['-C',repo,'ls-files','--stage','-z'], {encoding:'utf8',maxBuffer:32e6}).split('\0').filter(Boolean)
  inventory[repo] = entries.length
  const head = spawnSync('git', ['-C',repo,'rev-parse','--verify','--quiet','HEAD'],{encoding:'utf8'})
  revisions[repo] = head.stdout.trim() || null
  if (projects.get(repo) === '参考仓') continue
  for (const entry of entries) {
    const tab = entry.indexOf('\t')
    const file = path.join(repo, entry.slice(tab + 1))
    const [, expected, stage] = entry.slice(0, tab).split(' ')
    if (stage !== '0') issues.add('索引冲突 ' + file)
    const project = owner(file)
    if (entry.startsWith('160000 ')) {
      if (projects.get(file) !== '子仓') issues.add('未登记子仓 ' + file)
      links.set(file, {repo, expected})
    }
    if (!project) {
      if (file.includes('/')) unclassified.add(file.split('/')[0])
      if (/(^|\/)(package\.json|go\.mod|pyproject\.toml|requirements\.txt|server\.(js|mjs|py))$/.test(file))
        issues.add('缺少项目归属 ' + file)
    } else if (entry.startsWith('100') && existsSync(file)) files.add(file)
  }
}
for (const service of services) if (!projects.has(service.directory)) issues.add('未登记服务 ' + service.id)
for (const [dir,kind] of projects) {
  if (kind === '子仓') {
    const parent = byLength.find(repo => repositories.includes(repo) && dir.startsWith(repo + '/')) ?? '.'
    if (!missing.includes(parent) && !links.has(dir)) issues.add('缺少父仓指针 ' + dir)
  }
  if (kind !== '参考仓' && !missing.includes(dir) && ![...files].some(f => owner(f) === dir)) issues.add('归属表中没有文件 ' + dir)
}

const modules = {}, external = {}, python = {}, go = [], goRoots = new Map()
const edges = new Map(), buildInputs = [], unresolved = [], duplicates = new Map(), functions = []
const ignore = /(^|\/)(node_modules|vendor|third_party|dist|generated|fixtures|assets|test|tests|__tests__|e2e|coverage|\.venv|[^/]+\.10086\.cn)(\/|$)|(?:\.test|\.spec|\.min|\.generated|\.d)\.[^.]+$|\/test_[^/]+\.py$|_test\.go$/
function edge(from, to, kind = 'sync') {
  const item = [from, to, kind]
  edges.set(JSON.stringify(item),item)
}
for (const file of [...files].sort()) {
  if (ignore.test(file)) continue
  const project = owner(file)
  if (file.endsWith('/go.mod')) {
    const name = read(file).match(/^module\s+(\S+)/m)?.[1]
    if (name) goRoots.set(name,path.dirname(file))
  }
  if (!/\.(?:[mc]?js|jsx|tsx?|vue|py|go)$/.test(file)) continue
  if (project === '免登录进入全球通' && !file.endsWith('.py')) continue
  const source = read(file)
  modules[file] = { project, lines:source.split('\n').length }
  if (file.endsWith('.py')) { python[file] = project; continue }
  if (file.endsWith('.go')) { go.push(file); continue }
  const info = scriptInfo(file,source)
  if (info.parseErrors) issues.add('语法未解析 ' + file)
  if (info.env.length) modules[file].env = info.env
  for (const ref of info.refs) {
    const target = resolveLocal(files,project,file,ref.name)
    if (target === null) {
      const resolved = path.join(path.dirname(file),ref.name)
      const generated = 'caiyun/frontend/src/api/generated/operation-contract'
      if (resolved === generated && files.has('caiyun/scripts/generate-api-client-types.py')) {
        buildInputs.push([file, generated + '.ts'])
      } else if (project === '免登录进入全球通/cookie-app' && resolved === project + '/.workspace/direct-interface.node' &&
                 files.has(project + '/deploy/direct_interface.c') && files.has(project + '/scripts/build-direct-interface.mjs') &&
                 JSON.parse(read(project + '/package.json')).scripts['pretest:release'] === 'node scripts/build-direct-interface.mjs') {
        // 本机按 Node 架构生成的网卡绑定组件。二进制不入库，检查其源码、构建器及发布挂钩。
        buildInputs.push([file, resolved])
      } else if (resolved === 'ct189-local/backend/node_modules/playwright/index.mjs' &&
                 JSON.parse(read('ct189-local/backend/package.json')).dependencies.playwright) {
        buildInputs.push([file, 'playwright'])
      } else unresolved.push([file, ref.name.split(/[?#]/)[0]])
    } else if (target === undefined) {
      // Never persist URLs, query strings or literal payloads.
      if (/^[@\w:/.-]+$/.test(ref.name) && !ref.name.includes('://')) (external[file] ??= []).push(ref.name)
    } else edge(file,target,ref.kind)
  }
  for (const fn of info.functions) recordFunction({file,...fn})
}
function recordFunction({digest,...entry}) {
  functions.push(entry)
  if (!duplicates.has(digest)) duplicates.set(digest,[])
  duplicates.get(digest).push(entry)
}
function helper(bin,args,input) {
  return JSON.parse(execFileSync(bin,args,{input: JSON.stringify(input), maxBuffer:32e6,
    env:{...process.env,GOPROXY:'off',GOTOOLCHAIN:'local',GOWORK:'off'}}))
}
const py = helper('python3',['-I','architecture/python_graph.py'],python)
for (const [file,keys] of Object.entries(py.env)) modules[file].env = keys
for (const fn of py.functions) recordFunction(fn)
for (const item of py.errors) issues.add('语法未解析 ' + item)
for (const item of py.edges) edge(...item)
if (go.length) {
  const packages = new Set(go.map(f => path.dirname(f)))
  const { imports, env } = helper('go',['run','architecture/go_graph.go'],go)
  for (const [file,keys] of Object.entries(env)) modules[file].env = [...new Set(keys)].sort()
  for (const [dir, names] of Object.entries(imports)) {
    for (const name of names) for (const [prefix,root] of goRoots) {
      if (name !== prefix && !name.startsWith(prefix + '/')) continue
      const target = path.join(root, name.slice(prefix.length))
      if (packages.has(target)) edge(dir,target)
    }
  }
}

const dependencies = [...edges.values()].sort()
for (const [from,to] of dependencies) {
  const issue = boundary(from,to,owner(from),owner(to))
  if (issue) issues.add(issue + ' ' + from + ' -> ' + to)
}
const cycles = cycleEdges(dependencies)
const lazyCycles = cycleEdges(dependencies,true).filter(edge => !cycles.includes(edge))
for (const [a,b] of cycles) issues.add('同步环 ' + a + ' -> ' + b)
for (const [a,b,kind] of lazyCycles) if (kind === 'lazy') issues.add('延迟回引 ' + a + ' -> ' + b)
for (const [file,spec] of unresolved) {
  if (/\.(css|less|scss|svg|png|jpg|woff2?)$/i.test(spec)) continue
  issues.add('未解析 ' + file + ' -> ' + spec.split(/[?#]/)[0])
}
// 活动包可单独安装。跨包副本继续列在报告中，包内的重复仍须复审。
const clones = [...duplicates.values()].filter(group => group.length > 1)
for (const group of clones) {
  const units = new Map()
  for (const {file, name} of group) {
    const unit = file.match(/^cmcc_workspace\/activities\/[^/]+\//)?.[0] ?? modules[file].project
    if (!units.has(unit)) units.set(unit, [])
    units.get(unit).push(file + '#' + name)
  }
  for (const entries of units.values()) {
    if (entries.length > 1) issues.add('同一发布单元重复 ' + entries.sort().join(' = '))
  }
}
const known = JSON.parse(read('architecture/exceptions.json'))
const unexpected = [...issues].filter(issue => !Object.hasOwn(known,issue))
for (const [key,reason] of Object.entries(known)) {
  if (!reason) unexpected.push('例外缺少原因 ' + key)
  if (!issues.has(key) && !missing.some(repo => key.includes(' ' + repo + '/'))) unexpected.push('移除已解决例外 ' + key)
}
if (options.has('--full')) {
  if (missing.length) unexpected.push('缺少独立仓 ' + missing.join(', '))
  for (const repo of Object.keys(inventory)) {
    if (repo === '.' || projects.get(repo) === '参考仓') continue
    // 嵌套指针另行逐级比对。本机生成的未跟踪文件不参与构建版本判断。
    const state = spawnSync('git', ['-C',repo,'status','--porcelain','--untracked-files=no','--ignore-submodules=all'])
    if (state.status !== 0) unexpected.push('无法核验子仓工作树 ' + repo)
    else if (state.stdout.length) unexpected.push('子仓存在未提交改动 ' + repo)
  }
  for (const [child, {repo, expected}] of links) {
    if (!missing.includes(child) && revisions[child] !== expected) unexpected.push('子仓版本不一致 ' + child)
    const pin = spawnSync('git', ['-C',repo,'rev-parse','--verify','--quiet','HEAD:' + path.relative(repo,child)], {encoding:'utf8'})
    if (pin.status !== 0 || pin.stdout.trim() !== expected) unexpected.push('父仓版本未提交 ' + child)
  }
}
if (options.has('--report')) {
  const output = 'architecture/.reports'
  mkdirSync(output,{recursive:true})
  const report = {
    full:options.has('--full'), unexpected,
    inventory, revisions, missing, unclassified:[...unclassified], modules, dependencies, external, buildInputs, cycles, lazyCycles,
    deployment:services.map(({id,directory,dependencies})=>({id,directory,dependencies})),
    issues:[...issues].sort(), clones,
    longest:functions.sort((a,b)=>b.lines-a.lines).slice(0,100),
  }
  writeFileSync(output+'/report.md', describe(report), {mode:0o600})
  writeFileSync(output+'/graph.json', JSON.stringify(report,null,2)+'\n',{mode:0o600})
}
console.log('仓库',Object.keys(inventory).length,'项目与资料边界',projects.size,'模块',Object.keys(modules).length,
  '本地依赖',edges.size,'同步环边',cycles.length,'延迟环内边',lazyCycles.length,'检查项',issues.size,'待处置',unexpected.length)
if (missing.length) console.warn('本次未检出',missing.join(', '))
for (const item of unexpected) console.error(item)
if (unexpected.length) process.exitCode = 1
