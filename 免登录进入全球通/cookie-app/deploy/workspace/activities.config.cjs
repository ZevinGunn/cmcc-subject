const path = require('node:path')
const root = path.resolve(__dirname, '../..')
module.exports = { apps: [{
  name: 'cookie-lingxi-activities', cwd: root,
  script: path.join(root, 'integrations/lingxi-activities/service.py'),
  interpreter: path.join(root, '.workspace/activities-venv/bin/python'),
  env: { PYTHONDONTWRITEBYTECODE: '1', PYTHONUNBUFFERED: '1' },
  max_memory_restart: '650M', restart_delay: 3000, kill_timeout: 15000,
  time: true, instances: 1,
}] }
