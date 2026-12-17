import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    ExactInteger,
    buildCookie,
    parseJsonPreservingLargeInts,
    postLoginServer,
    serializeJsonWithExactIntegers,
    toMusicIdWireValue,
} from './qr_login.js'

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

describe('QQ 音乐扫码登录长整数 musicid 保真处理', () => {
    afterEach(() => {
        vi.restoreAllMocks()
        vi.unstubAllGlobals()
    })

    it('安全整数范围的 QQ 号保持为 Number，19 位微信 musicid 转为 ExactInteger 并去掉前导零', () => {
        expect(toMusicIdWireValue('o003126197382')).toBe(3126197382)
        expect(toMusicIdWireValue('0')).toBe(0)
        expect(toMusicIdWireValue('')).toBe(0)

        const wire = toMusicIdWireValue(`o${WECHAT_MUSIC_ID}`)
        expect(wire).toBeInstanceOf(ExactInteger)
        expect(wire.digits).toBe(WECHAT_MUSIC_ID)

        const serialized = serializeJsonWithExactIntegers({
            musicid: wire,
            token: 'tk',
        })
        expect(serialized).toContain(`"musicid":${WECHAT_MUSIC_ID}`)
        expect(serialized).not.toContain(`"musicid":"${WECHAT_MUSIC_ID}"`)
        expect(serialized).not.toContain(String(Number(WECHAT_MUSIC_ID)))
    })

    it('parseJsonPreservingLargeInts 保留超安全整数为精确字符串，安全整数仍为 number', () => {
        const parsed = parseJsonPreservingLargeInts(
            `{"code":0,"req_0":{"code":0,"data":{"musicid":${WECHAT_MUSIC_ID},"loginType":1}}}`,
        )
        expect(parsed.code).toBe(0)
        expect(parsed.req_0.data.loginType).toBe(1)
        expect(parsed.req_0.data.musicid).toBe(WECHAT_MUSIC_ID)
    })

    it('postLoginServer 发送不带引号的精确 19 位 musicid 并无损解析响应', async () => {
        let capturedBody = ''
        vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
            capturedBody = String(init?.body || '')
            return {
                ok: true,
                text: async () => `{"code":0,"req_0":{"code":0,"data":{"musicid":${WECHAT_MUSIC_ID},"musickey":"W_X_MOCK_KEY","loginType":1,"unionid":"u_123"}}}`,
            }
        }))

        const res = await postLoginServer({
            method: 'Login',
            param: { musicid: toMusicIdWireValue(WECHAT_MUSIC_ID), qrCodeID: 'qr-1', token: 'tk-1' },
            comm: { tmeLoginType: 6 },
            deviceCookie: TEST_DEVICE_COOKIE,
        })

        expect(capturedBody).toContain(`"musicid":${WECHAT_MUSIC_ID}`)
        expect(capturedBody).not.toContain(`"${WECHAT_MUSIC_ID}"`)
        expect(res.data.musicid).toBe(WECHAT_MUSIC_ID)
        expect(res.data.loginType).toBe(1)
    })

    it('postLoginServer 兼容仅提供 response.json() 的响应对象', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => ({
            ok: true,
            json: async () => ({ code: 0, req_0: { code: 0, data: { musicid: 123456, musickey: 'Q_H_KEY' } } }),
        })))

        const res = await postLoginServer({
            method: 'Login',
            param: { musicid: 123456 },
            deviceCookie: TEST_DEVICE_COOKIE,
        })

        expect(res.data.musicid).toBe(123456)
    })

    it('buildCookie 优先使用 str_musicid，写入 unionid 并正确识别微信 loginType=1', () => {
        const result = buildCookie({
            musicid: Number(WECHAT_MUSIC_ID),
            str_musicid: WECHAT_MUSIC_ID,
            musickey: 'W_X_MOCK_KEY',
            unionid: 'union-abc',
            refresh_token: 'rt-1',
        }, { loginType: '2' })

        expect(result.uin).toBe(`o${WECHAT_MUSIC_ID}`)
        expect(result.cookie).toContain(`uin=o${WECHAT_MUSIC_ID}`)
        expect(result.cookie).toContain(`str_musicid=${WECHAT_MUSIC_ID}`)
        expect(result.cookie).toContain('unionid=union-abc')
        expect(result.cookie).toContain('tmeLoginType=1')
        expect(result.cookie).toContain('login_type=1')
    })

    it('buildCookie 在回包提供明确 loginType 时优先采用回包值', () => {
        const result = buildCookie({
            musicid: '3126197382',
            musickey: 'Q_H_KEY',
            loginType: 2,
        }, { tmeLoginType: '6' })

        expect(result.uin).toBe('o3126197382')
        expect(result.cookie).toContain('tmeLoginType=2')
        expect(result.cookie).toContain('login_type=2')
    })
})
