import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import YAML from 'yaml'
import {
  addPlaybookItem, updatePlaybook, removePlaybookItem, readPlaybook, listPlaybooks, formatPlaybook, renderPlaybookIndex, PLAYBOOK_WARN_BYTES,
} from '../src/agents/playbook-store.js'

/** `<ws>/.halo/playbooks/<name>.yaml` — the format behind `halo playbook`. */

let ws: string
beforeEach(() => { ws = mkdtempSync(join(tmpdir(), 'halo-playbook-')) })
afterEach(() => { rmSync(ws, { recursive: true, force: true }) })

const fileOf = (name: string) => join(ws, '.halo', 'playbooks', `${name}.yaml`)

describe('playbook-store', () => {
  it('creating needs --when; later adds append; the file is name / when / items / updated', () => {
    expect(() => addPlaybookItem(ws, 'deploy', 'check disk')).toThrow(/needs --when/)
    const now = new Date('2026-01-01T00:00:00.000Z')
    expect(addPlaybookItem(ws, 'deploy', 'check disk', 'before a release', now)).toMatchObject({ created: true, count: 1 })
    const second = addPlaybookItem(ws, 'deploy', 'tail the log', undefined, now)
    expect(second).toMatchObject({ created: false, count: 2 })
    const text = readFileSync(fileOf('deploy'), 'utf-8')
    expect(second.bytes).toBe(Buffer.byteLength(text))
    expect(YAML.parse(text)).toEqual({ name: 'deploy', when: 'before a release', items: ['check disk', 'tail the log'], updated: now.toISOString() })
  })

  it('names are letters, digits, _ and - (Unicode letters included)', () => {
    expect(() => addPlaybookItem(ws, '发布_流程-1', 'x', 'w')).not.toThrow()
    for (const bad of ['a/b', '..', 'a b', '']) expect(() => addPlaybookItem(ws, bad, 'x', 'w')).toThrow(/invalid playbook name/)
  })

  it('an item is one non-empty line', () => {
    expect(() => addPlaybookItem(ws, 'p', 'two\nlines', 'w')).toThrow(/one line/)
    expect(() => addPlaybookItem(ws, 'p', '  ', 'w')).toThrow(/cannot be empty/)
  })

  it('update rewrites an item in place and / or the when; remove shifts the rest up', () => {
    for (const i of ['a', 'b', 'c']) addPlaybookItem(ws, 'p', i, 'w')
    updatePlaybook(ws, 'p', { item: { n: 2, text: 'B' }, when: 'W' })
    expect(readPlaybook(ws, 'p')).toMatchObject({ when: 'W', items: ['a', 'B', 'c'] })
    removePlaybookItem(ws, 'p', 1)
    expect(readPlaybook(ws, 'p').items).toEqual(['B', 'c'])
    expect(() => updatePlaybook(ws, 'p', { item: { n: 3, text: 'x' } })).toThrow(/no item 3 in "p" \(it has 2\)/)
    expect(() => removePlaybookItem(ws, 'p', 0)).toThrow(/no item 0/)
    expect(() => updatePlaybook(ws, 'p', { when: ' ' })).toThrow(/when cannot be empty/)
    expect(() => readPlaybook(ws, 'missing')).toThrow(/no playbook "missing"/)
  })

  it('list returns the readable ones by name and reports the rest', () => {
    addPlaybookItem(ws, 'b', 'x', 'w')
    addPlaybookItem(ws, 'a', 'x', 'w')
    mkdirSync(join(ws, '.halo', 'playbooks'), { recursive: true })
    writeFileSync(fileOf('broken'), 'items: [x]\n')
    const out = listPlaybooks(ws)
    expect(out.playbooks.map((p) => p.name)).toEqual(['a', 'b'])
    expect(out.unreadable).toEqual([{ file: 'broken.yaml', reason: 'missing when' }])
    expect(() => readPlaybook(ws, 'broken')).toThrow(/unreadable: missing when/)
  })

  it('show text is the header pair plus numbered items', () => {
    addPlaybookItem(ws, 'p', 'first', 'on call')
    addPlaybookItem(ws, 'p', 'second')
    expect(formatPlaybook(readPlaybook(ws, 'p'))).toBe('Playbook: p\nWhen: on call\n1. first\n2. second')
  })

  it('the size threshold stays under halo notify’s 8192-byte cap', () => {
    expect(PLAYBOOK_WARN_BYTES).toBeLessThan(8192)
  })

  it('the index is a header plus `name — when` per playbook, when on one line and capped; null without any', () => {
    expect(renderPlaybookIndex([])).toBeNull()
    addPlaybookItem(ws, 'a', 'secret item', 'on\ncall')
    addPlaybookItem(ws, 'b', 'x', 'w'.repeat(300))
    const lines = renderPlaybookIndex(listPlaybooks(ws).playbooks)!.split('\n')
    expect(lines[0]).toMatch(/^\[Playbooks: 2 in this workspace, .*halo playbook show <name>.*\]$/)
    expect(lines.slice(1)).toEqual(['- a — when: on call', `- b — when: ${'w'.repeat(200)}…`])
  })

  it('the index stays within 4 KB and counts what it leaves out', () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ name: `book-${i}`, when: '场合'.repeat(40), items: [] }))
    const text = renderPlaybookIndex(many)!
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(4096)
    const lines = text.split('\n')
    const listed = lines.filter((l) => l.startsWith('- ')).length
    expect(listed).toBeGreaterThan(5)
    expect(lines[lines.length - 1]).toBe(`… ${60 - listed} more — \`halo playbook list\``)
  })
})
