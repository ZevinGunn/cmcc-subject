import { useEffect, useState } from 'react'

const WED_APP_TOKEN_CONFIG_KEY = 'wed_recharge_app_token_config'

// 两个入口沿用同一存储键，每次挂载独立读取。首次恢复前不写入默认值。
export function useWedAppTokenConfig() {
  const [appTokenInput, setAppTokenInput] = useState('')
  const [appTokenActivitySid, setAppTokenActivitySid] = useState('')
  const [appTokenUserCheckId, setAppTokenUserCheckId] = useState('')
  const [wedRechargeUseAppToken, setWedRechargeUseAppToken] = useState(false)
  const [wedAppTokenConfigLoaded, setWedAppTokenConfigLoaded] = useState(false)

  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(WED_APP_TOKEN_CONFIG_KEY)
      if (raw) {
        const parsed = JSON.parse(raw) as {
          enabled?: boolean
          appTokenInput?: string
          sid?: string
          userCheckId?: string
        }
        setWedRechargeUseAppToken(typeof parsed.enabled === 'boolean' ? parsed.enabled : true)
        if (typeof parsed.appTokenInput === 'string') setAppTokenInput(parsed.appTokenInput)
        if (typeof parsed.sid === 'string') setAppTokenActivitySid(parsed.sid)
        if (typeof parsed.userCheckId === 'string') setAppTokenUserCheckId(parsed.userCheckId)
      }
    } catch {
      // ignore invalid local config
    } finally {
      setWedAppTokenConfigLoaded(true)
    }
  }, [])

  useEffect(() => {
    if (!wedAppTokenConfigLoaded) return
    try {
      window.localStorage.setItem(WED_APP_TOKEN_CONFIG_KEY, JSON.stringify({
        enabled: wedRechargeUseAppToken,
        appTokenInput,
        sid: appTokenActivitySid,
        userCheckId: appTokenUserCheckId,
      }))
    } catch {
      // ignore storage failures
    }
  }, [appTokenActivitySid, appTokenInput, appTokenUserCheckId, wedAppTokenConfigLoaded, wedRechargeUseAppToken])

  return {
    wedRechargeUseAppToken, setWedRechargeUseAppToken,
    appTokenInput, setAppTokenInput, appTokenActivitySid, setAppTokenActivitySid,
    appTokenUserCheckId, setAppTokenUserCheckId,
  }
}
