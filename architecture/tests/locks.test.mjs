import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { posix as path } from 'node:path'
import { parse } from 'yaml'

const root = fileURLToPath(new URL('../../',import.meta.url))
const read = name => readFileSync(path.join(root,name),'utf8')
const fields = ['dependencies','devDependencies','optionalDependencies']

function checkPin(spec, version, label) {
  // 只核对精确声明。范围和标签交给包管理器解析。
  const declared = spec.startsWith('npm:') ? spec.slice(spec.lastIndexOf('@') + 1) : spec
  const pin = /^(?:=\s*)?v?(\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?)$/.exec(declared)
  if (pin) assert.equal(version,pin[1],label + ' 固定版本不匹配')
}

function isLocalLink(spec, target, label) {
  assert.ok(target,label + ' 缺少链接路径')
  const local = /^(?:link|file):(.+)$/.exec(spec)
  if (!local) return false
  assert.equal(path.join(target,'.'),path.join(local[1],'.'),label + ' 本地链接路径不匹配')
  return true
}

function checkNpm(manifest, lock, npm) {
  const pkg = lock.packages?.['']
  assert.ok(pkg, npm + ' 缺少根包信息')
  assert.equal(pkg.name,manifest.name,npm)
  assert.equal(pkg.version,manifest.version,npm)
  for (const field of fields) {
    const declared = manifest[field] ?? {}
    assert.deepEqual(pkg[field] ?? {},declared, npm + ' 请同步 ' + field)
    for (const [name,spec] of Object.entries(declared)) {
      const entry = lock.packages['node_modules/' + name]
      assert.ok(entry, npm + ' 缺少直接依赖 ' + name)
      if (entry.link) {
        const target = entry.resolved
        assert.ok(target && Object.hasOwn(lock.packages,target) && lock.packages[target], npm + ' 缺少直接依赖链接目标 ' + name)
        if (isLocalLink(spec,target,name)) continue
        const members = manifest.workspaces?.packages ?? manifest.workspaces
        assert.ok(members?.includes(target),npm + ' 未声明工作区链接 ' + name)
        const pkg = lock.packages[target]
        assert.equal(pkg.name ?? path.basename(target),name,npm + ' 工作区链接包名不匹配')
        checkPin(spec,pkg.version,name)
      } else {
        assert.ok(entry.version, npm + ' 缺少直接依赖版本 ' + name)
        checkPin(spec,entry.version,name)
      }
    }
  }
}

function checkPnpm(manifest, lock, member, workspace, readMember) {
  if (member !== '.') assert.ok(workspace?.packages?.includes(member), '工作区缺少成员 ' + member)
  const importer = lock?.importers?.[member]
  assert.ok(importer, 'pnpm 锁缺少 importer ' + member)

  function checkLink(key, spec, target) {
    if (isLocalLink(spec,target,key)) return
    const dest = path.join(member,target,'.')
    assert.ok(workspace && (dest === '.' || workspace.packages?.includes(dest)),key + ' 链接目标不是工作区成员 ' + dest)
    assert.ok(Object.hasOwn(lock.importers,dest) && lock.importers[dest],key + ' 链接目标缺少 importer ' + dest)
    const pkg = readMember(dest)
    const ref = spec.replace(/^workspace:/,'')
    if (/^\.\.?\//.test(ref)) {
      assert.equal(dest,path.join(member,ref,'.'),key + ' 工作区链接路径不匹配')
      return
    }
    const alias = /^(.+)@([^@]+)$/.exec(ref)
    assert.equal(pkg.name,alias?.[1] ?? key,key + ' 工作区链接包名不匹配')
    checkPin(alias?.[2] ?? ref,pkg.version,key)
  }

  for (const field of fields) {
    const specs = Object.entries(importer[field] ?? {}).map(([key,item]) => {
      const { version } = item
      assert.ok(typeof version === 'string' && version.length, '缺少解析版本 ' + key)
      // pnpm v9 的本地链接没有包快照。注册表别名的版本已包含真实包名。
      if (version.startsWith('link:')) {
        checkLink(key,item.specifier,version.slice('link:'.length))
      } else {
        const snapshot = item.specifier?.startsWith('npm:') ? version : key + '@' + version
        const base = snapshot.split('(',1)[0]
        checkPin(item.specifier,base.slice(base.lastIndexOf('@') + 1),key)
        assert.ok(lock.packages?.[base], member + ' 缺少直接依赖包 ' + key)
        assert.ok(lock.snapshots?.[snapshot], member + ' 缺少直接依赖快照 ' + key)
      }
      return [key,item.specifier]
    })
    assert.deepEqual(Object.fromEntries(specs),manifest[field] ?? {}, manifest.name + ' 请同步 ' + field)
  }
}

