import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'

// Exercise the shipped handler, not a copy: all message types share its gate.
const html = readFileSync(new URL('../templates/canvas/self.html', import.meta.url), 'utf8')
const handler = html.slice(html.indexOf("  window.addEventListener('message', (e) => {"), html.indexOf('\n\n  // ── eased global state'))
const origin = 'https://halo.example'

function face() {
  const parent = {}
  const runCode = vi.fn()
  const setTheme = vi.fn()
  let receive!: (event: { source: unknown; origin: string; data: unknown }) => void
  const context = { window: { parent, addEventListener: (_: string, fn: typeof receive) => { receive = fn } }, location: { origin }, runCode, setTheme, lang: 'en' }
  runInNewContext(handler, context)
  return { parent, receive, runCode, setTheme, context }
}

describe('face parent message boundary', () => {
  it.each([
    ['different window, same origin', false, origin],
    ['parent window, different origin', true, 'https://other.example'],
    ['opaque sender', true, 'null'],
  ])('ignores every message type from %s', (_, fromParent, senderOrigin) => {
    const f = face()
    for (const data of [{ haloFace: 'self.intro()' }, { haloFaceTheme: { scheme: 'light' } }, { haloFaceLang: 'zh' }]) {
      f.receive({ source: fromParent ? f.parent : {}, origin: senderOrigin, data })
    }
    expect(f.runCode).not.toHaveBeenCalled()
    expect(f.setTheme).not.toHaveBeenCalled()
    expect(f.context.lang).toBe('en')
  })

  it('keeps parent SHOW, voice, intro, theme and language messages working', () => {
    const f = face()
    const send = (data: unknown) => f.receive({ source: f.parent, origin, data })
    send({ haloFaceTheme: { scheme: 'light' } })
    send({ haloFaceLang: 'zh' })
    for (const code of ['self.say("hello")', 'self.voice("clip.mp3")', 'self.intro()']) send({ haloFace: code })
    expect(f.setTheme).toHaveBeenCalledWith({ scheme: 'light' })
    expect(f.context.lang).toBe('zh')
    expect(f.runCode.mock.calls.flat()).toEqual(['self.say("hello")', 'self.voice("clip.mp3")', 'self.intro()'])
  })
})
