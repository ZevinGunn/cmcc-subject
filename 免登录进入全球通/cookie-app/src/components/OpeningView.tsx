type Props = {
  label: string
  /** 只有首次进入才显示品牌名称。面板内保留已有的导航和页标题。 */
  brand?: string
}

export default function OpeningView({ label, brand }: Props) {
  return (
    <div className={brand ? 'opening-view opening-screen' : 'opening-view opening-inline'}
      role="status" aria-label={label}>
      <div className="opening-mark" aria-hidden="true">{brand}</div>
      <span className="opening-detail">{label}</span>
    </div>
  )
}
