import { Component, type ReactNode } from 'react'

// 一个页面的分包或渲染失败时，外部导航仍可继续使用。
export class PanelRouteBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  render() {
    if (!this.state.failed) return this.props.children
    return <section className="panel-surface panel-load-failed" role="alert">
      <h2>页面未能加载</h2>
      <p>请检查网络后重新加载。也可以从菜单打开其他页面。</p>
      <button type="button" onClick={() => window.location.reload()}>重新加载页面</button>
    </section>
  }
}
