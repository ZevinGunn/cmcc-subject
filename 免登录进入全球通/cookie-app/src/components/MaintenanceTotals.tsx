import { channelTotals, labels } from '../../shared/maintenance'

export default function MaintenanceTotals({ items }: { items: { status: string; message?: string }[] }) {
  const totals = channelTotals(items)
  if (!totals.length) return null
  return (
    <table className="my-3 w-full text-right text-xs tabular-nums text-zinc-700">
      <caption className="pb-2 text-left font-medium">渠道统计（已完成账号）</caption>
      <thead><tr className="text-zinc-500">
        <th className="text-left">渠道</th><th>成功</th><th>失败</th><th>跳过</th>
      </tr></thead>
      <tbody>{totals.map(row => (
        <tr key={row.key} className="border-b border-zinc-100">
          <th scope="row" className="py-1.5 text-left font-normal">{labels[row.key]}</th>
          <td>{row.success}</td>
          <td className={row.failed ? 'font-medium text-red-700' : ''}>{row.failed}</td>
          <td>{row.skipped}</td>
        </tr>
      ))}</tbody>
    </table>
  )
}
