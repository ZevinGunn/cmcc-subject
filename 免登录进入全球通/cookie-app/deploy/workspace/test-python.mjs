import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const root = process.cwd(), python = path.join(root, '.workspace/venv/bin/python')
if (!fs.existsSync(python)) {
  console.error('请先按 integrations/lingxi-workspace/README.md 创建隔离 Python 环境')
  process.exit(1)
}
const result = spawnSync(python, ['-B', '-m', 'unittest', 'discover', '-s', 'integrations/lingxi-workspace/tests', '-p', 'test_*.py'], {
  stdio: 'inherit', env: { ...process.env, PYTHONPATH: [path.join(root, 'integrations/lingxi-workspace/server'), path.join(root, 'integrations/lingxi-workspace/vendor')].join(path.delimiter) },
})
process.exit(result.status ?? 1)
