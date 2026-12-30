import { memo, useMemo } from 'react'
import Markdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkBreaks from 'remark-breaks'
import rehypeRaw from 'rehype-raw'
import rehypeSanitize from 'rehype-sanitize'
import type { WorkspaceCard } from '../../lib/workspaceApi'

const schema = {
  tagNames: ['p', 'br', 'strong', 'b', 'em', 'i', 'u', 'del', 'blockquote', 'pre', 'code', 'ul', 'ol', 'li', 'a', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'div', 'span'],
  attributes: { a: ['href', 'title'], ol: ['start'], th: ['align'], td: ['align'] },
  protocols: { href: ['https'] },
  strip: ['script', 'style', 'iframe', 'object', 'embed', 'form', 'svg', 'math'],
}
const components: Components = {
  h1: ({ children }) => <h3 className="mb-2 mt-4 text-base font-semibold text-zinc-900">{children}</h3>,
  h2: ({ children }) => <h3 className="mb-2 mt-4 text-sm font-semibold text-zinc-900">{children}</h3>,
  h3: ({ children }) => <h3 className="mb-2 mt-3 text-sm font-semibold text-zinc-900">{children}</h3>,
  h4: ({ children }) => <h4 className="mb-2 mt-3 font-semibold text-zinc-900">{children}</h4>,
  p: ({ children }) => <p className="my-2 first:mt-0 last:mb-0">{children}</p>,
  strong: ({ children }) => <strong className="font-semibold text-zinc-900">{children}</strong>,
  b: ({ children }) => <strong className="font-semibold text-zinc-900">{children}</strong>,
  ul: ({ children }) => <ul className="my-2 list-disc space-y-1 pl-5">{children}</ul>,
  ol: ({ children, start }) => <ol start={start} className="my-2 list-decimal space-y-1 pl-5">{children}</ol>,
  hr: () => <hr className="my-4 border-zinc-200" />,
  blockquote: ({ children }) => <blockquote className="my-3 border-l-2 border-zinc-300 pl-3 text-zinc-500">{children}</blockquote>,
  pre: ({ children }) => <pre className="my-3 max-w-full overflow-x-auto rounded bg-zinc-50 p-3 text-xs">{children}</pre>,
  code: ({ children }) => <code className="rounded bg-zinc-100 px-1 py-0.5 text-[0.9em]">{children}</code>,
  table: ({ children }) => <div className="my-3 max-w-full overflow-x-auto"><table className="w-full border-collapse text-left text-xs">{children}</table></div>,
  th: ({ children }) => <th className="border-b border-zinc-300 px-2 py-2 font-semibold">{children}</th>,
  td: ({ children }) => <td className="border-b border-zinc-100 px-2 py-2 align-top">{children}</td>,
  a: ({ children, href }) => href ? <a href={href} target="_blank" rel="noopener noreferrer" className="text-blue-700 underline underline-offset-2">{children}</a> : <span>{children}</span>,
}

export function safeReplyLink(value: string) {
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password || !/(^|\.)(10086\.cn|cmcc-cs\.cn)$/.test(url.hostname)) return ''
    if (/(?:token|auth|cookie|ticket|session|phone|mobile|uid|code)=/i.test(url.search + url.hash)) return ''
    return url.href
  } catch { return '' }
}

export function normalizeReplyText(value: string) {
  let fence = ''
  return value.replace(/<card\b[^>]*>[\s\S]*?(?:<\/card\s*>|$)/gi, '').split('\n').map(line => {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)
    if (marker) { if (!fence) fence = marker[1]; else if (marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = ''; return line }
    return fence ? line : line.replace(/^(\s*\d+)\.(?=<(?:b|strong)\b|\*\*)/, '$1. ')
      .replace(/^[ \t\u00a0]*(?:(?:&#x20;|&#32;|&nbsp;)[ \t]*)*[●•][ \t]*/gi, '- ')
  }).join('\n')
}

export const WorkspaceRichText = memo(function WorkspaceRichText({ text }: { text: string }) {
  const content = useMemo(() => normalizeReplyText(text), [text])
  return <div className="min-w-0 break-words text-sm leading-6 text-zinc-700 [overflow-wrap:anywhere]" data-workspace-rich-text>
    <Markdown remarkPlugins={[remarkGfm, remarkBreaks]} rehypePlugins={[rehypeRaw, [rehypeSanitize, schema]]} components={components} urlTransform={safeReplyLink}>{content}</Markdown>
  </div>
})

export const WorkspaceCardList = memo(function WorkspaceCardList({ cards = [], total = 0 }: { cards?: WorkspaceCard[]; total?: number }) {
  const suggestions = cards.filter(card => card.kind === 'suggestion')
  const information = cards.filter(card => card.kind !== 'suggestion')
  const hidden = Math.max(0, total - cards.length)
  if (!cards.length && !hidden) return null
  return <div className="mt-3 space-y-3 text-xs text-zinc-600" aria-label="官方卡片摘要">
    {information.map((card, index) => <section key={index} className="border-t border-zinc-200 pt-3">
      <h4 className="font-medium text-zinc-800">{card.title}</h4>
      {card.kind === 'comparison' && <dl className="mt-2 divide-y divide-zinc-100">{card.items?.map((item, i) => <div key={i} className="flex min-w-0 justify-between gap-4 py-1.5"><dt className="min-w-0 break-words">{item.label}</dt><dd className="shrink-0 font-medium tabular-nums text-zinc-900">{item.value}</dd></div>)}</dl>}
      {card.text && <p className="mt-2 whitespace-pre-wrap break-words leading-5">{card.text}</p>}
    </section>)}
    {!!suggestions.length && <details className="border-t border-zinc-200 pt-2"><summary className="cursor-pointer py-1 font-medium text-zinc-700">相关问题（{suggestions.length}）</summary><ul className="mt-1 space-y-1.5 pl-4 leading-5">{suggestions.map((card, i) => <li key={i} className="list-disc break-words">{card.title}</li>)}</ul></details>}
    {hidden > 0 && <p className="leading-5 text-zinc-500">另有 {hidden} 项官方交互内容，请在中国移动 App 查看。</p>}
  </div>
})
