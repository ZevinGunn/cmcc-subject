import { Modal } from 'antd'

type Props = {
  open: boolean; title: string; description: string; confirmLabel: string
  loading?: boolean; destructive?: boolean; onClose: () => void; onConfirm: () => void
}

export default function V2ConfirmDialog({ open, title, description, confirmLabel, loading, destructive = false, onClose, onConfirm }: Props) {
  return <Modal open={open} title={title} centered width={440} confirmLoading={loading}
    okText={loading ? '处理中' : confirmLabel} cancelText="取消" okButtonProps={{ danger: destructive }}
    cancelButtonProps={{ disabled: loading }} closable={!loading} keyboard={!loading}
    mask={{ closable: !loading }} onCancel={onClose} onOk={() => { if (!loading) onConfirm() }}>
    <p className="py-3 text-sm leading-6 text-zinc-600">{description}</p>
  </Modal>
}
