// Read SSO responses before the official page redirects and Chrome discards
// their bodies. Only this one endpoint is paused; requests are never replayed.
export async function capturePortalSso(context, page, origin) {
  const responses = []
  const failures = []
  let resolveCompleted
  const completed = new Promise((resolve) => { resolveCompleted = resolve })
  let cdp
  let captureError = ''

  function matches(value) {
    const url = new URL(value)
    return url.origin === origin && url.pathname === '/nwt/sso/touchLogin'
  }

  function record(status, headers = {}, source) {
    const item = {
      status,
      contentType: headers['content-type'] || '',
      location: pagePath(headers.location, origin),
      source,
      response: null,
    }
    responses.push(item)
    return item
  }

  function body(item, text) {
    item.bodyLength = Buffer.byteLength(text)
    item.bodyEmpty = !text.trim()
    try { item.response = JSON.parse(text) } catch { item.response = text }
  }

  const onResponse = (response) => {
    if (!matches(response.url()) || cdp) return
    // Metadata must survive response.text() failing after a redirect.
    const item = record(response.status(), response.headers?.() || {}, 'playwright')
    void (async () => {
      try { body(item, await response.text()) } catch (error) { item.bodyReadError = error.message }
      resolveCompleted(item)
    })()
  }
  const onFailed = (request) => {
    if (!matches(request.url())) return
    const failure = { path: '/nwt/sso/touchLogin', method: request.method(), error: request.failure()?.errorText || '请求失败' }
    failures.push(failure)
    resolveCompleted({ status: 0, response: null, requestFailed: failure.error })
  }
  page.on('response', onResponse)
  page.on('requestfailed', onFailed)

  try {
    if (context.newCDPSession) {
      cdp = await context.newCDPSession(page)
      cdp.on('Fetch.requestPaused', (event) => {
        void (async () => {
          const headers = Object.fromEntries((event.responseHeaders || []).map(({ name, value }) => [name.toLowerCase(), value]))
          const item = record(event.responseStatusCode || 0, headers, 'cdp')
          try {
            if (event.responseErrorReason) item.requestFailed = event.responseErrorReason
            else {
              const result = await cdp.send('Fetch.getResponseBody', { requestId: event.requestId })
              body(item, result.base64Encoded ? Buffer.from(result.body, 'base64').toString('utf8') : result.body)
            }
          } catch (error) {
            item.bodyReadError = error.message
          } finally {
            try { await cdp.send('Fetch.continueRequest', { requestId: event.requestId }) } catch (error) { item.resumeError = error.message }
            resolveCompleted(item)
          }
        })()
      })
      await cdp.send('Fetch.enable', { patterns: [{ urlPattern: `${origin}/nwt/sso/touchLogin*`, requestStage: 'Response' }] })
    }
  } catch (error) {
    captureError = error.message
    await cdp?.detach().catch(() => null)
    cdp = null
  }

  return {
    responses,
    failures,
    get captureError() { return captureError },
    async wait(timeoutMs) {
      let timer
      try {
        return await Promise.race([
          completed,
          new Promise((resolve) => { timer = setTimeout(() => resolve(responses.at(-1) || null), timeoutMs) }),
        ])
      } finally { clearTimeout(timer) }
    },
    async dispose() {
      page.off?.('response', onResponse)
      page.off?.('requestfailed', onFailed)
      if (cdp) {
        await cdp.send('Fetch.disable').catch(() => null)
        await cdp.detach().catch(() => null)
      }
    },
  }
}

// Query strings can contain nested back URLs, artifacts and phone numbers.
export function pagePath(value, origin) {
  if (!value) return ''
  try { const url = new URL(value, origin); return `${url.origin}${url.pathname}` } catch { return '' }
}