test('空锁、声明不一致、工作区未登记、缺少 importer 均会失败', () => {
  const manifest = {dependencies:{test:'1.0.0'}}
  const member = {packages:['app']}
  const lock = {
    importers:{app:{dependencies:{test:{specifier:'1.0.0',version:'1.0.0'}}}},
    packages:{'test@1.0.0':{}}, snapshots:{'test@1.0.0':{}},
  }
  checkPnpm(manifest,lock,'app',member)
  assert.throws(() => checkPnpm(manifest,null,'app',member))
  assert.throws(() => checkPnpm({},lock,'app',member))
  assert.throws(() => checkPnpm(manifest,lock,'app',{packages:[]}))
  assert.throws(() => checkPnpm(manifest,{importers:{}},'app',member))
})

test('npm 固定版本不能改指另一版本或未声明的链接', () => {
  const manifest = {dependencies:{tool:'1.0.0'}}
  const check = entry => checkNpm(manifest,{packages:{'':manifest,'node_modules/tool':entry,other:{name:'other'}}},'fixture')
  check({version:'1.0.0'})
  assert.throws(() => check({version:'2.0.0'}), /固定版本/)
  assert.throws(() => check({link:true,resolved:'other'}), /链接/)
})

test('npm 与 pnpm 允许工作区内的同名同版本链接', () => {
  const specifier = '1.0.0-rc.1'
  const manifest = {dependencies:{tool:specifier},workspaces:['lib']}
  const npm = lib => checkNpm(manifest,{packages:{'':manifest,lib,'node_modules/tool':{link:true,resolved:'lib'}}},'fixture')
  const lock = {importers:{'.':{dependencies:{tool:{specifier,version:'link:lib'}}},lib:{}}}
  const pnpm = lib => checkPnpm(manifest,lock,'.',{packages:['lib']},() => lib)
  for (const check of [npm,pnpm]) {
    check({name:'tool',version:specifier})
    assert.throws(() => check({name:'other',version:specifier}), /链接包名/)
    assert.throws(() => check({name:'tool',version:'1.0.0'}), /固定版本/)
  }
})

test('pnpm 校验固定版本，保留对等快照与显式本地链接', () => {
  const check = (specifier,version) => checkPnpm({dependencies:{tool:specifier}},{
    importers:{'.':{dependencies:{tool:{specifier,version}}}},
    packages:{'tool@2.0.0':{}}, snapshots:{'tool@2.0.0(peer@1.0.0)':{}},
  },'.')
  check('2.0.0','2.0.0(peer@1.0.0)')
  assert.throws(() => check('1.0.0','2.0.0(peer@1.0.0)'), /固定版本/)
  assert.throws(() => check('1.0.0','link:../missing'), /链接/)
  for (const spec of ['link:../outside','file:../outside']) {
    check(spec,'link:../outside')
    assert.throws(() => check(spec,'link:../other'), /链接/)
  }
})

