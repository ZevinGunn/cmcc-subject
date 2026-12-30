(() => {
  const prefix = '__ACTIVITY_PREFIX__';
  const publicLink = prefix.match(/\/public\/([a-f0-9]{12})$/)?.[1];
  const isPanel = !publicLink && window.parent !== window && window.frameElement?.dataset.panelActivity === 'true';
  if (isPanel) document.documentElement.dataset.cookiePanel = 'true';
  const notify = message => window.parent.postMessage(message, location.origin);
  const activityPath = href => {
    const url = new URL(href, location.href);
    return url.origin === location.origin && url.pathname.startsWith(prefix + '/')
      ? url.pathname.slice(prefix.length) + url.search + url.hash : null;
  };
  if (isPanel) {
    document.addEventListener('click', event => {
      const trigger = event.target.closest('[data-account-window], .managed-account .row-actions button');
      if (!trigger) return;
      const isRelogin = trigger.hasAttribute('data-account-relogin') || trigger.closest('.managed-account') && trigger.textContent === '重新登录';
      if (!trigger.hasAttribute('data-account-window') && !isRelogin) return;
      event.preventDefault(); event.stopImmediatePropagation();
      const account = trigger.dataset.accountRelogin || trigger.closest('[data-login-id]')?.dataset.loginId || '';
      notify({ type: 'cmcc-activity-navigate', path: isRelogin ? '/login' + (account ? '?account=' + encodeURIComponent(account) : '') : '/accounts' });
    }, true);
    const fetchActivity = window.fetch.bind(window);
    window.fetch = (input, options) => {
      const href = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
      const url = new URL(href, location.href);
      if (url.origin === location.origin && url.pathname === prefix + '/accounts') {
        url.searchParams.set('panel', '1');
        input = input instanceof Request ? new Request(url, input) : url;
      }
      return fetchActivity(input, options);
    };
    document.addEventListener('click', event => {
      if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const link = event.target.closest('a[href]');
      if (!link || link.hasAttribute('download') || link.target && link.target !== '_self') return;
      const path = activityPath(link.href);
      if (path !== null && /^\/(?:\?|#|$|accounts(?:[?#]|$)|lingxi(?:\/tasks)?(?:[?#]|$)|checkin(?:\/wechat)?(?:[?#]|$)|star-day(?:[?#]|$)|net-age(?:[?#]|$)|recharge\/?(?:[?#]|$)|monthly-coupon(?:[?#]|$)|coupons(?:[?#]|$)|mobile-rights(?:[?#]|$)|member-benefits(?:[?#]|$)|information(?:[?#]|$)|bills(?:[?#]|$)|platforms(?:[?#]|$)|seven-day(?:[?#]|$)|daily-gold(?:[?#]|$))/.test(path)) {
        event.preventDefault();
        notify({ type: 'cmcc-activity-navigate', path });
      }
    });
    // Synchronize activity tabs with the main panel's address bar.
    for (const method of ['pushState', 'replaceState']) {
      const updateHistory = history[method].bind(history);
      history[method] = (...args) => {
        updateHistory(...args);
        const path = activityPath(location.href);
        if (path !== null) notify({ type: 'cmcc-activity-location', path });
      };
    }
  }
  document.addEventListener('DOMContentLoaded', () => {
    if (isPanel) {
      if (document.body.dataset.workspace === 'checkin' && document.querySelector('.checkin-accounts-table')) {
        const note = document.querySelector('.checkin-heading p');
        if (note) note.textContent = '每天可签到一次，按官方场次参加每周或月末秒杀。';
        const column = document.querySelector('.checkin-accounts-table thead th');
        if (column) column.textContent = '活动账号';
      }
      if (document.body.dataset.workspace === 'accounts') {
        const description = document.querySelector('.manager-intro p');
        if (description) description.textContent = '查看活动会话、修改备注或退出活动账号。登录与缓存换票请使用统一入口。';
        const login = document.querySelector('.login-panel');
        if (login) {
          login.hidden = true;
          const notice = document.createElement('section');
          notice.className = 'activity-account-login';
          const link = document.createElement('a');
          link.href = '/v2/workspace/accounts'; link.target = '_top'; link.textContent = '账号登录 / HAR 导入与缓存换票';
          notice.append(link); login.after(notice);
        }
      }
      notify({ type: 'cmcc-activity-ready' });
    } else {
      const back = document.createElement('a');
      back.href = '/v2/workspace/activities' + (publicLink ? '?publicLinkId=' + publicLink : '');
      back.textContent = '返回移动工作台';
      back.className = 'activity-workspace-back';
      document.body.prepend(back);
    }
    if (document.body.dataset.workspace === 'platforms') {
      document.querySelectorAll('#updates-settings, .network-settings, .access-settings').forEach(section => section.hidden = true);
    }
  });
})();
