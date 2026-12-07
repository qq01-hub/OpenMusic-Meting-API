import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import store from './store.js'
import cookieMonitor from './cookie-monitor.js'
import { adminRoutes } from './api.js'
import { formatKugouLocalDate } from '../providers/kugou/account.js'

const originalConfig = store.config
const originalCookies = store.cookies
const headers = { 'X-Auth-Username': 'kugou-test-admin', 'X-Auth-Token': 'kugou-session', 'Content-Type': 'application/json' }
const jsonRes = (data) => ({ ok: true, json: async () => data })

let app

beforeEach(() => {
    store.config = {}
    store.cookies = new Map()
    vi.spyOn(store, 'saveToFile').mockResolvedValue(undefined)
    vi.spyOn(store, 'addLog').mockResolvedValue(undefined)
    vi.spyOn(store, 'addMonitorLog').mockResolvedValue(undefined)
    vi.spyOn(store, 'validateToken').mockImplementation((username, token) => username === 'kugou-test-admin' && token === 'kugou-session')
    store.users.set('kugou-test-admin', { role: 'admin' })
    app = new Hono()
    adminRoutes(app)
})

afterEach(() => {
    store.config = originalConfig
    store.cookies = originalCookies
    store.users.delete('kugou-test-admin')
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

describe('酷狗双版本管理接口、Token 续期与概念版每日领 VIP', () => {
    it('支持同一酷狗用户以正版与概念版共存，并在 FM 回退时互不屏蔽', async () => {
        const liteCookie = {
            id: 'kg-lite',
            platform: 'kugou',
            cookie: 'KUGOU_API_PLATFORM=lite; token=lite-tok; userid=10001; dfid=dfid-1',
            note: '酷狗概念版扫码登录',
            isActive: true,
            isValid: true,
            userInfo: { userId: '10001', kugouPlatform: 'lite', isVip: true, canPlayVip: true },
        }
        const stdCookie = {
            id: 'kg-std',
            platform: 'kugou',
            cookie: 'KUGOU_API_PLATFORM=standard; token=std-tok; userid=10001; dfid=dfid-2',
            note: '酷狗正版扫码登录',
            isActive: true,
            isValid: true,
            userInfo: { userId: '10001', kugouPlatform: 'standard', isVip: true, canPlayVip: true },
        }
        store.cookies.set(liteCookie.id, liteCookie)
        store.cookies.set(stdCookie.id, stdCookie)

        const fallback = store.getFallbackCookieForFm('kugou', ['kg-lite'])
        expect(fallback?.id).toBe('kg-std')
    })

    it('POST /admin/cookies 与 PUT /admin/cookies/:id 自动规范 KUGOU_API_PLATFORM 标记', async () => {
        const createRes = await app.request('/admin/cookies', {
            method: 'POST',
            headers,
            body: JSON.stringify({
                platform: 'kugou',
                kugouPlatform: 'standard',
                cookie: 'token=std-token; userid=20002',
                note: '酷狗正版主号',
                skipValidation: true,
            }),
        })
        expect(createRes.status).toBe(200)
        const created = await createRes.json()
        expect(created.data.kugouPlatform).toBe('standard')
        const saved = store.getCookie(created.data.id)
        expect(saved.cookie).toContain('KUGOU_API_PLATFORM=standard')

        const editRes = await app.request(`/admin/cookies/${created.data.id}`, {
            method: 'PUT',
            headers,
            body: JSON.stringify({ kugouPlatform: 'lite', skipValidation: true }),
        })
        expect(editRes.status).toBe(200)
        expect((await editRes.json()).data.kugouPlatform).toBe('lite')
        expect(store.getCookie(created.data.id).cookie).toContain('KUGOU_API_PLATFORM=lite')

        const fetchMock = vi.fn(async (url) => {
            if (url.pathname === '/v1/user_verify') return jsonRes({ status: 1, error_code: 0, data: { auth: 'auth-std' } })
            if (url.pathname === '/v1/get_union_vip') return jsonRes({ status: 1, error_code: 0, data: { is_vip: 0 } })
            if (url.pathname === '/v3/get_my_info') return jsonRes({ status: 1, error_code: 0, data: { nickname: '正版号' } })
            throw new Error(`Unexpected ${url.pathname}`)
        })
        vi.stubGlobal('fetch', fetchMock)

        const validateRes = await app.request('/admin/cookies/validate', {
            method: 'POST',
            headers,
            body: JSON.stringify({ platform: 'kugou', cookie: 'token=tok-std; userid=8888; dfid=df-std', kugouPlatform: 'standard' }),
        })
        expect(validateRes.status).toBe(200)
        const validated = await validateRes.json()
        expect(validated.data.valid).toBe(true)
        expect(validated.data.userInfo.kugouPlatform).toBe('standard')
        expect(fetchMock.mock.calls[0][0].searchParams.get('appid')).toBe('1005')
    })

    it('POST /admin/cookies/:id/refresh 支持刷新酷狗 Token 并更新 Cookie 与校验状态', async () => {
        store.cookies.set('kg-1', {
            id: 'kg-1',
            platform: 'kugou',
            cookie: 'KUGOU_API_PLATFORM=lite; token=old-tok; userid=10001; dfid=dfid-1; KUGOU_API_DEV=DEV0000001; KUGOU_API_GUID=guid-1; KUGOU_API_MID=12345',
            note: '概念版账号',
            isActive: true,
            isValid: true,
            createdAt: Date.now() - 1000,
        })

        const fetchMock = vi.fn(async (url) => {
            if (url.pathname === '/v5/login_by_token') {
                return jsonRes({ status: 1, error_code: 0, data: { userid: 10001, token: 'new-tok', t1: 'new-t1', vip_type: 6 } })
            }
            if (url.pathname === '/v1/user_verify') return jsonRes({ status: 1, error_code: 0, data: { auth: 'auth-ok' } })
            if (url.pathname === '/v1/get_union_vip') {
                return jsonRes({
                    status: 1,
                    error_code: 0,
                    data: {
                        is_vip: 0,
                        busi_vip: [{ busi_type: 'concept', product_type: 'svip', is_vip: 1, vip_end_time: '2099-12-31 23:59:59' }],
                    },
                })
            }
            if (url.pathname === '/v3/get_my_info') return jsonRes({ status: 1, error_code: 0, data: { nickname: '概念用户' } })
            throw new Error(`Unexpected ${url.pathname}`)
        })
        vi.stubGlobal('fetch', fetchMock)

        const res = await app.request('/admin/cookies/kg-1/refresh', { method: 'POST', headers })
        expect(res.status).toBe(200)
        const updated = store.getCookie('kg-1')
        expect(updated.cookie).toContain('token=new-tok')
        expect(updated.cookie).toContain('t1=new-t1')
        expect(updated.kugouLastRefreshAt).toBeGreaterThan(0)
        expect(updated.userInfo).toMatchObject({ isVip: true, canPlayVip: true, isSvip: false, conceptVip: true, nickname: '概念用户' })
    })

    it('POST /admin/cookies/:id/claim-vip 支持概念版手动领 VIP 并拒绝正版账号', async () => {
        store.cookies.set('kg-lite', {
            id: 'kg-lite',
            platform: 'kugou',
            cookie: 'KUGOU_API_PLATFORM=lite; token=lite-tok; userid=10001; dfid=dfid-1',
            note: '概念版账号',
            isActive: true,
            isValid: true,
            createdAt: Date.now(),
        })
        store.cookies.set('kg-std', {
            id: 'kg-std',
            platform: 'kugou',
            cookie: 'KUGOU_API_PLATFORM=standard; token=std-tok; userid=20002; dfid=dfid-2',
            note: '正版账号',
            isActive: true,
            isValid: true,
            createdAt: Date.now(),
        })

        const fetchMock = vi.fn(async (url) => {
            if (url.pathname === '/youth/v1/recharge/receive_vip_listen_song') return jsonRes({ status: 1, error_code: 0, data: {} })
            if (url.pathname === '/youth/v1/listen_song/upgrade_vip_reward') return jsonRes({ status: 1, error_code: 0, data: {} })
            if (url.pathname === '/v1/user_verify') return jsonRes({ status: 1, error_code: 0, data: { auth: 'auth-ok' } })
            if (url.pathname === '/v1/get_union_vip') {
                return jsonRes({
                    status: 1,
                    error_code: 0,
                    data: { busi_vip: [{ busi_type: 'concept', product_type: 'svip', is_vip: 1, vip_end_time: '2099-12-31 23:59:59' }] },
                })
            }
            if (url.pathname === '/v3/get_my_info') return jsonRes({ status: 1, error_code: 0, data: { nickname: '概念用户' } })
            throw new Error(`Unexpected ${url.pathname}`)
        })
        vi.stubGlobal('fetch', fetchMock)

        const liteRes = await app.request('/admin/cookies/kg-lite/claim-vip', { method: 'POST', headers })
        expect(liteRes.status).toBe(200)
        const litePayload = await liteRes.json()
        expect(litePayload.success).toBe(true)
        expect(store.getCookie('kg-lite').kugouLastClaimDate).toBe(formatKugouLocalDate())
        expect(store.getCookie('kg-lite').userInfo.canPlayVip).toBe(true)

        const stdRes = await app.request('/admin/cookies/kg-std/claim-vip', { method: 'POST', headers })
        expect(stdRes.status).toBe(400)
        expect((await stdRes.json()).error).toContain('概念版')
    })

    it('CookieMonitor 巡检自动续期失效的酷狗 Token 并按日去重领取概念版 VIP', async () => {
        const record = {
            id: 'kg-auto',
            platform: 'kugou',
            cookie: 'KUGOU_API_PLATFORM=lite; token=stale-tok; userid=10001; dfid=dfid-1; KUGOU_API_DEV=DEV1111111; KUGOU_API_GUID=guid-1; KUGOU_API_MID=12345',
            note: '概念版自动运维',
            isActive: true,
            isValid: true,
            createdAt: Date.now() - 24 * 60 * 60 * 1000,
        }
        store.cookies.set(record.id, record)

        let claimCalls = 0
        const fetchMock = vi.fn(async (url) => {
            const token = url.searchParams.get('token')
            if (url.pathname === '/v1/user_verify') {
                return token === 'stale-tok'
                    ? jsonRes({ status: 0, error_code: 35005, data: 'token invalid' })
                    : jsonRes({ status: 1, error_code: 0, data: { auth: 'auth-new' } })
            }
            if (url.pathname === '/v5/login_by_token') {
                return jsonRes({ status: 1, error_code: 0, data: { userid: 10001, token: 'fresh-tok', t1: 'fresh-t1' } })
            }
            if (url.pathname === '/v1/get_union_vip') {
                return jsonRes({
                    status: 1,
                    error_code: 0,
                    data: { busi_vip: [{ busi_type: 'concept', product_type: 'tvip', is_vip: 1, vip_end_time: '2099-12-31 23:59:59' }] },
                })
            }
            if (url.pathname === '/v3/get_my_info') return jsonRes({ status: 1, error_code: 0, data: { nickname: '概念自动号' } })
            if (url.pathname === '/youth/v1/recharge/receive_vip_listen_song') {
                claimCalls += 1
                return jsonRes({ status: 1, error_code: 0, data: {} })
            }
            if (url.pathname === '/youth/v1/listen_song/upgrade_vip_reward') {
                return jsonRes({ status: 1, error_code: 0, data: {} })
            }
            throw new Error(`Unexpected ${url.pathname}`)
        })
        vi.stubGlobal('fetch', fetchMock)

        const firstCheck = await cookieMonitor.checkCookie(store.getCookie('kg-auto'))
        expect(firstCheck).toMatchObject({ valid: true, refreshed: true, claimedVip: true })
        expect(claimCalls).toBe(1)
        expect(store.getCookie('kg-auto').cookie).toContain('token=fresh-tok')
        expect(store.getCookie('kg-auto').kugouLastClaimDate).toBe(formatKugouLocalDate())

        // 当日第二次巡检不再重复领取 VIP
        const secondCheck = await cookieMonitor.checkCookie(store.getCookie('kg-auto'))
        expect(secondCheck.valid).toBe(true)
        expect(secondCheck.claimedVip).toBeUndefined()
        expect(claimCalls).toBe(1)
    })

    it('关闭 kugouAutoClaimEnabled 时巡检不会自动领取概念版 VIP', async () => {
        store.config.kugouAutoClaimEnabled = false
        store.cookies.set('kg-noclaim', {
            id: 'kg-noclaim',
            platform: 'kugou',
            cookie: 'KUGOU_API_PLATFORM=lite; token=valid-tok; userid=10001; dfid=dfid-1',
            note: '关闭自动领VIP',
            isActive: true,
            isValid: true,
            kugouLastRefreshAt: Date.now(),
            createdAt: Date.now(),
        })
        const fetchMock = vi.fn(async (url) => {
            if (url.pathname === '/v1/user_verify') return jsonRes({ status: 1, error_code: 0, data: { auth: 'ok' } })
            if (url.pathname === '/v1/get_union_vip') {
                return jsonRes({
                    status: 1,
                    error_code: 0,
                    data: { busi_vip: [{ busi_type: 'concept', product_type: 'tvip', is_vip: 1, vip_end_time: '2099-12-31 23:59:59' }] },
                })
            }
            if (url.pathname === '/v3/get_my_info') return jsonRes({ status: 1, error_code: 0, data: { nickname: '概念号' } })
            throw new Error(`Should not call ${url.pathname}`)
        })
        vi.stubGlobal('fetch', fetchMock)

        const check = await cookieMonitor.checkCookie(store.getCookie('kg-noclaim'))
        expect(check.valid).toBe(true)
        expect(check.claimedVip).toBeUndefined()
    })
})
