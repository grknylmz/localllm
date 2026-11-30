import { memo, useMemo, useRef, type ComponentPropsWithoutRef } from 'react'
import ReactMarkdown from 'react-markdown'
import rehypeHighlight from 'rehype-highlight'
import remarkGfm from 'remark-gfm'
import { useCopy } from '../lib/hooks'
import { docRoute } from '../lib/knowledge'
import type { WebSource } from '../types'

function CodeBlock(props: ComponentPropsWithoutRef<'pre'>) {
  const ref = useRef<HTMLPreElement>(null)
  const [copied, copy] = useCopy()
  return (
    <div className="group relative">
      <button
        className={`absolute right-2 top-2 rounded-md border border-line2 bg-tile2 px-2 py-0.5 font-mono text-[10px] tracking-[0.08em] transition-opacity hover:text-fg group-hover:opacity-100 ${
          copied ? 'text-live opacity-100' : 'text-mute opacity-0'
        }`}
        onClick={() => copy(ref.current?.innerText ?? '')}
      >
        {copied ? 'Copied' : 'Copy'}
      </button>
      <pre ref={ref} {...props} />
    </div>
  )
}

/** Minimal mdast shape the citation pass touches. */
interface MdNode {
  type: string
  value?: string
  url?: string
  children?: MdNode[]
  data?: unknown
}

/** `[1]`, `[1, 3]`; adjacent markers (`[1][2]`) match one by one. */
const CITATION = /\[(\d{1,3}(?:\s*,\s*\d{1,3})*)\]/g

/**
 * Remark pass turning citation markers in plain text into links to the cited source. Markdown links,
 * code spans and code blocks are separate node types, so their text is never touched; markers whose
 * numbers are not in `sources` stay as written.
 */
function remarkCitations(sources: WebSource[]) {
  // Knowledge excerpts (`doc://…`) link to the Knowledge page inside the app.
  const urls = new Map(sources.map((s) => [s.n, docRoute(s.url) ? `#${docRoute(s.url)}` : s.url]))
  const split = (text: string): MdNode[] | null => {
    const out: MdNode[] = []
    let last = 0
    for (const m of text.matchAll(CITATION)) {
      const nums = m[1].split(',').map((x) => Number(x.trim()))
      if (!nums.some((n) => urls.has(n))) continue
      if (m.index > last) out.push({ type: 'text', value: text.slice(last, m.index) })
      for (const n of nums) {
        const url = urls.get(n)
        out.push(
          url
            ? { type: 'link', url, children: [{ type: 'text', value: String(n) }], data: { hProperties: { dataCite: n } } }
            : { type: 'text', value: `[${n}]` }
        )
      }
      last = m.index + m[0].length
    }
    if (out.length === 0) return null
    if (last < text.length) out.push({ type: 'text', value: text.slice(last) })
    return out
  }
  const walk = (node: MdNode) => {
    if (!node.children || node.type === 'link' || node.type === 'linkReference') return
    node.children = node.children.flatMap((child) => {
      if (child.type === 'text' && child.value) return split(child.value) ?? [child]
      walk(child)
      return [child]
    })
  }
  return () => walk
}

const NO_SOURCES: WebSource[] = []

function MarkdownImpl({ children, sources = NO_SOURCES }: { children: string; sources?: WebSource[] }) {
  const remarkPlugins = useMemo(
    () => (sources.length ? [remarkGfm, remarkCitations(sources)] : [remarkGfm]),
    [sources]
  )
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={[[rehypeHighlight, { detect: true }]]}
        components={{
          pre: ({ node: _node, ...rest }) => <CodeBlock {...rest} />,
          a: ({ node: _node, ...rest }) =>
            'data-cite' in rest ? (
              <a
                {...rest}
                target={rest.href?.startsWith('#') ? undefined : '_blank'}
                rel="noreferrer"
                title={rest.href}
                className="mx-px inline-block -translate-y-[0.35em] rounded-[4px] border border-signal/40 px-[3px] font-mono text-[9.5px] leading-[13px] !text-signal !no-underline transition-colors hover:bg-signal/15"
              />
            ) : (
              <a {...rest} target="_blank" rel="noreferrer" />
            )
        }}
      >
        {children}
      </ReactMarkdown>
    </div>
  )
}

export const Markdown = memo(MarkdownImpl)
