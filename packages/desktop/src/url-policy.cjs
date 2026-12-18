// URL policy for the main window: which URLs count as the local admin, and
// which a clicked link may hand to the OS. Pure (no electron import) so
// test/url-policy.test.cjs can run it under plain `node --test`.

// Schemes shell.openExternal may receive from page content (a clicked link,
// window.open): web pages and mail. Anything else (file:, smb:, search-ms:,
// ms-*:, custom app handlers) can launch a program or mount a share.
const EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:'])

function parseUrl(url) {
  try { return new URL(url) } catch { return null }
}

// Exactly the local server's origin (http, 127.0.0.1 or localhost, our port).
// Parsed, not prefix-matched: `http://127.0.0.1:9527@other.host/` starts with
// the local prefix, but its host is other.host. Userinfo is refused outright;
// so is blob: (its origin is the inner URL's, but it is not a server page).
function isLocalUrl(url, port) {
  const u = parseUrl(url)
  if (!u || u.protocol !== 'http:' || u.username || u.password) return false
  return u.origin === new URL(`http://127.0.0.1:${port}`).origin || u.origin === new URL(`http://localhost:${port}`).origin
}

function canOpenExternally(url) {
  const u = parseUrl(url)
  return !!u && EXTERNAL_PROTOCOLS.has(u.protocol)
}

// An IPC sender (Electron WebFrameMain) the privileged bridges answer: a top
// frame showing the local admin. A null frame (navigated away / destroyed) or
// a sub-frame never qualifies.
function isLocalFrame(frame, port) {
  return !!frame && !frame.parent && isLocalUrl(frame.url, port)
}

module.exports = { isLocalUrl, canOpenExternally, isLocalFrame }
