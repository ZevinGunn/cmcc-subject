import { Component, Suspense, type ReactNode } from 'react'
import { Modal } from 'antd'

type Props = { open: boolean; onClose: () => void; children: ReactNode }

// 首次打开才加载。之后由弹窗自己的 open 控制动画及焦点恢复。
export default class DeferredOverlay extends Component<Props, { activated: boolean; failed: boolean }> {
  state = { activated: false, failed: false }

  static getDerivedStateFromProps({ open }: Props) {
    return open ? { activated: true } : null
  }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    const { open, onClose, children } = this.props
    if (!this.state.activated) return null
    if (this.state.failed) return (
      <Modal open={open} title="无法打开操作窗口" onCancel={onClose} cancelText="关闭"
        okText="重新加载页面" onOk={() => window.location.reload()}>
        请检查网络连接后重新加载页面。
      </Modal>
    )
    return (
      <Suspense fallback={<Modal open={open} title="正在加载" loading centered footer={null} onCancel={onClose} />}>
        {children}
      </Suspense>
    )
  }
}
