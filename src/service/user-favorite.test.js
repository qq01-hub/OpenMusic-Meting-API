import { afterEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import api from './api.js'
import { handleUserFavorite } from './user-favorite.js'
import { adminRoutes } from '../admin/api.js'
import store from '../admin/store.js'
import Providers from '../providers/index.js'

const createTestApp = () => {
    store.config = { openmusicAuthEnabled: false }
    vi.spyOn(store, 'validateApiToken').mockReturnValue({
        valid: true,
        tokenData: { createdBy: 'test-admin' },
    })
    const app = new Hono()
    adminRoutes(app)
    app.get('/api', api)
    app.post('/api/user/favorite', handleUserFavorite)
    return app
}

describe('个人账号平台收藏同步 (POST /admin/openmusic/favorite & /api/user/favorite)', () => {
    afterEach(() => {
        vi.restoreAllMocks()
        vi.unstubAllGlobals()
    })

    it('未提供 X-OpenMusic-Cookie 时拒绝请求且绝不访问共享 Cookie 池', async () => {
        const app = createTestApp()
        const activeSpy = vi.spyOn(store, 'getActiveCookie').mockReturnValue({
            id: 'shared-cookie',
            platform: 'netease',
            cookie: 'MUSIC_U=shared-pool-secret',
            isActive: true,
            isValid: true,
        })

        for (const path of ['/admin/openmusic/favorite', '/api/user/favorite']) {
            const res = await app.request(path, {
                method: 'POST',
                headers: {
                    Authorization: 'Bearer test-token',
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({ server: 'netease', id: '25706282', like: true }),
            })
            expect(res.status).toBe(400)
            expect(await res.json()).toMatchObject({
                success: false,
                code: 'MUSIC_COOKIE_REQUIRED',
            })
        }
        expect(activeSpy).not.toHaveBeenCalled()
    })

    it('校验参数：不支持的平台、非法歌曲 ID、非布尔 like 以及 GET 拒绝写操作', async () => {
        const app = createTestApp()
        const headers = {
            Authorization: 'Bearer test-token',
            'Content-Type': 'application/json',
            'X-OpenMusic-Cookie': 'MUSIC_U=user-secret',
        }

        const badServer = await app.request('/admin/openmusic/favorite', {
            method: 'POST',
            headers,
            body: JSON.stringify({ server: 'spotify', id: '123', like: true }),
        })
        expect(badServer.status).toBe(400)
        expect((await badServer.json()).code).toBe('INVALID_MUSIC_REQUEST')

        const badId = await app.request('/admin/openmusic/favorite', {
            method: 'POST',
            headers,
            body: JSON.stringify({ server: 'netease', id: '../etc/passwd', like: true }),
        })
        expect(badId.status).toBe(400)
        expect((await badId.json()).code).toBe('INVALID_SONG_ID')

        const badLike = await app.request('/admin/openmusic/favorite', {
            method: 'POST',
            headers,
            body: JSON.stringify({ server: 'netease', id: '25706282', like: 'yes' }),
        })
        expect(badLike.status).toBe(400)
        expect((await badLike.json()).code).toBe('INVALID_LIKE_FLAG')

        const getAttempt = await app.request('/admin/openmusic?server=netease&type=user_favorite&id=25706282', {
            headers: {
                Authorization: 'Bearer test-token',
                'X-OpenMusic-Cookie': 'MUSIC_U=user-secret',
            },
        })
        expect(getAttempt.status).toBe(400)
    })

    it('网易云：通过 weapi/radio/like 同步喜欢/取消喜欢，301 返回 422 MUSIC_ACCOUNT_INVALID', async () => {
        const app = createTestApp()
        const fetchMock = vi.fn(async (url) => {
            if (String(url).includes('/weapi/radio/like')) {
                return new Response(JSON.stringify({ code: 200, playlistId: 722781425 }), {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                })
            }
            return new Response(JSON.stringify({ code: 500 }), { status: 200 })
        })
        vi.stubGlobal('fetch', fetchMock)

        const okRes = await app.request('/admin/openmusic/favorite', {
            method: 'POST',
            headers: {
                Authorization: 'Bearer test-token',
                'Content-Type': 'application/json',
                'X-OpenMusic-Cookie': 'MUSIC_U=user-token',
            },
            body: JSON.stringify({ server: 'netease', id: '25706282', like: true }),
        })
        expect(okRes.status).toBe(200)
        expect(await okRes.json()).toMatchObject({
            success: true,
            platform: 'netease',
            id: '25706282',
            liked: true,
            playlistId: '722781425',
        })

        // 缺少 MUSIC_U -> 422 MUSIC_ACCOUNT_INVALID
        const missingCookieRes = await app.request('/admin/openmusic/favorite', {
            method: 'POST',
            headers: {
                Authorization: 'Bearer test-token',
                'Content-Type': 'application/json',
                'X-OpenMusic-Cookie': 'MUSIC_A=anon-only',
            },
            body: JSON.stringify({ server: 'netease', id: '25706282', like: true }),
        })
        expect(missingCookieRes.status).toBe(422)
        expect((await missingCookieRes.json()).code).toBe('MUSIC_ACCOUNT_INVALID')
    })

    it('QQ 音乐：自动将 songmid 转为数字 songId 并调用 dirId=201 AddSonglist / DelSonglist', async () => {
        const app = createTestApp()
        const calls = []
        vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
            const urlStr = String(url)
            if (urlStr.includes('get_song_detail_yqq')) {
                return new Response(JSON.stringify({
                    songinfo: { data: { track_info: { id: 462188, type: 0 } } },
                }), { status: 200, headers: { 'Content-Type': 'application/json' } })
            }
            const parsedBody = JSON.parse(init.body || '{}')
            calls.push(parsedBody.req)
            return new Response(JSON.stringify({
                code: 0,
                req: { code: 0, data: {} },
            }), { status: 200, headers: { 'Content-Type': 'application/json' } })
        }))

        const headers = {
            Authorization: 'Bearer test-token',
            'Content-Type': 'application/json',
            'X-OpenMusic-Cookie': 'uin=o3126197382; qqmusic_key=valid_key; login_type=2',
        }
        const addRes = await app.request('/admin/openmusic/favorite', {
            method: 'POST',
            headers,
            body: JSON.stringify({ server: 'tencent', id: '0010BrWk2SucQr', like: true }),
        })
        expect(addRes.status).toBe(200)
        expect(await addRes.json()).toMatchObject({
            success: true,
            platform: 'tencent',
            id: '0010BrWk2SucQr',
            songId: 462188,
            liked: true,
            dirId: 201,
        })

        const delRes = await app.request('/admin/openmusic/favorite', {
            method: 'POST',
            headers,
            body: JSON.stringify({ server: 'tencent', id: '0010BrWk2SucQr', like: false }),
        })
        expect(delRes.status).toBe(200)
        expect(calls).toEqual([
            {
                module: 'music.musicasset.PlaylistDetailWrite',
                method: 'AddSonglist',
                param: { dirId: 201, v_songInfo: [{ songType: 0, songId: 462188 }] },
            },
            {
                module: 'music.musicasset.PlaylistDetailWrite',
                method: 'DelSonglist',
                param: { dirId: 201, v_songInfo: [{ songType: 0, songId: 462188 }] },
            },
        ])

        // 取消一首本就不在「我喜欢」里的曲目（subCode=2001）按幂等成功处理
        vi.stubGlobal('fetch', vi.fn(async (url) => {
            if (String(url).includes('get_song_detail_yqq')) {
                return new Response(JSON.stringify({
                    songinfo: { data: { track_info: { id: 462188, type: 0 } } },
                }), { status: 200, headers: { 'Content-Type': 'application/json' } })
            }
            return new Response(JSON.stringify({
                code: 0,
                req: { code: 2001, data: { msg: '' } },
            }), { status: 200, headers: { 'Content-Type': 'application/json' } })
        }))
        const delAbsentRes = await app.request('/admin/openmusic/favorite', {
            method: 'POST',
            headers,
            body: JSON.stringify({ server: 'tencent', id: '0010BrWk2SucQr', like: false }),
        })
        expect(delAbsentRes.status).toBe(200)
        expect(await delAbsentRes.json()).toMatchObject({
            success: true,
            platform: 'tencent',
            liked: false,
            alreadyAbsent: true,
        })
    })

    it('酷狗音乐：支持 v6/add_song 与按 fileid 调用 v4/delete_songs 取消喜欢', async () => {
        const app = createTestApp()
        const requests = []
        vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
            const parsedUrl = new URL(String(url))
            const body = init.body ? JSON.parse(init.body) : null
            requests.push({ path: parsedUrl.pathname, body })
            if (parsedUrl.pathname === '/v7/get_all_list') {
                return new Response(JSON.stringify({
                    status: 1,
                    error_code: 0,
                    data: {
                        info: [{ listid: 2, type: 1, name: '我喜欢', global_collection_id: 'collection_3_1991974297_2_0' }],
                    },
                }), { status: 200, headers: { 'Content-Type': 'application/json' } })
            }
            if (parsedUrl.pathname === '/cloudlist.service/v6/add_song') {
                return new Response(JSON.stringify({
                    status: 1,
                    error_code: 0,
                    data: { info: [{ fileid: 42, hash: 'DB1C6B09A950641F993EC2DA6CB33D8D' }] },
                }), { status: 200, headers: { 'Content-Type': 'application/json' } })
            }
            if (parsedUrl.pathname === '/pubsongs/v2/get_other_list_file_nofilt') {
                return new Response(JSON.stringify({
                    status: 1,
                    error_code: 0,
                    data: {
                        count: 1,
                        songs: [{ hash: 'DB1C6B09A950641F993EC2DA6CB33D8D', fileid: 42 }],
                    },
                }), { status: 200, headers: { 'Content-Type': 'application/json' } })
            }
            if (parsedUrl.pathname === '/v4/delete_songs') {
                return new Response(JSON.stringify({ status: 1, error_code: 0, data: {} }), {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                })
            }
            return new Response(JSON.stringify({ status: 0 }), { status: 200 })
        }))

        const headers = {
            Authorization: 'Bearer test-token',
            'Content-Type': 'application/json',
            'X-OpenMusic-Cookie': 'token=kg_tok; userid=1991974297; dfid=kg_dfid; KUGOU_API_PLATFORM=standard',
        }
        const addRes = await app.request('/admin/openmusic/favorite', {
            method: 'POST',
            headers,
            body: JSON.stringify({
                server: 'kugou',
                id: 'db1c6b09a950641f993ec2da6cb33d8d',
                like: true,
                name: '梦中的婚礼',
                artist: '理查德',
            }),
        })
        expect(addRes.status).toBe(200)
        expect(await addRes.json()).toMatchObject({
            success: true,
            platform: 'kugou',
            liked: true,
            listid: 2,
            fileid: 42,
        })

        const delRes = await app.request('/admin/openmusic/favorite', {
            method: 'POST',
            headers,
            body: JSON.stringify({
                server: 'kugou',
                id: 'db1c6b09a950641f993ec2da6cb33d8d',
                like: false,
            }),
        })
        expect(delRes.status).toBe(200)
        expect(await delRes.json()).toMatchObject({
            success: true,
            platform: 'kugou',
            liked: false,
            listid: 2,
            fileid: 42,
        })

        const addCall = requests.find((r) => r.path === '/cloudlist.service/v6/add_song')
        expect(addCall?.body?.data?.[0]).toMatchObject({
            name: '理查德 - 梦中的婚礼',
            hash: 'db1c6b09a950641f993ec2da6cb33d8d',
        })
        const delCall = requests.find((r) => r.path === '/v4/delete_songs')
        expect(delCall?.body?.data).toEqual([{ fileid: 42 }])
    })

    it('汽水音乐：调用 /luna/pc/me/collection/media 与 /delete，1000016 返回 422 MUSIC_ACCOUNT_INVALID', async () => {
        const app = createTestApp()
        const paths = []
        vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
            const u = new URL(String(url))
            paths.push({ pathname: u.pathname, body: JSON.parse(init.body || '{}') })
            return new Response(JSON.stringify({
                status_info: { log_id: 'ok' },
                playlist: { id: '7380592489767763983' },
            }), { status: 200, headers: { 'Content-Type': 'application/json' } })
        }))

        const headers = {
            Authorization: 'Bearer test-token',
            'Content-Type': 'application/json',
            'X-OpenMusic-Cookie': 'sessionid_ss=valid_session; uid_tt_ss=uid_1',
        }
        const addRes = await app.request('/admin/openmusic/favorite', {
            method: 'POST',
            headers,
            body: JSON.stringify({ server: 'qishui', id: '6990754046848010276', like: true }),
        })
        expect(addRes.status).toBe(200)
        expect(await addRes.json()).toMatchObject({
            success: true,
            platform: 'qishui',
            id: '6990754046848010276',
            liked: true,
            playlistId: '7380592489767763983',
        })

        const delRes = await app.request('/admin/openmusic/favorite', {
            method: 'POST',
            headers,
            body: JSON.stringify({ server: 'qishui', id: '6990754046848010276', like: false }),
        })
        expect(delRes.status).toBe(200)
        expect(paths).toEqual([
            { pathname: '/luna/pc/me/collection/media', body: { media: [{ type: 'track', id: '6990754046848010276' }], scene: '' } },
            { pathname: '/luna/pc/me/collection/media/delete', body: { media: [{ type: 'track', id: '6990754046848010276' }], scene: '' } },
        ])

        vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
            status_info: { status_code: 1000016, status_msg: 'not logged in' },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })))
        const expiredRes = await app.request('/admin/openmusic/favorite', {
            method: 'POST',
            headers,
            body: JSON.stringify({ server: 'qishui', id: '6990754046848010276', like: true }),
        })
        expect(expiredRes.status).toBe(422)
        expect((await expiredRes.json()).code).toBe('MUSIC_ACCOUNT_INVALID')
    })

    it('业务拒绝 (FAVORITE_SYNC_REJECTED) 返回 422 而不是误报账号失效', async () => {
        const app = createTestApp()
        vi.spyOn(Providers.prototype, 'get').mockReturnValue({
            setFavorite: vi.fn().mockRejectedValue(Object.assign(new Error('版权限制无法加入喜欢'), {
                status: 422,
                code: 'FAVORITE_SYNC_REJECTED',
            })),
        })
        const res = await app.request('/admin/openmusic/favorite', {
            method: 'POST',
            headers: {
                Authorization: 'Bearer test-token',
                'Content-Type': 'application/json',
                'X-OpenMusic-Cookie': 'MUSIC_U=valid',
            },
            body: JSON.stringify({ server: 'netease', id: '186016', like: true }),
        })
        expect(res.status).toBe(422)
        expect(await res.json()).toMatchObject({
            success: false,
            code: 'FAVORITE_SYNC_REJECTED',
        })
    })
})
