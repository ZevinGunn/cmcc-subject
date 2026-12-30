import { Select } from 'antd'
import { useId } from 'react'
import type { BusinessOrderAccount } from '../lib/businessOrderApi'
const maskPhone = (value: string) => value.replace(/1\d{10}/g, phone => `${phone.slice(0, 3)}****${phone.slice(-4)}`)
export default function V2SearchableAccountSelect({ accounts, value, onChange, label = '办理账号', emptyLabel = '请选择已有账号', allowEmpty = true, disabled = false }: {
  accounts: BusinessOrderAccount[]; value: string; onChange: (value: string) => void; label?: string; emptyLabel?: string; allowEmpty?: boolean; disabled?: boolean
}) {
  const id = useId()
  return <div className="min-w-0 space-y-1.5"><label htmlFor={id} className="block text-xs font-medium text-zinc-700">{label}</label>
    <Select id={id} aria-label={label} style={{ width: '100%' }} showSearch optionFilterProp="searchText"
      allowClear={allowEmpty} placeholder={emptyLabel} value={value || undefined} disabled={disabled}
      onChange={next => onChange(next || '')} notFoundContent="未匹配到账号"
      options={accounts.map(account => ({ value: account.id,
        label: maskPhone([account.displayPhone || account.phoneMasked || account.phone, account.label].filter(Boolean).join(' · ')) || account.id,
        searchText: [account.id, account.label, account.phone, account.phoneMasked, account.displayPhone].join(' '),
      }))} />
  </div>
}