test('npm 直接依赖必须有包条目，允许本地链接和平台可选包', () => {
  const manifest = {
    dependencies:{'@scope/app':'file:app'}, devDependencies:{tool:'^1'},
    optionalDependencies:{native:'2'},
  }
  const packages = {
    '':manifest, app:{name:'@scope/app'}, 'node_modules/@scope/app':{link:true,resolved:'app'},
    'node_modules/tool':{version:'1.0.0'}, 'node_modules/native':{version:'2.0.0',optional:true},
  }
  checkNpm(manifest,{packages},'fixture')
  const redirected = {...packages,other:packages.app,'node_modules/@scope/app':{link:true,resolved:'other'}}
  assert.throws(() => checkNpm(manifest,{packages:redirected},'fixture'), /链接/)
  const missingVersion = {...packages,'node_modules/tool':{}}
  assert.throws(() => checkNpm(manifest,{packages:missingVersion},'fixture'), /缺少直接依赖版本/)
  for (const name of ['node_modules/tool','node_modules/native','node_modules/@scope/app','app']) {
    const incomplete = {...packages}
    delete incomplete[name]
    assert.throws(() => checkNpm(manifest,{packages:incomplete},'fixture'), /缺少直接依赖/)
  }
})

test('pnpm 直接依赖必须有包和精确的对等快照，工作区链接无需快照', () => {
  const manifest = {dependencies:{shared:'workspace:*'},optionalDependencies:{'@scope/view':'^1'}}
  const lock = {
    importers:{shared:{},app:{
      dependencies:{shared:{specifier:'workspace:*',version:'link:../shared'}},
      optionalDependencies:{'@scope/view':{specifier:'^1',version:'1.0.0(peer@2.0.0)'}},
    }},
    packages:{'@scope/view@1.0.0':{}},
    snapshots:{'@scope/view@1.0.0(peer@2.0.0)':{}},
  }
  const check = data => checkPnpm(manifest,data,'app',{packages:['app','shared']},() => ({name:'shared'}))
  check(lock)
  assert.throws(() => check({...lock,importers:{app:lock.importers.app}}), /importer/)
  assert.throws(() => checkPnpm(manifest,lock,'app',{packages:['app']}), /成员/)
  assert.throws(() => check({...lock,packages:{}}), /缺少直接依赖/)
  assert.throws(() => check({...lock,snapshots:{'@scope/view@1.0.0':{}}}), /缺少直接依赖/)
})

test('pnpm 注册表别名以原包名匹配快照', () => {
  const name = '@scope/original@2.1.0'
  const specifier = 'npm:@scope/original@^2'
  const lock = {
    importers:{'.':{devDependencies:{alias:{specifier,version:name}}}},
    packages:{[name]:{}}, snapshots:{[name]:{}},
  }
  checkPnpm({devDependencies:{alias:specifier}},lock,'.')
})

test('根仓有安装依赖的 npm、pnpm 应用具备匹配且已跟踪的锁文件', () => {
  const files = new Set(execFileSync('git',['ls-files','-z'],{cwd:root,encoding:'utf8',maxBuffer:32e6}).split('\0'))
  for (const name of files) {
    if (path.basename(name) !== 'package.json') continue
    const manifest = JSON.parse(read(name))
    if (!fields.some(field => Object.keys(manifest[field] ?? {}).length)) continue
    const dir = path.dirname(name)
    const npm = path.join(dir,'package-lock.json')
    const pnpm = path.join(dir,'pnpm-lock.yaml')
    assert.ok(!files.has(npm) || !files.has(pnpm), dir + ' 存在两种锁文件')
    if (files.has(npm)) {
      checkNpm(manifest,JSON.parse(read(npm)),npm)
    } else {
      const parent = files.has(pnpm) ? dir : path.dirname(dir)
      const member = files.has(pnpm) ? '.' : path.basename(dir)
      const workspace = path.join(parent,'pnpm-workspace.yaml')
      const lock = path.join(parent,'pnpm-lock.yaml')
      assert.ok(files.has(lock) && (member === '.' || files.has(workspace)),name + ' 缺少锁文件')
      checkPnpm(manifest,parse(read(lock)),member,files.has(workspace) ? parse(read(workspace)) : null,target => {
        const file = path.join(parent,target,'package.json')
        assert.ok(files.has(file),file + ' 工作区链接目标缺少清单')
        return JSON.parse(read(file))
      })
    }
  }
})
