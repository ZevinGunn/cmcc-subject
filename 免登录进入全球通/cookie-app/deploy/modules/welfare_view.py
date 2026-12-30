"""Presentation changes for the pinned welfare client without changing its archive."""


def welfare_script(content):
    helpers = '''
  const accountAvailable = account => account.eligible === true;
  const accountLabel = account => account.availability_label || '授权待验证';
  const accountReason = account => account.availability_message || accountLabel(account);
  function updateActions(accounts) {
    els.chips?.classList.toggle('lw-directory-expanded', accounts.length <= 20);
    let count = document.getElementById('lw-account-directory-count');
    if (!count) {
      const heading = els.chips?.closest('.lw-accounts-card')?.querySelector('h2');
      if (heading) { count = document.createElement('span'); count.id = 'lw-account-directory-count'; heading.append(count); }
    }
    if (count) {
      const available = accounts.filter(accountAvailable).length;
      count.textContent = `共 ${accounts.length} 个 · 可参与 ${available} 个 · 需处理 ${accounts.length-available} 个`;
    }
    const ready = accounts.some(account => selectedIds.has(account.id) && accountAvailable(account));
    if (els.runBtn) els.runBtn.disabled = Boolean(state?.running) || !ready;
    if (els.claimBtn) els.claimBtn.disabled = Boolean(state?.running) || !ready;
  }
'''
    changes = [
        ("  let state = null;", helpers + "\n  let state = null;"),
        ("    if (!accounts.length) {\n      els.chips", "    if (!accounts.length) {\n      updateActions(accounts);\n      els.chips"),
        ("acc.status === 'active'", "accountAvailable(acc)"),
        ("acc.status !== 'active'", "!accountAvailable(acc)"),
        ("a.chosen && a.status === 'active'", "a.chosen"),
        ("a => a.status === 'active'", "accountAvailable"),
        ("btn.className = 'lw-chip' + (chosen ? ' selected' : '');", "btn.className = 'lw-chip' + (chosen ? ' selected' : '') + (!active ? ' is-unavailable' : '');"),
        ("btn.disabled = !active;", "btn.disabled = !active && !chosen;\n      btn.title = active ? '可参与' : accountReason(acc);\n      btn.setAttribute('aria-pressed', String(chosen));"),
        ("const dotClass = acc.running", "const dotClass = !active ? 'warn' : acc.running"),
        ("} else if (acc.done_today) {", "} else if (!active) {\n        btn.append(el('span', 'lw-chip-tag', accountLabel(acc)));\n        btn.append(el('span', 'lw-chip-reason', accountReason(acc)));\n      } else if (acc.done_today) {"),
        ("if (!accountAvailable(acc)) return { cls: 'warn', text: '账号需刷新' };", "if (!accountAvailable(acc)) return { cls: 'warn', text: accountLabel(acc) };"),
        ("      row.append(head);", "      row.append(head);\n      if (!accountAvailable(acc)) row.append(el('p', 'lw-availability-reason', accountReason(acc)));"),
        ("`共 ${accounts.length} 个账号（在线 ${activeCount} 个），今日已完成 ${doneCount} 个。`", "`共 ${accounts.length} 个账号（可参与 ${activeCount} 个，需处理 ${accounts.length-activeCount} 个），今日已完成 ${doneCount} 个。`"),
        ("    els.chips.replaceChildren(frag);", "    els.chips.replaceChildren(frag);\n    updateActions(accounts);"),
    ]
    for old, new in changes:
        if old not in content:
            raise RuntimeError('福利官客户端与已固定版本不匹配')
        content = content.replace(old, new)
    return content
