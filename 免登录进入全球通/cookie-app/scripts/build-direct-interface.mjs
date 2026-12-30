import { execFileSync } from 'node:child_process'
import { closeSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

if (process.platform === 'darwin') {
  const root = fileURLToPath(new URL('../', import.meta.url))
  const workspace = path.join(root, '.workspace')
  mkdirSync(workspace, { recursive: true, mode: 0o700 })
  const stage = mkdtempSync(path.join(workspace, 'build-interface-'))
  const file = path.join(stage, 'direct-interface.node')
  try {
    const include = path.resolve(path.dirname(process.execPath), '../include/node')
    execFileSync('/usr/bin/clang', ['-std=c11', '-D_DARWIN_C_SOURCE', '-O2', '-Wall', '-Werror',
      '-bundle', '-undefined', 'dynamic_lookup', '-arch', process.arch === 'arm64' ? 'arm64' : 'x86_64',
      '-I', include, path.join(root, 'deploy/direct_interface.c'), '-o', file], { stdio: 'inherit' })
    // 回环只检查本地 bind 与 IP_BOUND_IF 读回，无需访问外网或业务服务。
    const openBound = createRequire(import.meta.url)(file)
    closeSync(openBound('lo0', '127.0.0.1'))
    renameSync(file, path.join(workspace, 'direct-interface.node'))
    console.log('Node 物理网卡绑定组件已编译，回环绑定及读回检查通过')
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}
