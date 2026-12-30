import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const checkout = fileURLToPath(new URL('../../../', import.meta.url));

// 本地导出文件留在原处。仓库自带的 JSON 始终取自当前检出的版本。
export function readSample(name) {
  const directory = name.endsWith('.har') && process.env.COC_TEST_HAR_DIR || checkout;
  try {
    return JSON.parse(readFileSync(join(directory, name), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT' || !name.endsWith('.har')) throw error;
    throw new Error(`缺少离线样本 ${name}，可用 COC_TEST_HAR_DIR 指定本机样本目录`);
  }
}
