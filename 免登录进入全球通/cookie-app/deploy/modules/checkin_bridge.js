// 在共享模块脚本的同一作用域注册。只打开模块原有确认框，绝不调用提交接口。
if (window.parent !== window) {
  if (window.frameElement?.dataset.panelCheckin === 'unified') {
    document.documentElement.classList.add('panel-checkin-unified')
    // 操作反馈转交给外层。表单校验、组队进度和账号历史仍在原位置显示。
    const localFeedback = feedback
    feedback = (message, success = false) => {
      if (!message || !window.panelMessage) return localFeedback(message, success)
      localFeedback('')
      window.panelMessage(message, success ? 'success' : 'error')
    }
  }

  // 面板工具栏不在原生 dialog 的遮罩内。等待初次读取期间和对话框已打开时，避免重入覆盖选择。
  let opening = false
  const busy = () => working || document.querySelector('dialog[open]')
  async function whenReady(show) {
    if (opening || busy()) return false
    opening = true
    try {
      for (let i = 0; loading && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 60))
      if (!loaded || loading || busy()) return false
      return await show()
    } finally { opening = false }
  }

  window.panelCheckin = Object.freeze({
    version: 1,
    open: action => whenReady(async () => {
      if (action === 'team') {
        const section = $('checkin-team-title')
        if (!section) return false
        section.tabIndex = -1
        section.focus({ preventScroll: true })
        section.scrollIntoView({ block: 'center' })
        return true
      }
      if (action === 'batch' || action === 'settings') {
        const batch = action === 'batch'
        if ($(batch ? 'checkin-sign-batch' : 'checkin-configure').disabled) return false
        await openEditor(batch, '', batch)
        return $('checkin-editor').open
      }
      if (!selectedAccount()) return false
      if (action === 'records') {
        openAccountHistory(selectedAccountId)
        return $('checkin-history').open
      }
      if (action === 'beans') {
        // AI 豆模块负责根据当前账号加载任务、余额和可兑换项。
        $('checkin-beans-open').click()
        return $('checkin-beans').open
      }
      return false
    }),
    confirm: (id, closed) => whenReady(async () => {
      const eligible = () => {
        const account = selectedAccount()
        return id && account?.id === id && account.status === 'active' && account.today_state === 'unsigned'
          && !working && !accountTasks().some(task => task.kind === 'signin' && activeStates.has(task.state))
      }
      if (!eligible()) return false
      await openEditor(true, id)
      const dialog = $('checkin-editor')
      if (!dialog.open) return false
      if (!eligible()) { dialog.close(); return false }
      dialog.addEventListener('close', closed, { once: true })
      return true
    })
  })
}
