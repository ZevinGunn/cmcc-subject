import { ConfigProvider, App as AntApp, theme as antTheme } from 'antd'
import { onWorkspaceAccountsChanged } from '../lib/workspaceApi'
import { ActivityMessages } from './PanelMessage'
import zhCN from 'antd/locale/zh_CN'
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'

type Mode = 'light' | 'dark' | 'system'
type PanelControls = { mode: Mode; setMode:(mode:Mode)=>void; dark:boolean; isLive: boolean; setIsLive: (enabled: boolean) => void; refreshVersion: number; accountVersion: number; refresh: () => void }
const PanelContext = createContext<PanelControls>({mode:'system',setMode:()=>{},dark:false, isLive: true, setIsLive: () => undefined, refreshVersion: 0, accountVersion: 0, refresh: () => undefined })
export const usePanelControls = () => useContext(PanelContext)

export default function PanelProvider({ children, adminPanel=false }: { children: ReactNode;adminPanel?:boolean }) {
  const [mode,changeMode]=useState<Mode>(()=>{
    try {
      const saved=localStorage.getItem('panel-color')
      if (saved==='light'||saved==='dark') return saved
    } catch { /* 隐私模式 */ }
    return 'system'
  })
  const [night,setNight]=useState(() =>
    typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-color-scheme: dark)').matches
  )
  useEffect(()=>{
    const media=window.matchMedia('(prefers-color-scheme: dark)')
    const update=()=>setNight(media.matches)
    update()
    media.addEventListener('change',update)
    return ()=>media.removeEventListener('change',update)
  },[])
  const dark=adminPanel && (mode==='dark'||(mode==='system'&&night))
  function setMode(next:Mode) {
    changeMode(next)
    try {localStorage.setItem('panel-color',next)} catch { /* 保留会话偏好 */ }
  }
  const [isLive, setIsLive] = useState(true)
  const [refreshVersion, setRefreshVersion] = useState(0)
  // 账号变化只刷新依赖账号的资源，不能用全页 refreshVersion 重挂载编辑中的 iframe。
  const [accountVersion, setAccountVersion] = useState(0)
  const dirtyAccounts = useRef(false)
  useEffect(() => {
    if (!adminPanel) return
    let timeout: number | undefined
    const flush = () => {
      if (!dirtyAccounts.current || !isLive || document.hidden) return
      dirtyAccounts.current = false
      setAccountVersion(value => value + 1)
    }
    const stop = onWorkspaceAccountsChanged(() => {
      dirtyAccounts.current = true
      window.clearTimeout(timeout)
      timeout = window.setTimeout(flush, 180)
    })
    document.addEventListener('visibilitychange', flush)
    flush()
    return () => { stop(); window.clearTimeout(timeout); document.removeEventListener('visibilitychange', flush) }
  }, [adminPanel, isLive])
  const [isReducedMotion, setIsReducedMotion] = useState(false)
  useEffect(() => {
    const media = window.matchMedia('(prefers-reduced-motion: reduce)')
    const update = () => setIsReducedMotion(media.matches)
    update(); media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [])
  return <PanelContext.Provider value={{ mode,dark,setMode,isLive, setIsLive, refreshVersion, accountVersion, refresh: () => setRefreshVersion(version => version + 1) }}>
    <ConfigProvider button={{ autoInsertSpace: false }} locale={zhCN} theme={{ algorithm:dark?antTheme.darkAlgorithm:antTheme.defaultAlgorithm,token: {
      colorPrimary: '#2563eb', colorInfo: '#2563eb', colorBgLayout: '#f5f7fa', colorBorder: '#dce2eb',
      colorText: '#172033', colorTextSecondary: '#64748b', borderRadius: 6, fontSize: 14, controlHeight: 36,
      ...(dark?{ colorText:'#e2e8f4',colorTextSecondary:'#b4c3db',colorBorder:'#394b68',colorBgLayout:'#0e1726',colorBgContainer:'#19273c',colorBgElevated:'#1f304a',colorPrimary:'#5f92ff' }:{}),
      fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
      motion: !isReducedMotion, motionDurationMid: '0.16s', motionDurationSlow: '0.2s',
    }, components: {
      Table: { headerBg: dark?'#21314a':'#f8fafc', cellPaddingBlockSM: 10, cellPaddingInlineSM: 12 },
      Menu: { itemBorderRadius: 5, itemHeight: 40, itemSelectedBg: '#edf3ff', itemSelectedColor: '#1d4ed8' },
      Layout: { siderBg: '#ffffff', headerBg: '#ffffff' },
      Button: { primaryShadow: 'none', defaultShadow: 'none' },
    } }}><AntApp message={{ maxCount: 3, top: 12, classNames: { root: 'panel-transient-message' } }}>
      {adminPanel && <ActivityMessages />}{children}
    </AntApp></ConfigProvider>
  </PanelContext.Provider>
}
