import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'
import net from 'node:net'
import http from 'node:http'
import { buildBwrapArgs, buildExecScriptArgs, DEFAULT_HIDDEN_DIRS, DEFAULT_HIDDEN_FILES, sandboxExec, setSandboxHiddenPaths } from '../src/tools/sandbox.js'

const execFileAsync = promisify(execFile)
const available = process.platform === 'linux' && spawnSync('bwrap', ['--unshare-user', '--ro-bind', '/', '/', '--', 'true']).status === 0

describe.skipIf(!available)('real bwrap process and socket containment', () => {
  let root: string
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'halo-containment-'))
  })
  afterEach(() => {
    setSandboxHiddenPaths(DEFAULT_HIDDEN_DIRS, DEFAULT_HIDDEN_FILES)
    fs.rmSync(root, { recursive: true, force: true })
  })
  const run = (command: string, accessLevel: 'workspace' | 'readonly' = 'workspace') => execFileAsync('bwrap', [
    ...buildBwrapArgs({ workspaceRoot: root, accessLevel }), '--', ...buildExecScriptArgs(root, command),
  ])

  it.each(['workspace', 'readonly'] as const)('denies host proc roots, environment and descriptors (%s)', async (accessLevel) => {
    const args = buildBwrapArgs({ workspaceRoot: root, accessLevel })
    expect(args).toContain('--unshare-user')
    expect(args).not.toContain('--unshare-pid')
    const fd = fs.openSync(path.join(root, 'private'), 'w+')
    try {
      const script = `import os
for suffix in ['root', 'cwd', 'environ', 'fd/${fd}']:
 try:
  os.open('/proc/${process.pid}/' + suffix, os.O_RDONLY)
 except PermissionError:
  continue
 raise RuntimeError('host proc access: ' + suffix)
print('denied')`
      const { stdout } = await execFileAsync('bwrap', [...args, '--', 'python3', '-c', script])
      expect(stdout.trim()).toBe('denied')
    } finally { fs.closeSync(fd) }
  })

  it('masks a real runtime socket even when its parent is a writable mount', async () => {
    const runtime = path.join(root, 'runtime')
    fs.mkdirSync(runtime)
    const socket = path.join(runtime, 'bus')
    const server = net.createServer((client) => client.end())
    await new Promise<void>((resolve) => server.listen(socket, resolve))
    const oldRuntime = process.env.XDG_RUNTIME_DIR
    process.env.XDG_RUNTIME_DIR = runtime
    try {
      const probe = `import socket
s = socket.socket(socket.AF_UNIX)
try:
 s.connect(${JSON.stringify(socket)})
except (FileNotFoundError, PermissionError):
 print('hidden')
else:
 raise RuntimeError('runtime socket visible')`
      const { stdout } = await execFileAsync('bwrap', [...buildBwrapArgs({ workspaceRoot: root, accessLevel: 'workspace' }), '--', 'python3', '-c', probe])
      expect(stdout.trim()).toBe('hidden')
      expect((await run('test ! -S /run/docker.sock && test ! -S /var/run/docker.sock && test ! -S /run/dbus/system_bus_socket; echo $?')).stdout.trim()).toBe('0')
    } finally {
      if (oldRuntime === undefined) delete process.env.XDG_RUNTIME_DIR
      else process.env.XDG_RUNTIME_DIR = oldRuntime
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it.each(['workspace', 'readonly'] as const)('background jobs survive and reach loopback notify context (%s)', async (accessLevel) => {
    let received!: () => void
    let toolReturned = false
    const notice = new Promise<void>((resolve) => { received = resolve })
    const server = http.createServer((req, res) => {
      expect(toolReturned).toBe(true)
      expect(req.headers.authorization).toBe('Bearer test-scoped-token')
      res.end('ok')
      received()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address() as net.AddressInfo
    try {
      const result = await sandboxExec(`nohup sh -c 'sleep 1; curl -fsS -H "Authorization: Bearer $HALO_NOTIFY_TOKEN" "$HALO_NOTIFY_URL"' >/dev/null 2>&1 &`, {
        workspaceRoot: accessLevel === 'readonly' ? '/' : root, accessLevel,
        env: { HALO_NOTIFY_URL: `http://127.0.0.1:${address.port}`, HALO_NOTIFY_TOKEN: 'test-scoped-token' },
      })
      toolReturned = true
      expect(result.stdout).toBe('')
      await Promise.race([notice, new Promise((_, reject) => setTimeout(() => reject(new Error('background job did not report')), 5000).unref())])
    } finally { await new Promise<void>((resolve) => server.close(() => resolve())) }
  })

  it('re-applies hidden directories and files after overlapping writable mounts', async () => {
    const secretDir = path.join(root, 'hidden')
    const secretFile = path.join(root, 'config')
    fs.mkdirSync(secretDir)
    fs.writeFileSync(path.join(secretDir, 'private'), 'private')
    fs.writeFileSync(secretFile, 'private')
    setSandboxHiddenPaths([secretDir], [secretFile], [root])
    const { stdout } = await run('test ! -e hidden/private && test ! -s config && echo masked')
    expect(stdout.trim()).toBe('masked')
  })

  it('keeps default masks when the workspace is HOME', async () => {
    const home = os.homedir() // setup-home.ts owns this disposable HOME
    const privateDir = path.join(home, '.ssh')
    fs.mkdirSync(privateDir, { recursive: true })
    fs.writeFileSync(path.join(privateDir, 'private'), 'private')
    try {
      const { stdout } = await execFileAsync('bwrap', [
        ...buildBwrapArgs({ workspaceRoot: home, accessLevel: 'workspace' }), '--',
        ...buildExecScriptArgs(home, 'test ! -e .ssh/private && test ! -s .gitconfig && echo masked'),
      ])
      expect(stdout.trim()).toBe('masked')
    } finally { fs.rmSync(privateDir, { recursive: true, force: true }) }
  })

  it('keeps ordinary CLI runtimes, DNS configuration and shell process substitution working', async () => {
    const { stdout } = await run('git --version && node --version && python3 --version && npm --version && curl --version && ssh -V 2>&1 && test -s /etc/resolv.conf && cat <(printf process-substitution)')
    expect(stdout).toContain('git version')
    expect(stdout).toContain('OpenSSH')
    expect(stdout).toContain('process-substitution')
  })
})
