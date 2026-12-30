import assert from 'node:assert/strict'
import test from 'node:test'
import { buildShanxiCatalog, publicShanxiCatalog } from '../src/services/shanxiCatalog.js'
import { buildShanxiUrl } from '../../frontend/src/shanxiLinks.js'

test('山西静态目录完整、独立且保留两个应用的入口', async () => {
  const catalog = await publicShanxiCatalog()
  assert.equal(catalog.catalogType, 'shanxi')
  assert.equal(catalog.routes.length, 248)
  assert.equal(catalog.categories.length, 9)
  assert.equal(catalog.routes.filter((route) => route.app === 'main').length, 227)
  assert.equal(catalog.routes.filter((route) => route.app === 'actask').length, 21)
  assert.equal(new Set(catalog.routes.map((route) => route.id)).size, 248)
  assert.equal(catalog.routes.filter((route) => route.parameterNames.length).length, 3)
  assert.ok(catalog.routes.every((route) => route.requireAuth === null && route.path !== '*'))
  // 活动任务的根路由是实际首页，主站根路由才是已排除的重定向。
  assert.ok(!catalog.routes.some((route) => route.path === '/' && route.app === 'main'))
  assert.equal(catalog.routes.find((route) => route.path === '/').title, '首页')
  const campus = catalog.routes.find((route) => route.name === 'BroadDetail')
  assert.equal(campus.url, 'https://wap.sx.10086.cn/h/index.html#/cardArea/broadDetail')
  assert.equal(campus.category, 'campus')
  const shop = catalog.routes.find((route) => route.path === '/pages/communication/flowBag/shop')
  assert.equal(shop.url, 'https://wap.sx.10086.cn/h/actask/index.html#/pages/communication/flowBag/shop')
  assert.ok(shop.aliases.includes('流量翻翻超市'))
  assert.strictEqual(await publicShanxiCatalog(), catalog)
})

test('动态参数必须填写并编码，不能改变页面来源', async () => {
  const catalog = await publicShanxiCatalog()
  const route = catalog.routes.find((item) => item.path === '/nmconfig/:id/:flag')
  assert.throws(() => buildShanxiUrl(route, {}), /请填写 id/)
  assert.throws(() => buildShanxiUrl(route, { id: '1', flag: '  ' }), /请填写 flag/)
  assert.equal(buildShanxiUrl(route, { id: ' a/b?x=1#中 ', flag: '0' }), 'https://wap.sx.10086.cn/h/index.html#/nmconfig/a%2Fb%3Fx%3D1%23%E4%B8%AD/0')
  assert.throws(() => buildShanxiUrl({ ...route, url: 'https://example.com/h/index.html' }), /页面地址/)
  assert.throws(() => buildShanxiUrl({ ...route, url: 'https://wap.sx.10086.cn/other' }), /页面地址/)
})

test('构建时排除系统路由并拒绝外部域名和重复链接', () => {
  const route = { path: '/test', url: 'https://wap.sx.10086.cn/h/index.html#/test', title: '测试', type: '页面' }
  const inventory = { analyzedAt: '2026-11-15', manifest: [], rows: [route, ...['框架系统页', '重定向', '通配兜底'].map((type) => ({ type }))] }
  assert.equal(buildShanxiCatalog(inventory).routes.length, 1)
  assert.throws(() => buildShanxiCatalog({ ...inventory, rows: [{ ...route, url: 'http://wap.sx.10086.cn/h/index.html#/test' }] }), /非预期/)
  assert.throws(() => buildShanxiCatalog({ ...inventory, rows: [route, route] }), /重复/)
})
