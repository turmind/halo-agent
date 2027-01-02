/**
 * WeChat QR login flow.
 *
 * Usage:
 *   const { qrcodeUrl, sessionKey } = await startLogin()
 *     → show qrcodeUrl to user (render as QR code)
 *   const result = await waitLogin(sessionKey)
 *     → returns { connected, botToken, accountId, baseUrl, userId } on success
 */
import { randomUUID } from 'node:crypto'
import { config } from '../../config.js'
import { t, type Lang } from '../shared/i18n.js'
import { DEFAULT_BOT_TYPE, QR_BASE_URL, fetchQRCode, pollQRStatus } from './api.js'

interface ActiveLogin {
  sessionKey: string
  qrcode: string
  qrcodeUrl: string
  startedAt: number
  currentBaseUrl: string
}

const ACTIVE_TTL_MS = 5 * 60_000
const MAX_QR_REFRESH = 3
const activeLogins = new Map<string, ActiveLogin>()

function isFresh(l: ActiveLogin): boolean {
  return Date.now() - l.startedAt < ACTIVE_TTL_MS
}

function purge(): void {
  for (const [k, v] of activeLogins) {
    if (!isFresh(v)) activeLogins.delete(k)
  }
}

export interface StartLoginResult {
  qrcodeUrl?: string
  message: string
  sessionKey: string
}

export interface WaitLoginResult {
  connected: boolean
  botToken?: string
  accountId?: string
  baseUrl?: string
  userId?: string
  message: string
}

export async function startLogin(opts?: { sessionKey?: string; force?: boolean; lang?: Lang }): Promise<StartLoginResult> {
  const sessionKey = opts?.sessionKey || randomUUID()
  const lang = opts?.lang ?? config.language
  purge()

  const existing = activeLogins.get(sessionKey)
  if (!opts?.force && existing && isFresh(existing)) {
    return { qrcodeUrl: existing.qrcodeUrl, message: t('wechat.login_qr_ready', lang), sessionKey }
  }

  try {
    const qr = await fetchQRCode(QR_BASE_URL, DEFAULT_BOT_TYPE)
    activeLogins.set(sessionKey, {
      sessionKey,
      qrcode: qr.qrcode,
      qrcodeUrl: qr.qrcode_img_content,
      startedAt: Date.now(),
      currentBaseUrl: QR_BASE_URL,
    })
    console.log(`[WeChat] QR generated sessionKey=${sessionKey}`)
    return { qrcodeUrl: qr.qrcode_img_content, message: t('wechat.login_scan', lang), sessionKey }
  } catch (err) {
    console.log(`[WeChat] startLogin error: ${err instanceof Error ? err.message : String(err)}`)
    return { message: t('wechat.login_qr_failed', lang, { error: String(err) }), sessionKey }
  }
}

export async function waitLogin(params: { sessionKey: string; timeoutMs?: number; lang?: Lang }): Promise<WaitLoginResult> {
  const lang = params.lang ?? config.language
  const login = activeLogins.get(params.sessionKey)
  if (!login) return { connected: false, message: t('wechat.login_none', lang) }
  if (!isFresh(login)) {
    activeLogins.delete(params.sessionKey)
    return { connected: false, message: t('wechat.login_qr_expired', lang) }
  }

  const timeoutMs = Math.max(params.timeoutMs ?? 480_000, 1000)
  const deadline = Date.now() + timeoutMs
  let qrRefreshCount = 1

  while (Date.now() < deadline) {
    try {
      const status = await pollQRStatus(login.currentBaseUrl, login.qrcode)

      switch (status.status) {
        case 'wait':
        case 'scaned':
          break
        case 'scaned_but_redirect':
          if (status.redirect_host) {
            login.currentBaseUrl = `https://${status.redirect_host}`
            console.log(`[WeChat] IDC redirect to ${login.currentBaseUrl}`)
          }
          break
        case 'expired':
          qrRefreshCount++
          if (qrRefreshCount > MAX_QR_REFRESH) {
            activeLogins.delete(params.sessionKey)
            return { connected: false, message: t('wechat.login_expired_repeatedly', lang) }
          }
          try {
            const fresh = await fetchQRCode(QR_BASE_URL, DEFAULT_BOT_TYPE)
            login.qrcode = fresh.qrcode
            login.qrcodeUrl = fresh.qrcode_img_content
            login.startedAt = Date.now()
          } catch (err) {
            activeLogins.delete(params.sessionKey)
            return { connected: false, message: t('wechat.login_refresh_failed', lang, { error: String(err) }) }
          }
          break
        case 'confirmed':
          if (!status.ilink_bot_id) {
            activeLogins.delete(params.sessionKey)
            return { connected: false, message: t('wechat.login_no_bot_id', lang) }
          }
          activeLogins.delete(params.sessionKey)
          console.log(`[WeChat] Login confirmed bot_id=${status.ilink_bot_id}`)
          return {
            connected: true,
            botToken: status.bot_token,
            accountId: status.ilink_bot_id,
            baseUrl: status.baseurl,
            userId: status.ilink_user_id,
            message: t('wechat.login_connected', lang),
          }
      }
    } catch (err) {
      console.log(`[WeChat] poll error: ${err instanceof Error ? err.message : String(err)}`)
      activeLogins.delete(params.sessionKey)
      return { connected: false, message: t('wechat.login_failed', lang, { error: String(err) }) }
    }

    await new Promise((r) => setTimeout(r, 1000))
  }

  activeLogins.delete(params.sessionKey)
  return { connected: false, message: t('wechat.login_timeout', lang) }
}

/** Public: get the current QR URL for a sessionKey (for polling-style UI). */
export function getActiveQrUrl(sessionKey: string): string | null {
  const login = activeLogins.get(sessionKey)
  return login && isFresh(login) ? login.qrcodeUrl : null
}
