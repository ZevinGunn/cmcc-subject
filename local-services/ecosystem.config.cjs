const path = require('node:path')
const os = require('node:os')
const home = os.homedir()
const runtime = path.join(home, '.local/share/cmcc-local-services')
module.exports = { apps: [{
  name: 'reference-lingxi-workspace',
  cwd: path.join(home, '.local/share/cmcc-activity-reference/lingxi-workspace'),
  script: 'app.py',
  interpreter: path.join(runtime, 'lingxi-venv/bin/python'),
  env: { LINGXI_HOST: '127.0.0.1', LINGXI_PORT: '5501', LINGXI_DATA_DIR: path.join(runtime, 'lingxi-data'), TZ: 'Asia/Shanghai', PYTHONUNBUFFERED: '1' },
  autorestart: true, max_restarts: 8, min_uptime: '10s', restart_delay: 3000,
  out_file: path.join(runtime, 'lingxi-out.log'), error_file: path.join(runtime, 'lingxi-error.log'),
}] }
