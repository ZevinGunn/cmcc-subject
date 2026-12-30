import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'

const categories = [
  { value: 'campus', label: '高校迎新' },
  { value: 'card', label: '号卡与靓号' },
  { value: 'family', label: '宽带与家庭' },
  { value: 'communication', label: '流量与通信' },
  { value: 'activity', label: '活动与权益' },
  { value: 'enterprise', label: '政企与集客' },
  { value: 'account', label: '登录与认证' },
  { value: 'help', label: '协议与服务' },
  { value: 'other', label: '其他页面' },
]

function categoryFor(route) {
  const text = `${route.title} ${route.path}`
  if (/协议|隐私|政策|告知|规则|常见问题|公告|资费介绍|营业厅导航|没有权限|404页面|排队中|功能升级|\/information$|\/xieyi$|\/yinsi$/i.test(text)) return 'help'
  if (/高校迎新|校园|\/campusMarket\//i.test(text)) return 'campus'
  if (/^\/(government|groupProduct)\//.test(route.path)) return 'enterprise'
  if (/登录|认证|信息录入|\/login|\/harassingDown\/(info|result)/i.test(text)) return 'account'
  if (/^\/(cardArea|cardMarket|fiveSecCard|pcCard|openCard|text\/cardArea)(\/|$)/i.test(route.path)) return 'card'
  if (/宽带|家庭|和家|好友|IPTV|IMS|固话|\/family|\/zcFamily|\/homeNetwork|\/famNet|\/tv\//i.test(text)) return 'family'
  if (/流量|通话|停机|复机|停复机|携号转网|\/flowBag\//i.test(text)) return 'communication'
  if (/活动|权益|卡券|金币|成长卡|网龄|抽签|大转盘|多用多送|\/promotion\/|\/growth\/|\/marketAct\/|\/secMarket\//i.test(text)) return 'activity'
  return 'other'
}

/** 将已核验的静态路由清单转换成独立的山西页面目录。 */
export function buildShanxiCatalog(inventory) {
  const excluded = new Set(['框架系统页', '重定向', '通配兜底'])
  const routes = inventory.rows.filter((route) => !excluded.has(route.type)).map((route) => {
    const url = new URL(route.url)
    if (url.protocol !== 'https:' || url.hostname !== 'wap.sx.10086.cn' || !['/h/index.html', '/h/actask/index.html'].includes(url.pathname)) {
      throw new Error('山西目录存在非预期的页面入口')
    }
    const id = `sx-${createHash('sha256').update(route.url).digest('hex').slice(0, 20)}`
    const category = categoryFor(route)
    return {
      id,
      routeKey: id,
      path: route.path,
      name: route.technicalName || '',
      title: route.title || '',
      displayName: route.title || route.technicalName || route.path,
      aliases: route.path === '/pages/communication/flowBag/shop' ? ['流量翻翻超市', '流量翻倍超市', '流量加速超市'] : [],
      url: route.url,
      app: url.pathname === '/h/actask/index.html' ? 'actask' : 'main',
      appLabel: url.pathname === '/h/actask/index.html' ? '活动任务' : '主站业务',
      category,
      groupName: categories.find((item) => item.value === category).label,
      parameterNames: [...route.path.matchAll(/:([\w]+)/g)].map((match) => match[1]),
      // 原始脚本没有充分的登录要求信息，不能据此标成“免登录”。
      requireAuth: null,
      sourceFile: route.source,
      sourceLocation: route.location,
    }
  })
  if (new Set(routes.map((route) => route.id)).size !== routes.length) throw new Error('山西目录包含重复入口')
  return {
    schemaVersion: 1,
    catalogType: 'shanxi',
    updatedAt: `${inventory.analyzedAt}T00:00:00+08:00`,
    activeImportId: '',
    summary: { logicalRoutes: routes.length, configuredRoutes: inventory.rows.length },
    categories: categories.filter((item) => routes.some((route) => route.category === item.value)),
    sources: inventory.manifest.map(({ file, sha256 }) => ({ file, sha256 })),
    routes,
  }
}

let cachedCatalog
export async function publicShanxiCatalog() {
  if (!cachedCatalog) {
    cachedCatalog = readFile(new URL('../../data/seed-shanxi-catalog.json', import.meta.url), 'utf8')
      .then(JSON.parse)
      .catch((error) => { cachedCatalog = undefined; throw error })
  }
  return cachedCatalog
}
