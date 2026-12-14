import { afterEach, describe, expect, it, vi } from 'vitest'
import { chooseUserAgent, request } from './util.js'
import { get_song_url } from './song.js'
import { musicFailure } from '../../service/music-errors.js'

const originalFetch = globalThis.fetch

afterEach(() => {
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
})

describe('netease -460 风控防护与 UA 稳定性', () => {
    it('默认 chooseUserAgent 仅选择桌面 PC UA，不混入移动端 UA', () => {
        for (let i = 0; i < 60; i += 1) {
            const ua = chooseUserAgent()
            expect(ua).not.toMatch(/iPhone|Android|Mobile|MicroMessenger|QQBrowser|MQQBrowser/i)
            expect(ua).toMatch(/Macintosh|Windows NT/i)
        }
        expect(chooseUserAgent('mobile')).toMatch(/iPhone|Android/i)
        expect(chooseUserAgent('CustomAgent/1.0')).toBe('CustomAgent/1.0')
    })

    it('遇到 -460 重试时会重建请求体与头部，并在恢复后返回成功响应', async () => {
        const seenBodies = []
        const seenUas = []
        globalThis.fetch = vi.fn(async (_url, init) => {
            seenBodies.push(init.body)
            seenUas.push(init.headers['User-Agent'])
            const payload = seenBodies.length === 1
                ? { code: -460, message: 'Cheating' }
                : { code: 200, data: [{ url: 'https://m701.music.126.net/ok.mp3', level: 'standard' }] }
            const bytes = new TextEncoder().encode(JSON.stringify(payload))
            return {
                ok: true,
                status: 200,
                arrayBuffer: async () => bytes.buffer,
            }
        })

        const res = await request(
            'POST',
            'https://interface.music.163.com/eapi/song/enhance/player/url/v1',
            { ids: '[1899994040]', level: 'standard', encodeType: 'mp3' },
            { crypto: 'eapi', url: '/api/song/enhance/player/url/v1', cookie: 'MUSIC_U=demo; os=pc' },
        )

        expect(res.code).toBe(200)
        expect(seenBodies.length).toBe(2)
        expect(seenBodies[0]).not.toBe(seenBodies[1])
        for (const ua of seenUas) {
            expect(ua).not.toMatch(/iPhone|Android|Mobile/i)
        }
    })

    it('所有音质均因 -460 风控失败时抛出 NETEASE_RISK_CONTROL（503），不伪装为无链 403', async () => {
        globalThis.fetch = vi.fn(async () => {
            const bytes = new TextEncoder().encode(JSON.stringify({ code: -460, message: 'Cheating' }))
            return {
                ok: true,
                status: 200,
                arrayBuffer: async () => bytes.buffer,
            }
        })

        await expect(get_song_url('1899994040', 'MUSIC_U=demo; os=pc', { quality: 'standard' }))
            .rejects.toMatchObject({ code: 'NETEASE_RISK_CONTROL' })

        const failure = musicFailure({ code: 'NETEASE_RISK_CONTROL' }, 'netease')
        expect(failure.status).toBe(503)
        expect(failure.code).toBe('UPSTREAM_RISK_CONTROL')
    })

    it('平台正常返回 code=200 但无播放地址时仍返回 null，保留真实无版权语义', async () => {
        globalThis.fetch = vi.fn(async () => {
            const bytes = new TextEncoder().encode(JSON.stringify({ code: 200, data: [{ id: 1899994040, url: null }] }))
            return {
                ok: true,
                status: 200,
                arrayBuffer: async () => bytes.buffer,
            }
        })

        const result = await get_song_url('1899994040', 'MUSIC_U=demo; os=pc', { quality: 'standard' })
        expect(result).toBeNull()
    })
})
