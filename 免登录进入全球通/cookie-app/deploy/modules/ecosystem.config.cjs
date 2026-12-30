const path = require('node:path')
const root = path.resolve(__dirname, '../..')
module.exports = { apps: [{
  name: 'cookie-cmcc-1', cwd: root, script: path.join(__dirname, 'server.py'),
  interpreter: path.join(root, '.workspace/activities-venv/bin/python'),
  env: { PYTHONDONTWRITEBYTECODE: '1', PYTHONUNBUFFERED: '1' },
  restart_delay: 3000, kill_timeout: 15000, instances: 1,
}] }
