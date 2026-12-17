import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildRefreshResult, refreshTencentCookie } from './refresh.js'

const WECHAT_MUSIC_ID = '1152921504606846979'
const TEST_DEVICE_COOKIE = Buffer.from(JSON.stringify({
    q16: 'q16-test',
    q36: 'q36-test',
    guid: 'guid-test',
    androidId: 'android-test',
    release: '10',
    sdk: '29',
    model: 'MI 6',
    fingerprint: 'fp-test',
}), 'utf8').toString('base64url')

describe('QQ 音乐 Cookie 刷新', () => {
    afterEach(() => {
        vi.restoreAllMocks()
        vi.unstubAllGlobals()
    })

    it('刷新结果保留原有设备标识 Cookie', () => {
        const result = buildRefreshResult({ musickey: 'new-key', refresh_token: 'new-refresh' }, 'o123', 'persisted-device')

        expect(result.cookie).toContain('psrf_qqdevice=persisted-device')
        expect(result.cookie).toContain('str_musicid=123')
    })

    it('19 位微信账号续期时请求体与返回 Cookie 均不发生精度丢失', async () => {
        let capturedBody = ''
        vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
            capturedBody = String(init?.body || '')
            return {
                ok: true,
                text: async () => `{"code":0,"req_0":{"code":0,"data":{"musicid":${WECHAT_MUSIC_ID},"musickey":"W_X_NEW_KEY","refresh_key":"rk-new","refresh_token":"rt-new","loginType":1}}}`,
            }
        }))

        const rawCookie = [
            `uin=o${WECHAT_MUSIC_ID}`,
            'qqmusic_key=W_X_OLD_KEY',
            'refresh_key=rk-old',
            'psrf_qqrefresh_token=rt-old',
            'unionid=union-1',
            'tmeLoginType=1',
            `psrf_qqdevice=${TEST_DEVICE_COOKIE}`,
        ].join('; ')

        const result = await refreshTencentCookie(rawCookie)

        expect(result.success).toBe(true)
        expect(capturedBody).toContain(`"qq":"${WECHAT_MUSIC_ID}"`)
        expect(capturedBody).toContain(`"uin":${WECHAT_MUSIC_ID}`)
        expect(capturedBody).toContain(`"str_musicid":"${WECHAT_MUSIC_ID}"`)
        expect(capturedBody).not.toContain(String(Number(WECHAT_MUSIC_ID)))
        expect(result.cookie).toContain(`uin=o${WECHAT_MUSIC_ID}`)
        expect(result.cookie).toContain(`str_musicid=${WECHAT_MUSIC_ID}`)
    })
})
