import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';

const { services, infrastructure } = JSON.parse(readFileSync(new URL('../services.json', import.meta.url)));

test('部署清单中服务、进程、端口和域名只有一个所有者，基础依赖均已登记', () => {
  const ids = infrastructure.map(item => item.id);
  for (const values of [
    [...ids, ...services.map(item => item.id)],
    services.map(item => item.pm2Name),
    services.map(item => item.port),
    services.flatMap(item => item.domains.map(domain => domain.toLowerCase())),
  ]) {
    assert.ok(values.every(Boolean));
    assert.equal(new Set(values).size, values.length);
  }
  for (const item of services) {
    for (const dependency of item.dependencies) assert.ok(ids.includes(dependency), item.id);
    if (item.publicUrl) assert.ok(item.domains.includes(new URL(item.publicUrl).hostname), item.id);
  }
});

test('旧工作台不再维护另一份部署清单', () => {
  assert.equal(existsSync(new URL('../projects.json', import.meta.url)), false);
});
