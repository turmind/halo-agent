import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createGitRoutes } from '../src/routes/git.js'

/**
 * Contract: every READ endpoint in routes/git.ts is gated on `isRepoRoot()`.
 *
 * git resolves `.git` by walking UP the tree, so a workspace nested inside an
 * ancestor repo (dotfiles `$HOME`, monorepo subdir) reports that ancestor's
 * data unless the route gates on it. `/git/ignored` shipped without the gate
 * and leaked the ancestor's ignored paths (incl. `.env` / `credentials.json`
 * names); `/git/diff` leaked the ancestor's file *contents*. The guard is a
 * design promise (INDEX.md, Source Control) — pin it per route so a new read
 * endpoint that forgets it fails here instead of in production.
 *
 * core/test/git-manager.test.ts covers isRepoRoot itself; this covers the
 * routes' use of it and the exact response shapes the admin reads.
 */

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  })
}

describe('git routes: isRepoRoot gate on read endpoints', () => {
  let ancestor: string
  let nested: string
  const app = createGitRoutes()

  const get = async (route: string, projectId: string) => {
    const res = await app.request(`${route}${route.includes('?') ? '&' : '?'}projectId=${encodeURIComponent(projectId)}`)
    return { status: res.status, body: (await res.json()) as Record<string, unknown> }
  }

  beforeAll(() => {
    ancestor = fs.mkdtempSync(path.join(os.tmpdir(), 'halo-git-routes-'))
    git(ancestor, 'init')
    // Secret-ish content in the ancestor: the leak under test.
    fs.writeFileSync(path.join(ancestor, '.gitignore'), 'secrets.env\n')
    fs.writeFileSync(path.join(ancestor, 'secrets.env'), 'TOKEN=leaked')
    fs.writeFileSync(path.join(ancestor, 'tracked.txt'), 'ancestor content')
    git(ancestor, 'add', '-A')
    git(ancestor, 'commit', '-m', 'ancestor commit')
    git(ancestor, 'remote', 'add', 'origin', 'https://github.com/ancestor-org/private-repo.git')

    nested = path.join(ancestor, 'sub', 'workspace')
    fs.mkdirSync(nested, { recursive: true })
  })

  afterAll(() => {
    fs.rmSync(ancestor, { recursive: true, force: true })
  })

  it('/git/ignored reports isRepo:false with an empty (never undefined) list', async () => {
    const { status, body } = await get('/git/ignored', nested)
    expect(status).toBe(200)
    expect(body.isRepo).toBe(false)
    // The explorer reads `ign.ignored` unconditionally — must be present.
    expect(body.ignored).toEqual([])
  })

  it('/git/status reports isRepo:false (the already-correct reference shape)', async () => {
    const { body } = await get('/git/status', nested)
    expect(body.isRepo).toBe(false)
    expect(body.files).toBeUndefined()
  })

  it('/git/log leaks no ancestor commits', async () => {
    const { body } = await get('/git/log', nested)
    expect(body.commits).toEqual([])
  })

  it('/git/commit-files leaks no ancestor commit contents', async () => {
    const hash = git(ancestor, 'rev-parse', 'HEAD').trim()
    const { body } = await get(`/git/commit-files?hash=${hash}`, nested)
    expect(body.files).toEqual([])
  })

  it('/git/diff leaks no ancestor file contents', async () => {
    const { body } = await get('/git/diff?path=tracked.txt&staged=0', nested)
    expect(body.original).toBe('')
    expect(body.modified).toBe('')
  })

  it('/git/remotes leaks no ancestor remote URL', async () => {
    const { body } = await get('/git/remotes', nested)
    expect(body.remotes).toEqual([])
  })

  it('/git/remote/protocol leaks no ancestor remote URL', async () => {
    const { body } = await get('/git/remote/protocol', nested)
    expect(body.url).toBe('')
    expect(body.protocol).toBe('other')
  })

  it.each(['--output=target', '--ext-diff', '-o', 'HEAD:file', 'HEAD --all'])('rejects option-like or non-ref revisions: %s', async (revision) => {
    const hash = encodeURIComponent(revision)
    for (const route of [`/git/commit-files?hash=${hash}`, `/git/diff?path=tracked.txt&commit=${hash}`]) {
      const { status, body } = await get(route, ancestor)
      expect(status).toBe(400)
      expect(body).toEqual({ error: 'Invalid git revision' })
    }
    expect(fs.existsSync(path.join(ancestor, 'target'))).toBe(false)
  })

  it('a real repo root still gets its own data through every read endpoint', async () => {
    // Same assertions from the ancestor root itself — proves the gate rejects
    // only nesting, not the happy path.
    expect((await get('/git/status', ancestor)).body.isRepo).toBe(true)
    expect((await get('/git/ignored', ancestor)).body.ignored).toEqual(['secrets.env'])
    expect((await get('/git/log', ancestor)).body.commits).toHaveLength(1)
    expect((await get('/git/diff?path=tracked.txt&staged=0', ancestor)).body.original).toBe('ancestor content')
    expect((await get('/git/remotes', ancestor)).body.remotes).toHaveLength(1)
    expect((await get('/git/remote/protocol', ancestor)).body.protocol).toBe('https')
  })

  it('/git/init still works from a nested folder — it must NOT get the gate', async () => {
    // Load-bearing counterpart to the reads above, and the one case the guard
    // must never grow to cover: gating /git/init would make "Initialize
    // Repository" a dead button for exactly the folders that need it (see
    // getGitForRead's JSDoc and git-manager.ts init()).
    const target = path.join(ancestor, 'sub', 'init-me')
    fs.mkdirSync(target, { recursive: true })
    const res = await app.request('/git/init', {
      method: 'POST',
      body: JSON.stringify({ projectId: target }),
    })
    expect(res.status).toBe(200)
    expect((await res.json()) as Record<string, unknown>).toEqual({ ok: true })
    // Its OWN repo, not the ancestor's.
    expect(fs.realpathSync(git(target, 'rev-parse', '--show-toplevel').trim())).toBe(fs.realpathSync(target))
    // Reads flip on now that it is a root.
    expect((await get('/git/status', target)).body.isRepo).toBe(true)
    // And nothing landed in the ancestor's history.
    expect((await get('/git/log', ancestor)).body.commits).toHaveLength(1)
  })
})

