'use client'

import { useState } from 'react'
import type { ExtraProps } from 'react-markdown'
import { Copy, Check } from 'lucide-react'
import { useT } from '@/shared/i18n'

/** A markdown code block + its copy button (chat messages, the Markdown
 *  preview). The button sits outside the scrolling `<pre>` so a long line
 *  scrolled sideways doesn't carry it away (inside, it did); hover-only on a
 *  mouse, always shown on touch. The wrapper has no padding or border, so the
 *  `<pre>`'s prose margins collapse through it and `top-1 right-1` lands
 *  inside the block's border at any margin. Text comes off the hast
 *  `pre > code` node — `children` is already the rendered `<code>`. */
export function CopyablePre({ node, children }: React.ComponentProps<'pre'> & ExtraProps) {
  const t = useT()
  const [copied, setCopied] = useState(false)
  const code = node?.children[0]
  const text = code?.type === 'element' ? code.children.map((c) => (c.type === 'text' ? c.value : '')).join('').replace(/\n$/, '') : ''
  // The button's own window: the clipboard refuses a document without focus.
  const handleCopy = (e: React.MouseEvent) => {
    e.currentTarget.ownerDocument.defaultView!.navigator.clipboard.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 2000) }).catch(() => {})
  }
  return (
    <div className="relative group">
      <pre className="overflow-x-auto">{children}</pre>
      <button onClick={handleCopy} title={t('common.copyCode')} aria-label={t('common.copyCode')} className="absolute top-1 right-1 rounded bg-[var(--secondary)] p-1 text-[var(--muted-foreground)] opacity-0 group-hover:opacity-100 [@media(hover:none)]:opacity-100 hover:bg-[var(--accent)] transition-opacity">
        {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
      </button>
    </div>
  )
}
