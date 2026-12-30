const path = require('node:path')
const root = path.resolve(__dirname, '../..')
module.exports = { apps: [{
  name: 'cookie-lingxi-workspace', cwd: root,
  script: path.join(root, 'integrations/lingxi-workspace/server/main.py'),
  interpreter: path.join(root, '.workspace/venv/bin/python'),
  env: { PYTHONDONTWRITEBYTECODE: '1', PYTHONUNBUFFERED: '1' },
  max_memory_restart: '350M', restart_delay: 3000, kill_timeout: 10000,
  time: true, instances: 1,
}] }
