import { describe, it, expect, vi, afterEach } from 'vitest'
import { downloadFile, isSlackFileUrl } from '../src/channels/slack/api.js'

/**
 * Inbound Slack files: the bot token rides only to Slack's own file host. A
 * remote file's url_private is the app-supplied external_url (Slack docs:
 * never send Slack credentials there).
 */
describe('slack downloadFile host check', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('isSlackFileUrl: https + exact files.slack.com only', () => {
    expect(isSlackFileUrl('https://files.slack.com/files-pri/T1-F1/download/a.png')).toBe(true)
    expect(isSlackFileUrl('https://FILES.SLACK.COM/files-pri/T1-F1/a.png')).toBe(true)
    for (const u of [
      'http://files.slack.com/files-pri/T1-F1/a.png',
      'https://files.slack.com.example.com/a.png',
      'https://example.com/files.slack.com/a.png',
      'https://docs.google.com/file/d/x',
      'https://evil.example/?h=files.slack.com',
      'not a url',
    ]) expect(isSlackFileUrl(u)).toBe(false)
  })

  it('a Slack-hosted file is fetched with the bearer token', async () => {
    const fetchMock = vi.fn(async () => new Response('bytes'))
    vi.stubGlobal('fetch', fetchMock)
    const buf = await downloadFile('xoxb-t', 'https://files.slack.com/files-pri/T1-F1/download/a.txt')
    expect(buf.toString()).toBe('bytes')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]).toEqual(['https://files.slack.com/files-pri/T1-F1/download/a.txt', { headers: { Authorization: 'Bearer xoxb-t' } }])
  })

  it('an off-Slack url is refused before any request', async () => {
    const fetchMock = vi.fn(async () => new Response('x'))
    vi.stubGlobal('fetch', fetchMock)
    await expect(downloadFile('xoxb-t', 'https://attacker.example/remote-file')).rejects.toThrow(/not a Slack-hosted file URL/)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
