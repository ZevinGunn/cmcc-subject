export function buildShanxiUrl(route, values = {}) {
  const url = new URL(route.url)
  if (url.protocol !== 'https:' || url.hostname !== 'wap.sx.10086.cn' || !['/h/index.html', '/h/actask/index.html'].includes(url.pathname)) {
    throw new Error('页面地址不属于已收录的山西移动入口')
  }
  const routePath = route.path.replace(/:([\w]+)/g, (_placeholder, name) => {
    const value = String(values[name] ?? '').trim()
    if (!value) throw new Error(`请填写 ${name}`)
    return encodeURIComponent(value)
  })
  // 参数只进入 Hash 路径片段，不能改变域名或添加未授权的查询参数。
  return `${url.origin}${url.pathname}#${routePath}`
}
