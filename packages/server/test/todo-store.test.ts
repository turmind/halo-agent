import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import YAML from 'yaml'
import {
  rootSessionId, todoDirName, todoDir, readTodos, addTodo, updateTodo, removeTodo, removeTodoDir, renderTodoReminder,
} from '../src/agents/todo-store.js'

/**
 * The `halo todo` file format — `<ws>/.halo/todo/<root>/<n>.yaml`, one item per
 * file. Written by the CLI, read by SessionManager's turn reminder; this pins
 * the shared module both sides use.
 */

let ws: string
beforeEach(() => { ws = mkdtempSync(join(tmpdir(), 'halo-todo-')) })
afterEach(() => { rmSync(ws, { recursive: true, force: true }) })

const dirOf = (id: string) => join(ws, '.halo', 'todo', id)

describe('paths', () => {
  it('a sub-session resolves to its root', () => {
    expect(rootSessionId('r>a>b')).toBe('r')
    expect(rootSessionId('r')).toBe('r')
    expect(todoDir(ws, 'r>a')).toBe(dirOf('r'))
  })

  it('Windows folder names swap `:` for `+`; elsewhere the id is kept', () => {
    expect(todoDirName('slack:C1:T2', 'win32')).toBe('slack+C1+T2')
    expect(todoDirName('slack:C1:T2', 'linux')).toBe('slack:C1:T2')
  })

  it('rejects an id that is not one path segment', () => {
    for (const bad of ['', '..', '.', 'a/b', 'a\\b']) expect(() => todoDir(ws, bad)).toThrow(/invalid session id/)
  })
})

