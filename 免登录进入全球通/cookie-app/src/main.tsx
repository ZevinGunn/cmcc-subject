import { Component, StrictMode, type ErrorInfo, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import PanelProvider from './v2/components/PanelProvider'
import './index.css'
import './v2/panel.css'

type RootErrorBoundaryState = { hasError: boolean }

class RootErrorBoundary extends Component<{ children: ReactNode }, RootErrorBoundaryState> {
  state: RootErrorBoundaryState = { hasError: false }

  static getDerivedStateFromError(): RootErrorBoundaryState {
    return { hasError: true }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('应用启动失败', error, info)
  }

  render() {
    if (this.state.hasError) {
      return (
        <main className="brand-page flex min-h-screen items-center justify-center px-4 text-zinc-900">
          <section className="w-full max-w-md border border-zinc-200 bg-white p-6 text-center">
            <h1 className="text-base font-semibold text-zinc-950">页面加载失败</h1>
            <p className="mt-2 text-sm leading-6 text-zinc-600">页面遇到异常，请刷新后重试。</p>
            <button
              type="button"
              className="mt-5 inline-flex min-h-10 items-center justify-center rounded-md bg-blue-600 px-4 text-sm font-medium text-white hover:bg-blue-700 active:bg-blue-800"
              onClick={() => window.location.reload()}>
              刷新页面
            </button>
          </section>
        </main>
      )
    }

    return this.props.children
  }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <RootErrorBoundary>
      <PanelProvider><App /></PanelProvider>
    </RootErrorBoundary>
  </StrictMode>,
)
