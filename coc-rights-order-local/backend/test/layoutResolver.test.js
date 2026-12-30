import assert from 'node:assert/strict';
import { readSample } from '../fixtures/read-sample.js';
import test from 'node:test';
import { extractLayoutInfo } from '../src/layoutResolver.js';

function readHarLayout(fileName) {
  const har = readSample(fileName);
  const content = har.log.entries[0].response.content;
  let text = content.text || '';
  if (content.encoding === 'base64') text = Buffer.from(text, 'base64').toString('utf8');
  return JSON.parse(text);
}

test('rightsmarket goods order layout resolves skuid', () => {
  const layout = readSample('随心选生活折扣包.json');
  const info = extractLayoutInfo('sxxshzgb', layout);
  assert.equal(info.name, '随心选生活折扣包');
  assert.equal(info.skuId, '34622');
  assert.equal(info.component.name, 'Rights-PictureGoodsOrderComp');
  assert.equal(info.component.rawSkuField, 'skuid');
});

test('package layout exposes touchCode but lacks directOrder skuId', () => {
  const layout = readHarLayout('星巴克联合会员权益查询.har');
  const info = extractLayoutInfo('xbklhhy', layout);
  assert.equal(info.name, '星巴克联合会员');
  assert.equal(info.touchCode, 'P00000104637');
  assert.equal(info.layoutFamily, 'package-h5-canvas');
  assert.equal(info.skuId, '');
});
