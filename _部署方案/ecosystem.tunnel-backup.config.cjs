const path = require('node:path');
// PM2 recognizes CommonJS ecosystem files by the .config.cjs suffix.
module.exports = { apps: [{
  name: 'cmcc-main-tunnel-backup',
  cwd: path.resolve(__dirname, '..'),
  script: '/opt/homebrew/bin/cloudflared',
  interpreter: 'none',
  args: ['tunnel', '--config', '/etc/cloudflared/config.yml', '--metrics', '127.0.0.1:20245', '--edge-ip-version', '4', 'run'],
  autorestart: true,
  min_uptime: '10s',
  exp_backoff_restart_delay: 1000,
  kill_timeout: 35000,
  max_memory_restart: '256M',
  filter_env: ['MANAGER_'],
}] };
