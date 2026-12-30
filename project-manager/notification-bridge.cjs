// Local event bridge. No manager login credential is shared with producers.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const directory = () => process.env.NOTIFICATION_HUB_DIR || path.join(__dirname, 'runtime/notifications');
function read(name) {
  try { return JSON.parse(fs.readFileSync(path.join(directory(), name), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw new Error('统一推送配置不可读'); }
}
function serviceConfig(id) { return read('config.json')?.services?.[id] || null; }
function sendEvent(serviceId, event) {
  const bridge = read('bridge.json');
  if (!bridge) return Promise.resolve(null); // Legacy behavior only before migration.
  const service = serviceConfig(serviceId);
  if (!service?.enabled) return Promise.resolve({ accepted: false, skipped: 'disabled' });
  const inbox = path.join(directory(), 'inbox');
  fs.mkdirSync(inbox, { recursive: true, mode: 0o700 });
  if (fs.readdirSync(inbox).filter(n => n.endsWith('.json')).length >= 1000) return Promise.reject(new Error('统一推送待处理队列已满'));
  const id = crypto.randomUUID();
  const temp = path.join(inbox, `${id}.tmp`);
  fs.writeFileSync(temp, JSON.stringify({ serviceId, queuedAt: Date.now(), event: { ...event, id: event.id || id } }), { mode: 0o600 });
  fs.renameSync(temp, path.join(inbox, `${id}.json`));
  return Promise.resolve({ accepted: true, queued: true });
}
module.exports = { serviceConfig, sendEvent };
