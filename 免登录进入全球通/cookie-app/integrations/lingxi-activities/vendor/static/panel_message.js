// Shared by both activity hosts. Untrusted responses never become HTML or long page banners.
(() => {
  let fallback, timeout;
  const generic = '服务返回异常，操作结果待核对，请先查看执行记录。';
  function clean(value) {
    const text = String(value || '').trim();
    if (!text || /<!doctype|<html|unexpected token|is not valid json|json\.parse|unexpected end of json/i.test(text)) return generic;
    if (/failed to fetch|networkerror|load failed/i.test(text)) return '网络连接中断，请核对执行记录后再操作。';
    const masked = text.replace(/\b(1\d{2})\d{4}(\d{4})\b/g, '$1****$2');
    return masked.length <= 116 ? masked : masked.slice(0, 98) + '… 详情请查看执行记录。';
  }
  window.panelResponse = async response => {
    let data;
    try { data = await response.json(); } catch { /* Sign-in redirects and gateway errors may return HTML. */ }
    if (!response.ok || data === null || typeof data !== 'object') {
      const reason = data?.error?.message || data?.error || data?.message;
      if (typeof reason === 'string' && reason) throw new Error(clean(reason));
      if (response.status === 401 || response.status === 403) throw new Error('登录已过期或权限不足，请刷新后重新核对。');
      if (response.status === 429) throw new Error('操作过于频繁，请稍后再试。');
      throw new Error(generic);
    }
    return data;
  };
  window.panelMessage = (value, level = 'info') => {
    if (!value) return;
    const type = ['error', 'warning', 'info', 'success'].includes(level) ? level : 'info';
    const text = clean(value);
    if (window.frameElement?.dataset.panelMessages === 'true') {
      window.parent.postMessage({type: 'cmcc-panel-message', level: type, text}, location.origin);
      return;
    }
    // The standalone/local view has no Ant Design parent.
    if (!fallback?.isConnected) {
      fallback = document.createElement('div');
      fallback.dataset.panelMessage = '';
      fallback.style.cssText = 'position:fixed;inset:16px auto auto 50%;transform:translateX(-50%);z-index:9999;max-width:min(460px,90vw);width:max-content;padding:10px 16px;border-radius:9px;background:#fff;color:#1e293b;box-shadow:0 3px 18px #142f5630;overflow-wrap:anywhere;font:14px/1.5 system-ui;pointer-events:none';
    }
    const host = document.querySelector('dialog[open]') || document.body;
    if (fallback.parentNode !== host) host.append(fallback);
    fallback.setAttribute('role', type === 'error' ? 'alert' : 'status');
    fallback.style.borderInlineStart = '3px solid ' + ({error:'#d92d20', warning:'#d97706', success:'#138854', info:'#2563eb'})[type];
    fallback.textContent = text;
    clearTimeout(timeout);
    timeout = setTimeout(() => fallback.remove(), type === 'error' ? 6000 : 3500);
  };
})();

// 固定版本的活动将 feedback 封在各自的闭包中。只接管这六个纯文本出口。
(() => {
  if (!window.MutationObserver || window.frameElement?.dataset.panelMessages !== 'true') return;
  function connect() {
    const ids = ['monthly-feedback', 'gold-feedback', 'seven-feedback', 'web-checkin-feedback',
      'star-feedback', 'coupons-feedback'];
    for (const id of ids) {
      const box = document.getElementById(id);
      if (!box?.matches('p[role="status"]') || box.childElementCount ||
          box.closest('form,dialog,[role="dialog"],[role="log"]')) continue;
      // 星动日移动版写入后会立即 scrollIntoView，避免页面跳回旧提示框。
      if (id === 'star-feedback') box.style.display = 'none';
      let lastError = '', lastAt = 0;
      function forward() {
        if (box.childElementCount || window.frameElement?.dataset.panelMessages !== 'true') return;
        const text = box.textContent.trim();
        if (!text) { lastError = ''; return; }
        if (box.hidden) return;
        box.hidden = true;
        const neutral = id === 'star-feedback' || id === 'coupons-feedback';
        const level = box.classList.contains('success') ? 'success'
          : neutral && !box.classList.contains('error') ? 'info' : 'error';
        const now = Date.now();
        // 轮询连续失败时不反复打断用户。刷新恢复、内容改变或主动操作成功后可再次提示。
        if (level === 'error' && lastError === text && now - lastAt < 30000) return;
        lastError = level === 'error' ? text : '';
        lastAt = now;
        window.panelMessage(text, level);
      }
      new MutationObserver(forward).observe(box, { childList: true });
      forward();
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', connect, { once: true });
  else connect();
})();
