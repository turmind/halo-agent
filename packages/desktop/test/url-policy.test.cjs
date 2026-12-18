// node --test packages/desktop/test/url-policy.test.cjs
const test = require('node:test')
const assert = require('node:assert/strict')
const { isLocalUrl, canOpenExternally, isLocalFrame } = require('../src/url-policy.cjs')

const PORT = 9527

test('isLocalUrl: exact local origin only', () => {
  for (const url of [
    'http://127.0.0.1:9527',
    'http://127.0.0.1:9527/',
    'http://127.0.0.1:9527/?folder=%2Fhome%2Fu%2Fproj',
    'http://localhost:9527/api/files/view?path=a.html',
    'http://LOCALHOST:9527/x#frag',
  ]) assert.equal(isLocalUrl(url, PORT), true, url)

  for (const url of [
    // userinfo: the old prefix test let these load other.host in-app
    'http://127.0.0.1:9527@other.host/',
    'http://localhost:9527@other.host/x',
    'http://127.0.0.1:9527:pw@other.host/',
    'http://user@127.0.0.1:9527/',
    'http://user:pw@localhost:9527/',
    // prefix look-alikes
    'http://127.0.0.1:95270/',
    'http://127.0.0.1:9527.other.host/',
    'http://localhost:95271/',
    // other port / scheme / host
    'http://127.0.0.1:9528/',
    'https://127.0.0.1:9527/',
    'ws://127.0.0.1:9527/',
    'blob:http://127.0.0.1:9527/0b9c1d2e-0000-4000-8000-000000000000',
    'http://0.0.0.0:9527/',
    'http://[::1]:9527/',
    'https://example.com/',
    'about:blank',
    'not a url',
    '',
  ]) assert.equal(isLocalUrl(url, PORT), false, url)
})

test('canOpenExternally: web and mail only', () => {
  for (const url of [
    'https://github.com/turmind/halo-agent/releases',
    'http://example.com/a?b=c',
    'HTTPS://EXAMPLE.COM/',
    'mailto:someone@example.com',
    'http://127.0.0.1:9527@other.host/',
  ]) assert.equal(canOpenExternally(url), true, url)

  for (const url of [
    'file:///C:/Windows/System32/calc.exe',
    'file://host.example/share/x.exe',
    'smb://host.example/share',
    'search-ms:query=x&crumb=location:\\\\host.example\\share',
    'ms-settings:privacy',
    'x-apple.systempreferences:com.apple.preference.security',
    'javascript:alert(1)',
    'data:text/html,<b>x</b>',
    'blob:http://127.0.0.1:9527/0b9c1d2e-0000-4000-8000-000000000000',
    'vscode://file/etc/hosts',
    'about:blank',
    '\\\\host.example\\share\\x.exe',
    'not a url',
    '',
    undefined,
  ]) assert.equal(canOpenExternally(url), false, String(url))
})

test('isLocalFrame: top frame on the local origin', () => {
  assert.equal(isLocalFrame({ url: 'http://127.0.0.1:9527/?folder=x', parent: null }, PORT), true)
  assert.equal(isLocalFrame({ url: 'http://localhost:9527/', parent: null }, PORT), true)
  assert.equal(isLocalFrame(null, PORT), false)
  assert.equal(isLocalFrame(undefined, PORT), false)
  assert.equal(isLocalFrame({ url: 'http://127.0.0.1:9527/', parent: {} }, PORT), false)
  assert.equal(isLocalFrame({ url: 'http://127.0.0.1:9527@other.host/', parent: null }, PORT), false)
  assert.equal(isLocalFrame({ url: 'https://other.host/', parent: null }, PORT), false)
  assert.equal(isLocalFrame({ url: 'about:blank', parent: null }, PORT), false)
  assert.equal(isLocalFrame({ url: '', parent: null }, PORT), false)
})
