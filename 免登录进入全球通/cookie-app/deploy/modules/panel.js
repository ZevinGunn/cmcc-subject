/* Embedded presentation controls. Task and account state stays in the original module. */
(() => {
  if (self === top) return
  const body = document.body
  const menu = document.querySelector('.workspace-menu')
  const bar = menu?.closest('.workspace-topbar')
  const heading = document.querySelector('.dashboard-heading')
  const home = body.dataset.workspace === 'home'
  if (bar && heading && (home || body.dataset.workspace === 'lingxi-welfare')) {
    // Retain the drawer's listeners and dynamically registered activities.
    heading.classList.add('panel-compact-heading')
    heading.prepend(bar)
    menu.title = '更多活动'
    menu.append('更多活动')
    const tools = document.createElement('div')
    tools.className = 'panel-module-tools'
    bar.after(tools)
    if (home) {
      document.querySelector('.dashboard-stats')?.after(heading)
      const descriptions = new Map([
        ['灵犀即时对话', '切换账号，查看和继续会话'],
        ['灵犀定时发送', '安排发送时间，查看回复'],
        ['星动日', '全球通签到与月度权益'],
        ['网龄', '网龄抽奖、每月权益和生日礼'],
        ['周三充值日', '查看充值日任务与领取记录'],
        ['签到有礼', '每日签到、AI 豆和微信签到'],
        ['我的卡券', '查询有效期和核销状态'],
        ['会员领取', '通用会员与校园权益'],
        ['信息查询', '账单、已订业务与套餐余量'],
      ])
      for (const card of document.querySelectorAll('.feature-grid a')) {
        const copy = descriptions.get(card.querySelector('h2')?.textContent.trim())
        const detail = card.querySelector('p')
        if (!copy || !detail) continue
        card.title = detail.textContent
        detail.textContent = copy
      }
    }
  }
  if (body.dataset.workspace !== 'lingxi-welfare') return
  const grid = document.querySelector('.lw-top-grid')
  const list = document.querySelector('#lw-progress-list')
  const logs = document.querySelector('#lw-log-box')
  if (!grid || !list || !logs) return
  const records = list.closest('section')
  const logSection = logs.closest('section')
  const tabs = document.createElement('div')
  tabs.className = 'panel-welfare-tabs'
  tabs.setAttribute('role', 'tablist')
  tabs.setAttribute('aria-label', '福利官管理视图')
  const views = [['参与与计划', grid], ['打卡记录', records], ['执行日志', logSection]]
  function select(index) {
    views.forEach(([, section], i) => { section.hidden = i !== index; tabs.children[i].setAttribute('aria-selected', String(i === index)) })
  }
  views.forEach(([label], index) => {
    const button = document.createElement('button')
    button.type = 'button'; button.textContent = label; button.setAttribute('role', 'tab')
    button.addEventListener('click', () => select(index))
    button.addEventListener('keydown', e => {
      const next = e.key === 'ArrowRight' ? (index+1)%views.length : e.key === 'ArrowLeft' ? (index+views.length-1)%views.length : null
      if (next !== null) { e.preventDefault(); select(next); tabs.children[next].focus() }
    })
    tabs.append(button)
  })
  window.panelWelfare = Object.freeze({
    version: 1,
    focusAccounts() {
      const card = grid.querySelector('.lw-accounts-card')
      if (!card?.isConnected) return false
      select(0)
      card.tabIndex = -1
      card.focus({ preventScroll: true })
      card.scrollIntoView({ block: 'center' })
      return true
    },
  })
  grid.before(tabs)
  select(0)
  const toolbar = document.createElement('div')
  toolbar.className = 'panel-record-toolbar'
  const search = document.createElement('input')
  search.type = 'search'; search.placeholder = '搜索手机号或账号名称'; search.setAttribute('aria-label', '搜索福利官号码')
  const filter = document.createElement('select')
  filter.setAttribute('aria-label', '福利官结果筛选')
  ;[['all','全部结果'],['done','已完成'],['pending','待处理']].forEach(([value,label]) => { const option = document.createElement('option'); option.value=value; option.textContent=label; filter.append(option) })
  toolbar.append(search, filter)
  list.before(toolbar)
  const pager = document.createElement('nav')
  pager.className = 'panel-record-pager'; pager.setAttribute('aria-label', '福利官记录分页')
  const prev = document.createElement('button'), next = document.createElement('button'), status = document.createElement('span')
  prev.type = next.type = 'button'; prev.textContent = '上一页'; next.textContent = '下一页'; status.setAttribute('role','status')
  pager.append(prev,status,next)
  list.after(pager)
  let page = 1
  function render() {
    const all = [...list.querySelectorAll('.lw-acc-row')]
    const rows = all.filter(row => {
      const done = /^(?:今日)?(?:已打卡|已完成)$/.test(row.querySelector('.lw-badge')?.textContent?.trim() || '')
      return row.textContent.includes(search.value.trim()) && (filter.value === 'all' || (filter.value === 'done') === done)
    })
    const pages = Math.max(1,Math.ceil(rows.length/8))
    page = Math.min(page,pages)
    all.forEach(row => { row.hidden = true })
    rows.slice((page-1)*8,page*8).forEach(row => {row.hidden=false})
    prev.disabled = page===1; next.disabled = page===pages
    status.textContent = rows.length ? '第 '+page+' / '+pages+' 页 · 共 '+rows.length+' 个号码' : '没有匹配的记录'
  }
  search.addEventListener('input',()=>{page=1;render()})
  filter.addEventListener('change',()=>{page=1;render()})
  prev.addEventListener('click',()=>{page--;render()})
  next.addEventListener('click',()=>{page++;render()})
  new MutationObserver(render).observe(list,{childList:true})
  render()
})()