describe('read / write', () => {
  it('add numbers from the highest + 1, writes created + the full writer id, fixed key order', () => {
    const now = new Date('2026-01-02T03:04:05.000Z')
    const a = addTodo(ws, 'r>kid', { when: 'next wake', title: 'check build', note: 'see log' }, now)
    expect(a.id).toBe(1)
    const text = readFileSync(join(dirOf('r'), '1.yaml'), 'utf-8')
    expect(Object.keys(YAML.parse(text))).toEqual(['when', 'title', 'note', 'created', 'by'])
    expect(YAML.parse(text)).toMatchObject({ created: now.toISOString(), by: 'r>kid' })

    addTodo(ws, 'r', { when: 'w', title: 't2' })
    removeTodo(ws, 'r', 1)
    // Removing renumbers nothing; the next one takes max + 1.
    expect(addTodo(ws, 'r', { when: 'w', title: 't3' }).id).toBe(3)
    expect(readTodos(ws, 'r').items.map((i) => i.id)).toEqual([2, 3])
  })

  it('a missing folder is an empty list', () => {
    expect(readTodos(ws, 'nobody')).toEqual({ items: [], unreadable: [] })
  })

  it('add rejects a missing when / title and an unparseable due', () => {
    expect(() => addTodo(ws, 'r', { when: ' ', title: 't' })).toThrow(/missing when/)
    expect(() => addTodo(ws, 'r', { when: 'w', title: '' })).toThrow(/missing title/)
    expect(() => addTodo(ws, 'r', { when: 'w', title: 't', due: 'soonish' })).toThrow(/due must be a date/)
  })

  it('a written due is a plain date or an ISO time with its offset — never a zone-less time', () => {
    for (const ok of ['2026-12-20', '2026-12-20T09:00+08:00', '2026-12-20T09:00:30Z', '2026-12-20T09:00:30.5-0500']) {
      expect(() => addTodo(ws, 'r', { when: 'w', title: 't', due: ok })).not.toThrow()
    }
    for (const bad of ['2026-12-20T09:00', '2026-12-20 09:00+08:00', 'Dec 20 2026']) {
      expect(() => addTodo(ws, 'r', { when: 'w', title: 't', due: bad })).toThrow(/with its offset/)
    }
    addTodo(ws, 'r2', { when: 'w', title: 't' })
    expect(() => updateTodo(ws, 'r2', 1, { due: '2026-12-20T09:00' })).toThrow(/with its offset/)
    // A hand-edited file is only held to Date.parse: still read.
    writeFileSync(join(dirOf('r2'), '2.yaml'), 'when: w\ntitle: hand\ndue: 2026-12-20T09:00\n')
    expect(readTodos(ws, 'r2').items.map((i) => i.title)).toEqual(['t', 'hand'])
  })

  it('update changes only the given fields, clears note / due on "", keeps created, stamps updated', () => {
    const created = new Date('2026-01-01T00:00:00.000Z')
    addTodo(ws, 'r', { when: 'w', title: 't', note: 'n', due: '2026-02-01' }, created)
    const later = new Date('2026-01-05T00:00:00.000Z')
    const it2 = updateTodo(ws, 'r', 1, { title: 'T', note: '', due: '' }, later)
    expect(it2).toMatchObject({ when: 'w', title: 'T', created: created.toISOString(), updated: later.toISOString() })
    expect(it2.note).toBeUndefined()
    expect(it2.due).toBeUndefined()
    expect(readTodos(ws, 'r').items[0]).toMatchObject({ title: 'T', created: created.toISOString() })
    expect(() => updateTodo(ws, 'r', 9, { title: 'x' })).toThrow(/no todo #9/)
    expect(() => removeTodo(ws, 'r', 9)).toThrow(/no todo #9/)
  })

  it('a bad file is reported unreadable, the rest still read', () => {
    addTodo(ws, 'r', { when: 'w', title: 'good' })
    const dir = dirOf('r')
    writeFileSync(join(dir, '2.yaml'), 'when: [unclosed')
    writeFileSync(join(dir, '3.yaml'), 'title: no when\n')
    writeFileSync(join(dir, '4.yaml'), 'when: w\ntitle: t\ndue: someday\n')
    writeFileSync(join(dir, '5.yaml'), 'when: w\ntitle: 42\n')
    writeFileSync(join(dir, 'notes.yaml'), 'when: w\ntitle: t\n')
    writeFileSync(join(dir, 'README.md'), 'ignored')
    const list = readTodos(ws, 'r')
    expect(list.items.map((i) => i.title)).toEqual(['good'])
    expect(list.unreadable.map((u) => u.file)).toEqual(['2.yaml', '3.yaml', '4.yaml', '5.yaml', 'notes.yaml'])
    expect(list.unreadable.find((u) => u.file === '3.yaml')!.reason).toBe('missing when')
  })

  it('removeTodoDir takes the whole root folder and never throws', () => {
    addTodo(ws, 'r', { when: 'w', title: 't' })
    removeTodoDir(ws, 'r')
    expect(existsSync(dirOf('r'))).toBe(false)
    expect(() => removeTodoDir(ws, 'r')).not.toThrow()
    expect(() => removeTodoDir(ws, '..')).not.toThrow()
  })
})

describe('renderTodoReminder', () => {
  const now = Date.parse('2026-03-01T12:00:00Z')

  it('null for an empty list', () => {
    expect(renderTodoReminder({ items: [], unreadable: [] }, now)).toBeNull()
  })

  it('lists only due items (none, or reached), one line each, note left out', () => {
    addTodo(ws, 'r', { when: 'any wake', title: 'no due', note: 'long\nnote' })
    addTodo(ws, 'r', { when: 'after\nlunch', title: 'past due', due: '2026-03-01T11:00:00Z' })
    addTodo(ws, 'r', { when: 'later', title: 'future', due: '2026-03-02' })
    const r = renderTodoReminder(readTodos(ws, 'r'), now)!
    expect(r.full).toBe([
      "[Todo: 2 items in this session's list — `halo todo list` for notes, `halo todo done <id>` once done or no longer relevant]",
      '- #2 past due — when: after lunch (due 2026-03-01T11:00:00Z)',
      '- #1 no due — when: any wake',
    ].join('\n'))
    expect(r.unchanged).toBe('[Todo: 2 items, unchanged]')
  })

  it('only future items → null', () => {
    addTodo(ws, 'r', { when: 'later', title: 'future', due: '2026-03-02' })
    expect(renderTodoReminder(readTodos(ws, 'r'), now)).toBeNull()
  })

  it('caps at 10 listed, counts the rest, names unreadable files; the longest-untouched 3 of the rest apart', () => {
    const at = (h: number) => new Date(Date.parse('2026-02-01T00:00:00Z') + h * 3_600_000)
    for (let i = 1; i <= 15; i++) addTodo(ws, 'r', { when: 'w', title: `t${i}` }, at(i))
    writeFileSync(join(dirOf('r'), '99.yaml'), '- a list')
    const r = renderTodoReminder(readTodos(ws, 'r'), now)!
    const ids = (s: string) => [...s.matchAll(/^- #(\d+) /gm)].map((m) => Number(m[1]))
    const lines = r.full.split('\n')
    expect(lines[0]).toMatch(/^\[Todo: 15 items /)
    expect(ids(r.full)).toEqual([15, 14, 13, 12, 11, 10, 9, 8, 7, 6])
    expect(lines).toContain('- … 5 more')
    expect(lines[lines.length - 1]).toBe('1 file unreadable: 99.yaml')
    expect(ids(r.stale!)).toEqual([1, 2, 3])
    expect(r.stale).toMatch(/^Also on the list, untouched the longest\. First finish what this message asks for/)

    // At 10 or fewer every item is in the main list: nothing apart.
    for (let i = 1; i <= 5; i++) removeTodo(ws, 'r', i)
    const ten = renderTodoReminder(readTodos(ws, 'r'), now)!
    expect(ten.stale).toBeNull()
    expect(ten.full).not.toContain('more')
  })

  it('a reached due comes first, then the most recently touched (an update counts)', () => {
    const at = (h: number) => new Date(Date.parse('2026-02-01T00:00:00Z') + h * 3_600_000)
    addTodo(ws, 'r', { when: 'w', title: 'old' }, at(1))
    addTodo(ws, 'r', { when: 'w', title: 'due later', due: '2026-02-20' }, at(2))
    addTodo(ws, 'r', { when: 'w', title: 'due first', due: '2026-02-10' }, at(3))
    addTodo(ws, 'r', { when: 'w', title: 'new' }, at(4))
    updateTodo(ws, 'r', 1, { note: 'touched' }, at(5))
    const order = [...renderTodoReminder(readTodos(ws, 'r'), now)!.full.matchAll(/^- #(\d+) /gm)].map((m) => Number(m[1]))
    expect(order).toEqual([3, 2, 1, 4])
  })

  it('unreadable files alone still produce a reminder', () => {
    mkdirSync(dirOf('r'), { recursive: true })
    writeFileSync(join(dirOf('r'), '1.yaml'), 'when: [')
    const r = renderTodoReminder(readTodos(ws, 'r'), now)!
    expect(r.full.split('\n')).toEqual([
      "[Todo: 0 items in this session's list — `halo todo list` for notes, `halo todo done <id>` once done or no longer relevant]",
      '1 file unreadable: 1.yaml',
    ])
    expect(readdirSync(dirOf('r'))).toEqual(['1.yaml'])
  })
})