describe('git routes: isRepoRoot gate on write endpoints', () => {
  // Counterpart to the read gate above: run from a nested workspace, the write
  // commands used to operate on the ANCESTOR repo — stage into its index,
  // commit onto its HEAD, push its commits, rewrite its origin URL. Pin the
  // guard per endpoint (409 + the file's `{ error }` shape) and prove the
  // ancestor repo is left untouched. `/git/init` stays ungated (covered above).
  let ancestor: string
  let nested: string
  const app = createGitRoutes()

  const post = async (route: string, body: Record<string, unknown>) => {
    const res = await app.request(route, { method: 'POST', body: JSON.stringify(body) })
    return { status: res.status, body: (await res.json()) as Record<string, unknown> }
  }

  beforeAll(() => {
    ancestor = fs.mkdtempSync(path.join(os.tmpdir(), 'halo-git-writes-'))
    git(ancestor, 'init')
    fs.writeFileSync(path.join(ancestor, 'tracked.txt'), 'ancestor content')
    git(ancestor, 'add', '-A')
    git(ancestor, 'commit', '-m', 'ancestor commit')
    git(ancestor, 'remote', 'add', 'origin', 'https://github.com/ancestor-org/private-repo.git')

    nested = path.join(ancestor, 'sub', 'workspace')
    fs.mkdirSync(nested, { recursive: true })
    fs.writeFileSync(path.join(nested, 'file.txt'), 'nested content')
  })

  afterAll(() => {
    fs.rmSync(ancestor, { recursive: true, force: true })
  })

  it('every write endpoint rejects a nested workspace with 409 { error }', async () => {
    const attempts: Array<[string, Record<string, unknown>]> = [
      ['/git/stage', { projectId: nested, paths: ['file.txt'] }],
      ['/git/unstage', { projectId: nested, paths: ['file.txt'] }],
      ['/git/commit', { projectId: nested, message: 'nope' }],
      ['/git/push', { projectId: nested }],
      ['/git/pull', { projectId: nested }],
      ['/git/remote', { projectId: nested, name: 'evil', url: 'https://github.com/evil/hijack.git' }],
      ['/git/remote/protocol', { projectId: nested, to: 'ssh' }],
    ]
    for (const [route, body] of attempts) {
      const { status, body: json } = await post(route, body)
      expect(status, route).toBe(409)
      expect(json.error, route).toBe('Not a git repository root')
    }
  })

  it('the rejected writes left the ancestor repo untouched', async () => {
    // Nothing staged into its index, history still one commit, remotes intact.
    expect(git(ancestor, 'diff', '--cached', '--name-only').trim()).toBe('')
    expect(git(ancestor, 'rev-list', '--count', 'HEAD').trim()).toBe('1')
    expect(git(ancestor, 'remote').trim()).toBe('origin')
    expect(git(ancestor, 'remote', 'get-url', 'origin').trim()).toBe(
      'https://github.com/ancestor-org/private-repo.git',
    )
  })

  it('a repo-root workspace still passes every gated write', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'halo-git-root-'))
    try {
      git(root, 'init')
      // The route's simple-git children don't get the helper's env identity.
      git(root, 'config', 'user.email', 'test@example.com')
      git(root, 'config', 'user.name', 'test')
      fs.writeFileSync(path.join(root, 'a.txt'), 'v1')
      git(root, 'add', '-A')
      git(root, 'commit', '-m', 'init')
      fs.writeFileSync(path.join(root, 'a.txt'), 'v2')

      expect((await post('/git/stage', { projectId: root, paths: ['a.txt'] })).body).toEqual({ ok: true })
      expect((await post('/git/unstage', { projectId: root, paths: ['a.txt'] })).body).toEqual({ ok: true })
      await post('/git/stage', { projectId: root, paths: ['a.txt'] })
      const commit = await post('/git/commit', { projectId: root, message: 'second' })
      expect(commit.status).toBe(200)
      expect(commit.body.ok).toBe(true)
      expect(git(root, 'rev-list', '--count', 'HEAD').trim()).toBe('2')

      expect((await post('/git/remote', { projectId: root, url: 'https://github.com/me/mine.git' })).body).toEqual({ ok: true })
      const proto = await post('/git/remote/protocol', { projectId: root, to: 'ssh' })
      expect(proto.status).toBe(200)
      expect(proto.body.url).toBe('git@github.com:me/mine.git')
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('git routes: a plain non-repo folder (not nested in any repo)', () => {
  // The highest regression risk of the guard change: the ordinary first-run
  // workspace. It must read as isRepo:false (gate ② empty state, no 500) and
  // still be initializable.
  let plain: string
  const app = createGitRoutes()

  const get = async (route: string, projectId: string) => {
    const res = await app.request(`${route}?projectId=${encodeURIComponent(projectId)}`)
    return { status: res.status, body: (await res.json()) as Record<string, unknown> }
  }

  beforeAll(() => {
    // mkdtemp directly under the OS tmpdir, so there is no ancestor repo at all.
    plain = fs.mkdtempSync(path.join(os.tmpdir(), 'halo-git-plain-'))
    fs.writeFileSync(path.join(plain, 'file.txt'), 'hello')
  })

  afterAll(() => {
    fs.rmSync(plain, { recursive: true, force: true })
  })

  it('reads report isRepo:false / empty instead of erroring', async () => {
    const status = await get('/git/status', plain)
    expect(status.status).toBe(200)
    expect(status.body.isRepo).toBe(false)
    expect((await get('/git/ignored', plain)).body.ignored).toEqual([])
    expect((await get('/git/log', plain)).body.commits).toEqual([])
  })

  it('/git/init turns it into a repo and the reads follow', async () => {
    const res = await app.request('/git/init', {
      method: 'POST',
      body: JSON.stringify({ projectId: plain }),
    })
    expect(res.status).toBe(200)
    expect((await get('/git/status', plain)).body.isRepo).toBe(true)
    const { body } = await get('/git/log', plain)
    expect(body.commits).toHaveLength(1)
    expect((body.commits as Array<{ message: string }>)[0]!.message).toBe('Initial commit')
  })
})
