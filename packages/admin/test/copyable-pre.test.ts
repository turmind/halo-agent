import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import ReactMarkdown from 'react-markdown'
import { CopyablePre } from '../src/shared/components/copyable-pre'

/**
 * Contract: CopyablePre (chat + Markdown preview code blocks) copies the
 * block's source without the trailing newline, shows a check for 2 s, keeps
 * the button beside (not inside) the scrolling <pre>, and swallows a
 * clipboard rejection.
 */

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
let writeText: ReturnType<typeof vi.fn>

function render(md: string) {
  act(() => { root.render(createElement(ReactMarkdown, { components: { pre: CopyablePre } }, md)) })
}

const button = () => host.querySelector('div.group > button') as HTMLButtonElement

beforeEach(() => {
  vi.useFakeTimers()
  writeText = vi.fn(() => Promise.resolve())
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.useRealTimers()
})

describe('CopyablePre', () => {
  it('copies the code without its trailing newline and flips to a check for 2 s', async () => {
    render('```ts\nconst a = 1\nconst b = 2\n```')
    expect(host.querySelector('pre button')).toBeNull()
    expect(button().getAttribute('aria-label')).toBe('common.copyCode')
    expect(button().title).toBe('common.copyCode')
    const icon = () => button().querySelector('svg')!.getAttribute('class')
    expect(icon()).toContain('lucide-copy')

    await act(async () => { button().click() })
    expect(writeText).toHaveBeenCalledWith('const a = 1\nconst b = 2')
    expect(icon()).toContain('lucide-check')

    act(() => { vi.advanceTimersByTime(2000) })
    expect(icon()).toContain('lucide-copy')
  })

  it('swallows a clipboard rejection and stays on the copy icon', async () => {
    writeText.mockReturnValue(Promise.reject(new Error('denied')))
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    render('```\nx\n```')
    await act(async () => { button().click() })
    await act(async () => { await Promise.resolve() })
    process.off('unhandledRejection', unhandled)
    expect(writeText).toHaveBeenCalledWith('x')
    expect(button().querySelector('svg')!.getAttribute('class')).toContain('lucide-copy')
    expect(unhandled).not.toHaveBeenCalled()
  })
})
