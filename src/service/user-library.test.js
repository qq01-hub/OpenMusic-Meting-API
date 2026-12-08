import crypto from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import api from './api.js'
import { adminRoutes } from '../admin/api.js'
import store from '../admin/store.js'
import Providers from '../providers/index.js'
import * as qrLogin from '../providers/tencent/qr_login.js'
import { encryptKugouRsa, KUGOU_PROFILES } from '../providers/kugou/index.js'

const LITE_RSA_PEM = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDECi0Np2UR87scwrvTr72L6oO01rBbbBPriSDFPxr3Z5syug0O24QyQO8bg27+0+4kBzTBTBOZ/WWU0WryL1JSXRTXLgFVxtzIY41Pe7lPOgsfTCn5kZcvKhYKJesKnnJDNr5/abvTGf+rHG3YRwsCHcQ08/q6ifSioBszvb3QiwIDAQAB
-----END PUBLIC KEY-----`

const createTestApp = () => {
    store.config = { openmusicAuthEnabled: false }
    vi.spyOn(store, 'validateApiToken').mockReturnValue({
        valid: true,
        tokenData: { createdBy: 'test-admin' },
    })
    const app = new Hono()
    adminRoutes(app)
    app.get('/api', api)
    return app
}

describe('绑定账号个人信息与个人歌单路由隔离', () => {
    afterEach(() => {
        vi.restoreAllMocks()
        vi.unstubAllGlobals()
    })

    it('未提供 X-OpenMusic-Cookie 时拒绝 /api 的 user_profile 与 user_playlist 且不访问公共池', async () => {
        const app = createTestApp()
        const activeSpy = vi.spyOn(store, 'getActiveCookie').mockReturnValue({
            id: 'shared-cookie',
            platform: 'netease',
            cookie: 'MUSIC_U=shared-pool-secret',
            isActive: true,
            isValid: true,
        })

        for (const type of ['user_profile', 'user_playlist', 'user_cloud']) {
            const res = await app.request(`/api?server=netease&type=${type}`)
            expect(res.status).toBe(400)
            expect(await res.json()).toMatchObject({
                success: false,
                code: 'MUSIC_COOKIE_REQUIRED',
            })
        }
        expect(activeSpy).not.toHaveBeenCalled()
    })

    it('/api 携带 X-OpenMusic-Cookie 调用 user_profile 返回对象，user_playlist 重写歌单链接', async () => {
        const app = createTestApp()
        const handleMock = vi.fn(async (type) => {
            if (type === 'user_profile') {
                return { platform: 'netease', userId: '100', nickname: '测试用户', avatarUrl: 'https://img/a.jpg', stats: {} }
            }
            return [
                {
                    id: '722781425',
                    title: '我喜欢的音乐',
                    author: '测试用户',
                    pic: 'https://img/pl.jpg',
                    url: '722781425',
                    trackCount: 46,
                    category: 'liked',
                    isLiked: true,
                    isPrivate: false,
                    source: 'netease',
                },
            ]
        })
        vi.spyOn(Providers.prototype, 'get').mockReturnValue({
            support_type: ['user_profile', 'user_playlist', 'playlist'],
            handle: handleMock,
        })

        const profileRes = await app.request('/api?server=netease&type=user_profile', {
            headers: { 'X-OpenMusic-Cookie': 'MUSIC_U=user-token' },
        })
        expect(profileRes.status).toBe(200)
        expect(await profileRes.json()).toMatchObject({
            platform: 'netease',
            userId: '100',
            nickname: '测试用户',
        })

        const plRes = await app.request('/api?server=netease&type=user_playlist&id=liked', {
            headers: { 'X-OpenMusic-Cookie': 'MUSIC_U=user-token' },
        })
        expect(plRes.status).toBe(200)
        const list = await plRes.json()
        expect(list).toHaveLength(1)
        expect(list[0]).toMatchObject({
            id: '722781425',
            category: 'liked',
            isLiked: true,
        })
        expect(list[0].url).toContain('server=netease&type=playlist&id=722781425')
    })

    it('绑定 Cookie 失效时 /api 与 /admin/openmusic 均返回 422 MUSIC_ACCOUNT_INVALID', async () => {
        const app = createTestApp()
        vi.spyOn(Providers.prototype, 'get').mockReturnValue({
            support_type: ['user_profile', 'user_playlist'],
            handle: vi.fn().mockRejectedValue(Object.assign(new Error('登录已失效'), { code: 'MUSIC_ACCOUNT_INVALID' })),
        })

        const res1 = await app.request('/api?server=tencent&type=user_playlist', {
            headers: { 'X-OpenMusic-Cookie': 'uin=o123; qqmusic_key=expired' },
        })
        expect(res1.status).toBe(422)
        expect(await res1.json()).toMatchObject({ success: false, code: 'MUSIC_ACCOUNT_INVALID' })

        const res2 = await app.request('/admin/openmusic?server=tencent&type=user_profile', {
            headers: {
                Authorization: 'Bearer test-token',
                'X-OpenMusic-Cookie': 'uin=o123; qqmusic_key=expired',
            },
        })
        expect(res2.status).toBe(422)
        expect(await res2.json()).toMatchObject({ success: false, code: 'MUSIC_ACCOUNT_INVALID' })
    })
})

describe('四平台 user_profile 与 user_playlist 能力', () => {
    afterEach(() => {
        vi.restoreAllMocks()
        vi.unstubAllGlobals()
    })

    it('所有 4 个平台都注册了 user_profile 与 user_playlist', () => {
        const providers = new Providers()
        for (const name of ['netease', 'tencent', 'qishui', 'kugou']) {
            expect(providers.get(name).support_type).toEqual(expect.arrayContaining(['user_profile', 'user_playlist']))
        }
    })

    it('网易云：缺少 MUSIC_U 抛 MUSIC_ACCOUNT_INVALID，有效 Cookie 返回个人信息与分类歌单', async () => {
        const netease = new Providers().get('netease')
        await expect(netease.handle('user_profile', '', 'MUSIC_A=anon-only')).rejects.toMatchObject({
            code: 'MUSIC_ACCOUNT_INVALID',
        })

        const fetchMock = vi.fn(async (url) => {
            const href = String(url)
            if (href.includes('/nuser/account/get')) {
                return {
                    json: async () => ({
                        code: 200,
                        account: { id: 482672712 },
                        profile: { userId: 482672712, nickname: '小Q', avatarUrl: 'http://p1.music.126.net/a.jpg', vipType: 11, signature: 'hi' },
                    }),
                }
            }
            if (href.includes('/user/detail/482672712')) {
                return {
                    json: async () => ({
                        code: 200,
                        level: 10,
                        listenSongs: 1234,
                        createDays: 500,
                        profile: { nickname: '小Q', avatarUrl: 'http://p1.music.126.net/a.jpg', vipType: 11, signature: 'hi', follows: 10, followeds: 20, playlistCount: 2 },
                    }),
                }
            }
            if (href.includes('/subcount')) {
                return { json: async () => ({ code: 200, createdPlaylistCount: 2, subPlaylistCount: 1 }) }
            }
            if (href.includes('/user/playlist')) {
                return {
                    json: async () => ({
                        code: 200,
                        more: false,
                        playlist: [
                            { id: 101, name: '我喜欢的音乐', specialType: 5, subscribed: false, privacy: 0, trackCount: 30, coverImgUrl: 'http://p1/like.jpg', creator: { nickname: '小Q' } },
                            { id: 102, name: '私密歌单', specialType: 0, subscribed: false, privacy: 10, trackCount: 5, coverImgUrl: 'http://p1/priv.jpg', creator: { nickname: '小Q' } },
                            { id: 103, name: '收藏歌单', specialType: 0, subscribed: true, privacy: 0, trackCount: 88, coverImgUrl: 'http://p1/sub.jpg', creator: { nickname: '别人' } },
                        ],
                    }),
                }
            }
            throw new Error(`unexpected url: ${href}`)
        })
        vi.stubGlobal('fetch', fetchMock)

        const profile = await netease.handle('user_profile', '', 'MUSIC_U=valid-token')
        expect(profile).toMatchObject({
            platform: 'netease',
            userId: '482672712',
            nickname: '小Q',
            avatarUrl: 'https://p1.music.126.net/a.jpg',
            isVip: true,
            stats: { level: 10, listenSongs: 1234, follows: 10, fans: 20, createdPlaylistCount: 2, collectedPlaylistCount: 1 },
        })

        const all = await netease.handle('user_playlist', 'all', 'MUSIC_U=valid-token')
        expect(all.map((x) => [x.id, x.category, x.isPrivate])).toEqual([
            ['101', 'liked', false],
            ['102', 'created', true],
            ['103', 'collected', false],
        ])
        const collectedOnly = await netease.handle('user_playlist', 'collected', 'MUSIC_U=valid-token')
        expect(collectedOnly.map((x) => x.id)).toEqual(['103'])
    })

    it('QQ 音乐：返回个人信息、合并自建与收藏歌单、过滤已删除项并支持 fav:201 鉴权曲目读取', async () => {
        const tencent = new Providers().get('tencent')
        vi.spyOn(qrLogin, 'getVipLoginInfo').mockResolvedValue({ code: 0, data: { identity: { vip: 1 }, svip: 0 } })

        const fetchMock = vi.fn(async (_url, init) => {
            const body = JSON.parse(init.body)
            const response = { code: 0 }
            if (body.homepage) {
                response.homepage = {
                    code: 0,
                    data: {
                        Info: {
                            BaseInfo: { Name: 'Q', Avatar: 'http://thirdqq.qlogo.cn/a.jpg', EncryptedUin: 'enc_u1', IsHost: 1 },
                            FollowNum: { Num: 12 },
                            FansNum: { Num: 3 },
                        },
                    },
                }
            }
            if (body.created) {
                response.created = {
                    code: 0,
                    data: {
                        v_playlist: [
                            { dirId: 1, tid: 9001, dirName: '私密自建', songNum: 2, dirShow: 0, invalid: false, picUrl: 'http://y.gtimg.cn/1.jpg' },
                            { dirId: 201, tid: 135150, dirName: '我喜欢', songNum: 48, dirShow: 1, invalid: false, picUrl: 'http://y.gtimg.cn/like.jpg' },
                        ],
                    },
                }
            }
            if (body.collected) {
                response.collected = {
                    code: 0,
                    data: {
                        total: 2,
                        hasmore: 0,
                        v_list: [
                            { tid: 8001, dirId: 0, name: '歌单已删除', songnum: 0 },
                            { tid: 8002, dirId: 3, name: '收藏好歌', nickname: '作者A', songnum: 20, logo: 'https://music-file.y.qq.com/c.jpg', dirShow: 1 },
                        ],
                    },
                }
            }
            if (body.req_1?.method === 'CgiGetDiss') {
                expect(body.req_1.param.dirid).toBe(201)
                expect(body.req_1.param.enc_host_uin).toBe('enc_u1')
                response.req_1 = {
                    code: 0,
                    data: {
                        total_song_num: 1,
                        songlist: [{ mid: '001mid', name: '若梦', singer: [{ name: '周深' }], album: { mid: '001alb', name: '专辑' }, interval: 220 }],
                    },
                }
            }
            return { ok: true, json: async () => response }
        })
        vi.stubGlobal('fetch', fetchMock)

        const cookie = 'uin=o3126197382; qqmusic_key=Q_H_TEST; tmeLoginType=2'
        const profile = await tencent.handle('user_profile', '', cookie)
        expect(profile).toMatchObject({
            platform: 'tencent',
            userId: '3126197382',
            encryptedUin: 'enc_u1',
            nickname: 'Q',
            avatarUrl: 'https://thirdqq.qlogo.cn/a.jpg',
            isVip: true,
            stats: { follows: 12, fans: 3, createdPlaylistCount: 2, collectedPlaylistCount: 2 },
        })

        const playlists = await tencent.handle('user_playlist', 'all', cookie)
        expect(playlists.map((p) => [p.id, p.category, p.isPrivate])).toEqual([
            ['135150', 'liked', false],
            ['9001', 'created', true],
            ['8002', 'collected', false],
        ])

        const favTracks = await tencent.handle('playlist', 'fav:201', cookie)
        expect(favTracks).toHaveLength(1)
        expect(favTracks[0]).toMatchObject({ title: '若梦', author: '周深', songmid: '001mid' })
    })

    it('汽水音乐：解析 /luna/pc/me、/luna/pc/me/playlist 与 /luna/pc/me/collection/mixed 并识别 1000016 登录失效', async () => {
        const qishui = new Providers().get('qishui')
        const fetchMock = vi.fn(async (url) => {
            const href = String(url)
            if (href.includes('/luna/pc/me/playlist')) {
                return {
                    ok: true,
                    text: async () => JSON.stringify({
                        playlists: [
                            {
                                id: 'pl-like',
                                title: '我喜欢的音乐',
                                is_default: true,
                                count_tracks: 12,
                                url_cover: { uri: 'img/a', url_list: ['https://p3.douyinpic.com/'], template_prefix: 'tplv-luna' },
                                owner: { id: 'u1', nickname: '汽水君' },
                            },
                            {
                                id: 'pl-my',
                                title: '开车歌单',
                                is_private: true,
                                count_tracks: 8,
                                owner: { id: 'u1', nickname: '汽水君' },
                            },
                        ],
                    }),
                }
            }
            if (href.includes('/luna/pc/me/collection/mixed')) {
                return {
                    ok: true,
                    text: async () => JSON.stringify({
                        mixed_collections: [
                            { item_type: 'playlist', playlist: { id: 'pl-col', title: '收藏精选', count_tracks: 50, owner: { id: 'u2', nickname: '达人' } } },
                            { item_type: 'track', track: { id: 't1', name: '单曲忽略' } },
                        ],
                    }),
                }
            }
            if (href.includes('/luna/pc/me')) {
                return {
                    ok: true,
                    text: async () => JSON.stringify({
                        my_info: {
                            id: 'u1',
                            nickname: '汽水君',
                            signature: '听歌中',
                            vip_stage: 'svip',
                            count_following: 5,
                            count_followed: 9,
                            count_created_playlists: 2,
                            count_collected_playlists: 1,
                        },
                    }),
                }
            }
            throw new Error(`unexpected qishui url: ${href}`)
        })
        vi.stubGlobal('fetch', fetchMock)

        const cookie = 'sessionid=valid-qishui-session'
        const profile = await qishui.handle('user_profile', '', cookie)
        expect(profile).toMatchObject({
            platform: 'qishui',
            userId: 'u1',
            nickname: '汽水君',
            signature: '听歌中',
            isVip: true,
            isSvip: true,
            stats: { follows: 5, fans: 9, createdPlaylistCount: 2, collectedPlaylistCount: 1 },
        })

        const playlists = await qishui.handle('user_playlist', 'all', cookie)
        expect(playlists.map((p) => [p.id, p.category, p.isPrivate])).toEqual([
            ['pl-like', 'liked', false],
            ['pl-my', 'created', true],
            ['pl-col', 'collected', false],
        ])
        expect(playlists[0].pic).toBe('https://p3.douyinpic.com/img/a~tplv-luna-crop-center:192:192.jpg')

        // 模拟 1000016 登录失效
        vi.stubGlobal('fetch', vi.fn(async () => ({
            ok: true,
            text: async () => JSON.stringify({
                status_code: 1000016,
                status_info: { status_msg: '登录状态已失效，请重新登录' },
            }),
        })))
        await expect(qishui.handle('user_playlist', '', cookie)).rejects.toMatchObject({
            code: 'MUSIC_ACCOUNT_INVALID',
        })
    })

    it('酷狗音乐：RSA 加密与原生 RSA_NO_PADDING 逐字节一致，并支持 user_profile、user_playlist 与鉴权私密歌单', async () => {
        const payload = { token: 'kg-token', clienttime: 1700000000 }
        const plain = Buffer.from(JSON.stringify(payload), 'utf8')
        const padded = Buffer.alloc(128)
        plain.copy(padded, 0)
        const expectedHex = crypto.publicEncrypt({ key: LITE_RSA_PEM, padding: crypto.constants.RSA_NO_PADDING }, padded).toString('hex')
        expect(encryptKugouRsa(payload, KUGOU_PROFILES.lite)).toBe(expectedHex)

        const kugou = new Providers().get('kugou')
        const fetchMock = vi.fn(async (url) => {
            const href = String(url)
            if (href.includes('/v3/get_my_info')) {
                return {
                    ok: true,
                    json: async () => ({
                        status: 1,
                        error_code: 0,
                        data: { userid: 9988, nickname: '酷狗君', pic: 'http://imge.kugou.com/{size}/a.jpg', descri: '签名', follows: 7, fans: 8 },
                    }),
                }
            }
            if (href.includes('/v1/get_union_vip')) {
                return { ok: true, json: async () => ({ status: 1, error_code: 0, data: { vip_type: 1, is_vip: 1 } }) }
            }
            if (href.includes('/v7/get_all_list')) {
                return {
                    ok: true,
                    json: async () => ({
                        status: 1,
                        error_code: 0,
                        data: {
                            info: [
                                { listid: 10, global_collection_id: 'collection_3_9988_10_0', name: '自建私密', count: 6, is_pri: 1, source: 1, list_create_userid: 9988, list_create_username: '酷狗君' },
                                { listid: 2, global_collection_id: 'collection_3_9988_2_0', name: '我喜欢', count: 18, is_pri: 0, source: 1, list_create_userid: 9988, list_create_username: '酷狗君' },
                                { listid: 20, global_collection_id: 'collection_3_7777_5_0', name: '他人歌单', count: 40, source: 2, list_create_userid: 7777, list_create_username: '作者B' },
                            ],
                        },
                    }),
                }
            }
            if (href.includes('/v2/get_other_list_file') && !href.includes('_nofilt')) {
                return { ok: true, json: async () => ({ status: 0, error_code: 20010, errmsg: 'private playlist' }) }
            }
            if (href.includes('/pubsongs/v2/get_other_list_file_nofilt')) {
                return {
                    ok: true,
                    json: async () => ({
                        status: 1,
                        error_code: 0,
                        data: {
                            count: 1,
                            songs: [{ hash: 'AABBCC', audio_name: '周杰伦 - 晴天', timelen: 269000 }],
                        },
                    }),
                }
            }
            throw new Error(`unexpected kugou url: ${href}`)
        })
        vi.stubGlobal('fetch', fetchMock)

        const cookie = 'token=kg-token; userid=9988; dfid=df1; KUGOU_API_MID=12345'
        const profile = await kugou.handle('user_profile', '', cookie)
        expect(profile).toMatchObject({
            platform: 'kugou',
            userId: '9988',
            nickname: '酷狗君',
            avatarUrl: 'https://imge.kugou.com/400/a.jpg',
            signature: '签名',
            isVip: true,
            stats: { follows: 7, fans: 8 },
        })

        const playlists = await kugou.handle('user_playlist', 'all', cookie)
        expect(playlists.map((p) => [p.id, p.category, p.isPrivate])).toEqual([
            ['collection_3_9988_2_0', 'liked', false],
            ['collection_3_9988_10_0', 'created', true],
            ['collection_3_7777_5_0', 'collected', false],
        ])

        const songs = await kugou.handle('playlist', 'collection_3_9988_10_0', cookie)
        expect(songs).toHaveLength(1)
        expect(songs[0]).toMatchObject({ id: 'aabbcc', title: '晴天', author: '周杰伦' })
    })

    it('QQ 音乐：过期 qqmusic_key 即使公开接口返回 code=0，也由严格登录态校验抛 MUSIC_ACCOUNT_INVALID', async () => {
        const tencent = new Providers().get('tencent')
        vi.spyOn(qrLogin, 'getVipLoginInfo').mockResolvedValue({ code: 0, data: { identity: { vip: 0 }, svip: 0 } })
        vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
            const body = JSON.parse(init.body)
            if (body.radio?.method === 'get_radio_track') {
                return { ok: true, json: async () => ({ code: 0, radio: { code: 1000 } }) }
            }
            return {
                ok: true,
                json: async () => ({
                    code: 0,
                    homepage: { code: 0, data: { Info: { BaseInfo: { Name: 'PublicUser', EncryptedUin: 'enc1', IsHost: 1 } } } },
                    created: { code: 0, data: { v_playlist: [] } },
                }),
            }
        }))

        const expiredCookie = 'uin=o3126197382; qqmusic_key=EXPIRED_KEY'
        await expect(tencent.handle('user_profile', '', expiredCookie)).rejects.toMatchObject({ code: 'MUSIC_ACCOUNT_INVALID' })
        await expect(tencent.handle('user_playlist', 'all', expiredCookie)).rejects.toMatchObject({ code: 'MUSIC_ACCOUNT_INVALID' })
        await expect(tencent.handle('playlist', 'fav:201', expiredCookie)).rejects.toMatchObject({ code: 'MUSIC_ACCOUNT_INVALID' })
    })

    it('汽水音乐：保留已签名完整头像 URL 不被重复拼接，并读取顶层 my_stats 关注/粉丝统计', async () => {
        const qishui = new Providers().get('qishui')
        const signedAvatar = 'https://p3-sign.douyinpic.com/aweme/1080x1080/aweme-avatar/tos-cn-i-abc.jpeg?lk3s=1&x-signature=sig&l=20261207'
        vi.stubGlobal('fetch', vi.fn(async () => ({
            ok: true,
            text: async () => JSON.stringify({
                status_code: 0,
                my_info: {
                    id: '190014',
                    nickname: 'Q呀',
                    larger_avatar_url: { uri: 'aweme-avatar/tos-cn-i-abc', urls: [signedAvatar] },
                    is_vip: false,
                    vip_stage: 'free',
                },
                my_stats: {
                    count_following: 211,
                    count_follower: 323,
                },
            }),
        })))

        const profile = await qishui.handle('user_profile', '', 'sessionid_ss=valid-qs')
        expect(profile).toMatchObject({
            platform: 'qishui',
            nickname: 'Q呀',
            avatarUrl: signedAvatar,
            stats: { follows: 211, fans: 323 },
        })
    })

    it('酷狗音乐：user_profile 与 user_playlist 将 20018/20017 登录失效或跨版本错配映射为 MUSIC_ACCOUNT_INVALID', async () => {
        const kugou = new Providers().get('kugou')
        vi.stubGlobal('fetch', vi.fn(async (url) => {
            const href = String(url)
            if (href.includes('/v3/get_my_info')) {
                return { ok: true, json: async () => ({ status: 0, error_code: 20018, errmsg: 'token expired' }) }
            }
            if (href.includes('/v1/get_union_vip')) {
                return { ok: true, json: async () => ({ status: 0, error_code: 20018 }) }
            }
            if (href.includes('/v7/get_all_list')) {
                return { ok: true, json: async () => ({ status: 0, error_code: 20017 }) }
            }
            throw new Error(`unexpected kugou url: ${href}`)
        }))

        const cookie = 'KUGOU_API_PLATFORM=lite; token=std-token; userid=1991974297; dfid=df1'
        await expect(kugou.handle('user_profile', '', cookie)).rejects.toMatchObject({ code: 'MUSIC_ACCOUNT_INVALID' })
        await expect(kugou.handle('user_playlist', 'all', cookie)).rejects.toMatchObject({ code: 'MUSIC_ACCOUNT_INVALID' })
    })

    it('网易云云盘：支持 user_cloud 曲目映射、未匹配自传音频兜底及 301 登录失效映射', async () => {
        const app = createTestApp()
        const netease = new Providers().get('netease')
        expect(netease.support_type).toContain('user_cloud')

        vi.stubGlobal('fetch', vi.fn(async (url) => {
            const href = String(url)
            if (href.includes('/weapi/v1/cloud/get')) {
                return {
                    ok: true,
                    json: async () => ({
                        code: 200,
                        count: 2,
                        size: '52428800',
                        maxSize: '107374182400',
                        hasMore: false,
                        data: [
                            {
                                songId: 186016,
                                songName: '晴天',
                                artist: '周杰伦',
                                album: '叶惠美',
                                fileSize: 31457280,
                                bitrate: 999,
                                addTime: 1700000000000,
                                simpleSong: {
                                    id: 186016,
                                    name: '晴天',
                                    ar: [{ name: '周杰伦' }],
                                    al: { name: '叶惠美', picUrl: 'http://p1.music.126.net/qingtian.jpg' },
                                    dt: 269000,
                                },
                            },
                            {
                                songId: 999000111,
                                songName: '',
                                fileName: '私人翻唱Demo.flac',
                                artist: '未知',
                                album: '未知',
                                fileSize: 20971520,
                                bitrate: 900,
                                simpleSong: null,
                            },
                        ],
                    }),
                }
            }
            throw new Error(`unexpected url: ${href}`)
        }))

        const res = await app.request('/admin/openmusic?server=netease&type=user_cloud', {
            headers: {
                Authorization: 'Bearer test-token',
                'X-OpenMusic-Cookie': 'MUSIC_U=valid-cloud-cookie',
            },
        })
        expect(res.status).toBe(200)
        const payload = await res.json()
        expect(payload).toMatchObject({
            platform: 'netease',
            total: 2,
            size: 52428800,
            maxSize: 107374182400,
            hasMore: false,
        })
        expect(payload.songs).toHaveLength(2)
        expect(payload.songs[0]).toMatchObject({
            id: '186016',
            title: '晴天',
            author: '周杰伦',
            album: '叶惠美',
            pic: 'https://p1.music.126.net/qingtian.jpg',
            duration: 269000,
            isCloud: true,
            source: 'netease',
        })
        expect(payload.songs[1]).toMatchObject({
            id: '999000111',
            title: '私人翻唱Demo',
            author: '未知歌手',
            album: '',
            pic: '',
            isCloud: true,
            source: 'netease',
        })

        // 缺少 MUSIC_U 或上游 301 返回 422 MUSIC_ACCOUNT_INVALID
        const missingMusicU = await app.request('/admin/openmusic?server=netease&type=user_cloud', {
            headers: {
                Authorization: 'Bearer test-token',
                'X-OpenMusic-Cookie': 'NMTID=only-anon',
            },
        })
        expect(missingMusicU.status).toBe(422)
        expect(await missingMusicU.json()).toMatchObject({ code: 'MUSIC_ACCOUNT_INVALID' })

        vi.stubGlobal('fetch', vi.fn(async () => ({
            ok: true,
            json: async () => ({ code: 301, msg: '需要登录' }),
        })))
        await expect(netease.handle('user_cloud', '', 'MUSIC_U=expired')).rejects.toMatchObject({
            code: 'MUSIC_ACCOUNT_INVALID',
        })
    })

    it('网易云云盘：突破 500 条限制并支持超过 500 首并发有序拉取、显式分页与中途异常降级', async () => {
        const app = createTestApp()
        const netease = new Providers().get('netease')
        const totalSongs = 650

        const makeCloudItem = (idx) => ({
            songId: 100000 + idx,
            songName: `云盘曲目 ${idx + 1}`,
            artist: `歌手 ${idx + 1}`,
            album: `专辑 ${idx + 1}`,
            fileSize: 10_000_000,
            bitrate: 320,
            simpleSong: {
                id: 100000 + idx,
                name: `云盘曲目 ${idx + 1}`,
                ar: [{ name: `歌手 ${idx + 1}` }],
                al: { name: `专辑 ${idx + 1}`, picUrl: `https://p1.music.126.net/${idx}.jpg` },
                dt: 210000,
            },
        })

        // 模拟 NetEase /weapi/v1/cloud/get 分页：通过自定义 request mock 验证并发波次顺序与显式 offset/limit
        const weapiCalls = []
        let pageIdx = 0
        vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
            const callNo = pageIdx++
            // 顺序按 0, 200, 400, 600 返回对应切片；为验证并发保序，故意让第 2 页比第 3 页慢一点
            const offsets = [0, 200, 400, 600]
            const offset = offsets[callNo] ?? 600
            const limit = callNo === 3 ? 50 : 200
            weapiCalls.push({ callNo, offset, limit, bodyLen: String(init?.body || '').length })
            if (callNo === 1) {
                await new Promise((resolve) => setTimeout(resolve, 25))
            }
            const end = Math.min(totalSongs, offset + limit)
            const data = []
            for (let i = offset; i < end; i += 1) data.push(makeCloudItem(i))
            return {
                ok: true,
                json: async () => ({
                    code: 200,
                    count: totalSongs,
                    size: '16213501542',
                    maxSize: '107374182400',
                    hasMore: end < totalSongs,
                    data,
                }),
            }
        }))

        const fullRes = await app.request('/admin/openmusic?server=netease&type=user_cloud', {
            headers: {
                Authorization: 'Bearer test-token',
                'X-OpenMusic-Cookie': 'MUSIC_U=valid-cloud-cookie',
            },
        })
        expect(fullRes.status).toBe(200)
        const fullPayload = await fullRes.json()
        expect(fullPayload.songs).toHaveLength(650)
        expect(fullPayload.total).toBe(650)
        expect(fullPayload.offset).toBe(0)
        expect(fullPayload.nextOffset).toBe(650)
        expect(fullPayload.hasMore).toBe(false)
        // 验证并发回包仍严格按页序排列（第 1 页在前，第 4 页在末）
        expect(fullPayload.songs[0].id).toBe('100000')
        expect(fullPayload.songs[200].id).toBe('100200')
        expect(fullPayload.songs[649].id).toBe('100649')
        expect(weapiCalls).toHaveLength(4)

        // 显式分页 offset=200&limit=250（走 200 + 50 两页）
        let pagedCall = 0
        vi.stubGlobal('fetch', vi.fn(async () => {
            const idx = pagedCall++
            const start = idx === 0 ? 200 : 400
            const count = idx === 0 ? 200 : 50
            const data = Array.from({ length: count }, (_, i) => makeCloudItem(start + i))
            return {
                ok: true,
                json: async () => ({
                    code: 200,
                    count: totalSongs,
                    size: '16213501542',
                    maxSize: '107374182400',
                    hasMore: start + count < totalSongs,
                    data,
                }),
            }
        }))
        const pagedRes = await app.request('/admin/openmusic?server=netease&type=user_cloud&offset=200&limit=250', {
            headers: {
                Authorization: 'Bearer test-token',
                'X-OpenMusic-Cookie': 'MUSIC_U=valid-cloud-cookie',
            },
        })
        expect(pagedRes.status).toBe(200)
        const pagedPayload = await pagedRes.json()
        expect(pagedPayload.songs).toHaveLength(250)
        expect(pagedPayload.offset).toBe(200)
        expect(pagedPayload.nextOffset).toBe(450)
        expect(pagedPayload.total).toBe(650)
        expect(pagedPayload.hasMore).toBe(true)

        // 非法分页参数拦截
        const badLimit = await app.request('/admin/openmusic?server=netease&type=user_cloud&limit=5001', {
            headers: {
                Authorization: 'Bearer test-token',
                'X-OpenMusic-Cookie': 'MUSIC_U=valid-cloud-cookie',
            },
        })
        expect(badLimit.status).toBe(400)

        // 中途某页遇到临时错误时保留已拉取曲目并标记 hasMore=true
        let failCall = 0
        vi.stubGlobal('fetch', vi.fn(async () => {
            const idx = failCall++
            if (idx === 0) {
                return {
                    ok: true,
                    json: async () => ({
                        code: 200,
                        count: 450,
                        size: '100',
                        maxSize: '1000',
                        hasMore: true,
                        data: Array.from({ length: 200 }, (_, i) => makeCloudItem(i)),
                    }),
                }
            }
            return {
                ok: true,
                json: async () => ({ code: 405, message: '操作频繁' }),
            }
        }))
        const partial = await netease.handle('user_cloud', '', 'MUSIC_U=valid-cloud-cookie')
        expect(partial.songs).toHaveLength(200)
        expect(partial.total).toBe(450)
        expect(partial.nextOffset).toBe(200)
        expect(partial.hasMore).toBe(true)
    })
})
