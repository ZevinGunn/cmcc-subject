const { execFileSync } = require('node:child_process');
const { readdirSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');

test('检查后端源码语法，不启动服务', () => {
  const source = join(__dirname, '../src');
  for (const file of readdirSync(source, { recursive: true })) {
    if (/\.[cm]?js$/.test(file)) {
      execFileSync(process.execPath, ['--check', join(source, file)]);
    }
  }
});
