import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

/**
 * Contract: in the three-column layout the terminal list is a row of tabs on
 * top of the terminal, otherwise the right sidebar. Switching layouts keeps
 * the host node the xterm containers were appended to by hand — a remount
 * would leave the terminals blank.
 *
 * xterm, its fit addon and ResizeObserver are faked (jsdom has no layout);
 * `wsClient.send` is spied, so no socket is opened.
 */

vi.mock('@xterm/xterm/css/xterm.css', () => ({}))

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    options: Record<string, unknown> = {}
    cols = 80
    rows = 24
    loadAddon() {}
    open(el: HTMLElement) { el.dataset.xterm = '' }
    onData() { return { dispose() {} } }
    attachCustomKeyEventHandler() {}
    write() {}
    focus() {}
    dispose() {}
  },
}))

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class { fit() {} },
}))

import { TerminalPanel } from '../src/features/terminal/terminal-panel'
import { wsClient } from '../src/shared/ws-client'
import { useEditorStore } from '../src/shared/stores/editor-store'
import { useProjectStore } from '../src/shared/stores/project-store'

let container: HTMLDivElement
let root: Root
let sent: Array<{ type: string; [k: string]: unknown }>

const tabs = () => [...container.querySelectorAll<HTMLElement>('[data-ui="terminal-tabs"] [role="tab"]')]
const selected = () => tabs().map((el) => el.getAttribute('aria-selected') === 'true')
const closeButtons = () => [...container.querySelectorAll<HTMLElement>('[data-ui="terminal-tabs"] button[aria-label="terminal.list.close"]')]
const xterms = () => [...container.querySelectorAll<HTMLElement>('[data-xterm]')]
const sidebar = () => container.querySelector('[data-ui="side"]')
const setLayout = (layout: 'rows' | 'columns') => act(() => useEditorStore.getState().setExplorerLayout(layout))

beforeEach(() => {
  localStorage.clear()
  sent = []
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  })
  vi.spyOn(wsClient, 'send').mockImplementation((m) => { sent.push(m as { type: string }) })
  useProjectStore.getState().openFolder('/ws')
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => root.render(createElement(TerminalPanel)))
  act(() => { wsClient['emit']('terminal:reattached', { terminals: [{ id: 'a', name: 'one' }, { id: 'b', name: 'two' }] }) })
  setLayout('columns')
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  setLayout('rows')
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('terminal tab strip', () => {
  it('a tab switches, its ✕ closes only that terminal, + starts one', () => {
    expect(tabs().map((el) => el.textContent)).toEqual(['one', 'two'])
    expect(selected()).toEqual([true, false])
    act(() => tabs()[1].click())
    expect(selected()).toEqual([false, true])
    expect(xterms().map((el) => el.style.display)).toEqual(['none', 'block'])

    act(() => closeButtons()[0].click())
    expect(sent.filter((m) => m.type === 'terminal:close')).toEqual([{ type: 'terminal:close', terminalId: 'a' }])
    expect(tabs().map((el) => el.textContent)).toEqual(['two'])
    expect(selected()).toEqual([true])
    // The last terminal can't be closed.
    expect(closeButtons()).toHaveLength(0)

    act(() => container.querySelector<HTMLElement>('button[aria-label="terminal.list.new"]')!.click())
    expect(sent.filter((m) => m.type === 'terminal:start')).toHaveLength(1)
    expect(selected()).toEqual([false, true])
  })

  it('a layout switch swaps tabs and sidebar around the same xterm nodes', () => {
    const before = xterms()
    const host = before[0].parentElement
    expect(before).toHaveLength(2)
    expect(sidebar()).toBeNull()

    setLayout('rows')
    expect(tabs()).toHaveLength(0)
    expect(sidebar()!.textContent).toContain('two')
    setLayout('columns')
    expect(tabs()).toHaveLength(2)
    expect(sidebar()).toBeNull()

    expect(xterms()).toEqual(before)
    expect(xterms()[0].parentElement).toBe(host)
    expect(host!.isConnected).toBe(true)
  })
})
