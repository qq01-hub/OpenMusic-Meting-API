import { getVipLoginInfo } from './qr_login.js'

const MUSICU_URL = 'https://u.y.qq.com/cgi-bin/musicu.fcg'
const MOBILE_CT = 11
const MOBILE_CV = 14090008
const QQ_MOBILE_UA = `QQMusic ${MOBILE_CV}(android 10)`
export const TENCENT_AUTH_INVALID_CODES = new Set([1000, 104400, 104401])

const text = (value) => String(value ?? '').trim()
const httpsUrl = (value) => text(value).replace(/^http:\/\//i, 'https://')

export const stripTencentNumericUin = (uin = '') => text(uin).replace(/^o/i, '').replace(/\D/g, '')

export const parseTencentCookie = (cookieString = '') => {
    const cookies = {}
    String(cookieString || '').split(';').forEach((item) => {
        const idx = item.indexOf('=')
        if (idx <= 0) return
        const key = item.slice(0, idx).trim()
        const value = item.slice(idx + 1).trim()
        if (key && value) cookies[key] = value
    })
    const uin = cookies.uin || cookies.wxuin || ''
    const numUin = stripTencentNumericUin(uin)
    const musickey = cookies.qqmusic_key || cookies.qm_keyst || ''
    const euin = cookies.euin || ''
    const loginType = Number(cookies.tmeLoginType || cookies.login_type || (musickey.startsWith('W_X') ? 1 : 2)) || 2
    const deviceCookie = cookies.psrf_qqdevice || ''
    return { raw: cookieString, cookies, uin, numUin, musickey, euin, loginType, deviceCookie }
}

const invalidAccountError = (message = 'QQ 音乐账号登录已失效，请重新登录') =>
    Object.assign(new Error(message), { code: 'MUSIC_ACCOUNT_INVALID' })

export const buildTencentAuthComm = (auth) => ({
    cv: MOBILE_CV,
    v: MOBILE_CV,
    ct: MOBILE_CT,
    tmeAppID: 'qqmusic',
    format: 'json',
    inCharset: 'utf-8',
    outCharset: 'utf-8',
    uid: auth.numUin || '0',
    uin: auth.numUin || '0',
    qq: auth.numUin || '0',
    authst: auth.musickey || '',
    tmeLoginType: auth.loginType || 2,
    loginUin: auth.numUin || '0',
})

export const verifyTencentSession = async (auth, rawCookie = '') => {
    if (!auth?.numUin || !auth?.musickey) {
        throw invalidAccountError('QQ 音乐 Cookie 缺少有效的 uin 或 qqmusic_key')
    }
    let result
    try {
        const response = await fetch(MUSICU_URL, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Origin: 'https://y.qq.com',
                Referer: 'https://y.qq.com/',
                'User-Agent': 'Mozilla/5.0',
                ...(rawCookie ? { Cookie: rawCookie } : {}),
            },
            body: JSON.stringify({
                // 不传 tmeLoginType，触发 MbTrackRadioSvr 对 authst 做严格登录态校验
                comm: {
                    uin: auth.numUin,
                    format: 'json',
                    ct: MOBILE_CT,
                    cv: MOBILE_CV,
                    authst: auth.musickey,
                },
                radio: {
                    module: 'music.radioProxy.MbTrackRadioSvr',
                    method: 'get_radio_track',
                    param: { id: 99, num: 1, from: 0, scene: 0, song_ids: [] },
                },
            }),
            signal: AbortSignal.timeout(15_000),
        })
        if (!response.ok) return
        result = await response.json()
    } catch {
        // 网络抖动时不误判为账号失效
        return
    }
    if (TENCENT_AUTH_INVALID_CODES.has(Number(result?.code))
        || TENCENT_AUTH_INVALID_CODES.has(Number(result?.radio?.code))) {
        throw invalidAccountError()
    }
}

export const postTencentMusicu = async (requests, auth, rawCookie = '') => {
    const response = await fetch(MUSICU_URL, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Origin: 'https://y.qq.com',
            Referer: 'https://y.qq.com/',
            'User-Agent': QQ_MOBILE_UA,
            ...(rawCookie ? { Cookie: rawCookie } : {}),
        },
        body: JSON.stringify({
            comm: buildTencentAuthComm(auth),
            ...requests,
        }),
        signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) {
        throw Object.assign(new Error(`QQ 音乐接口返回 ${response.status}`), { status: response.status })
    }
    const result = await response.json()
    if (TENCENT_AUTH_INVALID_CODES.has(Number(result?.code))) {
        throw invalidAccountError()
    }
    return result
}

const assertSubResponseOk = (payload, label) => {
    const code = Number(payload?.code ?? -1)
    if (TENCENT_AUTH_INVALID_CODES.has(code)) {
        throw invalidAccountError()
    }
    if (code !== 0) {
        throw new Error(`${label}失败 (code=${code})`)
    }
    return payload?.data || {}
}

export const extractTencentHomepageProfile = (data = {}) => {
    const info = data?.Info || data?.info || {}
    const base = info.BaseInfo || info.baseInfo || {}
    const nickname = text(base.Name || base.name || info.Name)
    const avatarUrl = httpsUrl(base.BigAvatar || base.Avatar || base.avatar || info.HeadPic)
    const encryptedUin = text(base.EncryptedUin || base.encryptedUin || base.EncryptUin)
    const signature = text(info.Desc || info.desc || base.Desc || base.Signature)
    const follows = info.FollowNum?.Num !== undefined ? Number(info.FollowNum.Num) || 0 : undefined
    const fans = info.FansNum?.Num !== undefined ? Number(info.FansNum.Num) || 0 : undefined
    return {
        nickname,
        avatarUrl,
        encryptedUin,
        signature,
        isHost: Number(base.IsHost) === 1,
        follows,
        fans,
    }
}

const mapTencentVip = (data = {}, now = Math.floor(Date.now() / 1000)) => {
    const identity = data?.identity || data?.Identity || {}
    const expiryKeys = new Set([
        'svipendtime', 'svipexpiretime', 'svipend', 'svipexpire',
        'hugevipendtime', 'hugevipexpiretime', 'hugevipend', 'hugevipexpire',
    ])
    const findExpiry = (node, depth = 0) => {
        if (!node || typeof node !== 'object' || depth > 4) return 0
        for (const [key, value] of Object.entries(node)) {
            const normalized = String(key).toLowerCase().replace(/[^a-z0-9]/g, '')
            if (expiryKeys.has(normalized)) {
                let expiry = Number(value || 0)
                if (!Number.isFinite(expiry) && typeof value === 'string') {
                    const parsed = Date.parse(value.replace(' ', 'T') + (/[zZ]|[+-]\d{2}:?\d{2}$/.test(value) ? '' : '+08:00'))
                    expiry = Number.isFinite(parsed) ? parsed / 1000 : 0
                }
                if (Number.isFinite(expiry) && expiry > 0) return expiry > 100_000_000_000 ? expiry / 1000 : expiry
            }
            const nested = findExpiry(value, depth + 1)
            if (nested) return nested
        }
        return 0
    }
    const svipExpiry = findExpiry(data) || findExpiry(identity)
    const svipActive = !svipExpiry || svipExpiry > now
    const isSvip = svipActive && (Number(data?.svip || data?.SVip) > 0
        || Number(identity.HugeVip || identity.hugeVip || identity.huge_vip) > 0)
    const isVip = isSvip || Number(identity.vip || identity.Vip) > 0
    return { isVip, isSvip, vipType: isSvip ? 2 : isVip ? 1 : 0 }
}

const normalizeFilter = (value = '') => {
    const filter = text(value).toLowerCase()
    if (['liked', 'created', 'collected', 'all'].includes(filter)) return filter
    return 'all'
}

const filterPlaylists = (playlists = [], filter = 'all') => {
    const mode = normalizeFilter(filter)
    if (mode === 'liked') return playlists.filter((item) => item.category === 'liked' || item.isLiked)
    if (mode === 'created') return playlists.filter((item) => item.category === 'created' || item.category === 'liked')
    if (mode === 'collected') return playlists.filter((item) => item.category === 'collected')
    return playlists
}

export const mapTencentCreatedPlaylist = (item = {}, fallbackAuthor = '') => {
    if (!item || item.invalid === true) return null
    const dirId = Number(item.dirId ?? item.dirid ?? 0)
    const tid = text(item.tid ?? item.id)
    const hasTid = /^\d+$/.test(tid) && Number(tid) > 0
    const isLiked = dirId === 201
    const id = hasTid ? tid : (isLiked ? 'fav:201' : '')
    if (!id) return null
    return {
        id,
        title: text(item.dirName || item.name || item.title) || (isLiked ? '我喜欢' : '未命名歌单'),
        author: text(item.nick || fallbackAuthor),
        pic: httpsUrl(item.bigpicUrl || item.picUrl || item.albumPicUrl || item.picurl),
        url: id,
        trackCount: Number(item.songNum ?? item.songnum ?? 0) || 0,
        category: isLiked ? 'liked' : 'created',
        isLiked,
        isPrivate: Number(item.dirShow) === 0,
        source: 'tencent',
    }
}

export const mapTencentCollectedPlaylist = (item = {}) => {
    if (!item) return null
    const dirId = Number(item.dirId ?? item.dirid ?? 0)
    const tid = text(item.tid ?? item.id)
    const title = text(item.name || item.dirName || item.title)
    if (!/^\d+$/.test(tid) || Number(tid) <= 0) return null
    if (dirId === 0 || title === '歌单已删除') return null
    return {
        id: tid,
        title: title || '未命名歌单',
        author: text(item.nickname || item.nick),
        pic: httpsUrl(item.logo || item.albumPicUrl || item.picUrl || item.picurl),
        url: tid,
        trackCount: Number(item.songnum ?? item.songNum ?? 0) || 0,
        category: 'collected',
        isLiked: false,
        isPrivate: Number(item.dirShow) === 0,
        source: 'tencent',
    }
}

export const resolveTencentEuin = async (cookie = '') => {
    const auth = parseTencentCookie(cookie)
    if (auth.euin) return auth.euin
    if (!auth.numUin || !auth.musickey) return ''
    try {
        const res = await postTencentMusicu({
            homepage: {
                module: 'music.UnifiedHomepage.UnifiedHomepageSrv',
                method: 'GetHomepageHeader',
                param: { uin: auth.numUin, IsQueryTabDetail: 0 },
            },
        }, auth, cookie)
        if (Number(res?.homepage?.code) === 0) {
            return extractTencentHomepageProfile(res.homepage.data).encryptedUin
        }
    } catch {}
    return ''
}

export const get_user_profile = async (cookie = '') => {
    const auth = parseTencentCookie(cookie)
    if (!auth.numUin || !auth.musickey) {
        throw invalidAccountError('QQ 音乐 Cookie 缺少有效的 uin 或 qqmusic_key')
    }

    const requests = {
        homepage: {
            module: 'music.UnifiedHomepage.UnifiedHomepageSrv',
            method: 'GetHomepageHeader',
            param: { uin: auth.euin || auth.numUin, IsQueryTabDetail: 0 },
        },
        created: {
            module: 'music.musicasset.PlaylistBaseRead',
            method: 'GetPlaylistByUin',
            param: { uin: auth.numUin },
        },
    }
    if (auth.euin) {
        requests.collected = {
            module: 'music.musicasset.PlaylistFavRead',
            method: 'CgiGetPlaylistFavInfo',
            param: { uin: auth.euin, offset: 0, size: 1 },
        }
    }

    const [musicuRes, vipSettled] = await Promise.all([
        postTencentMusicu(requests, auth, cookie),
        getVipLoginInfo({
            uin: auth.uin,
            musickey: auth.musickey,
            loginType: auth.loginType,
            deviceCookie: auth.deviceCookie,
        }).catch(() => null),
        verifyTencentSession(auth, cookie),
    ])

    const hpData = assertSubResponseOk(musicuRes?.homepage, 'QQ 音乐个人信息')
    const profile = extractTencentHomepageProfile(hpData)
    const resolvedEuin = auth.euin || profile.encryptedUin

    const createdCode = Number(musicuRes?.created?.code ?? -1)
    if (TENCENT_AUTH_INVALID_CODES.has(createdCode)) throw invalidAccountError()
    const createdList = createdCode === 0 ? (musicuRes?.created?.data?.v_playlist || []) : []
    const validCreatedCount = createdList.filter((item) => item && item.invalid !== true).length

    let collectedCount
    if (musicuRes?.collected) {
        const colCode = Number(musicuRes.collected.code ?? -1)
        if (TENCENT_AUTH_INVALID_CODES.has(colCode)) throw invalidAccountError()
        if (colCode === 0) collectedCount = Number(musicuRes.collected.data?.total ?? 0) || 0
    } else if (resolvedEuin) {
        try {
            const colRes = await postTencentMusicu({
                collected: {
                    module: 'music.musicasset.PlaylistFavRead',
                    method: 'CgiGetPlaylistFavInfo',
                    param: { uin: resolvedEuin, offset: 0, size: 1 },
                },
            }, auth, cookie)
            if (Number(colRes?.collected?.code) === 0) {
                collectedCount = Number(colRes.collected.data?.total ?? 0) || 0
            }
        } catch {}
    }

    const membership = vipSettled?.code === 0 ? mapTencentVip(vipSettled.data) : { isVip: false, isSvip: false, vipType: 0 }
    const stats = {}
    if (profile.follows !== undefined) stats.follows = profile.follows
    if (profile.fans !== undefined) stats.fans = profile.fans
    if (createdCode === 0) stats.createdPlaylistCount = validCreatedCount
    if (collectedCount !== undefined) stats.collectedPlaylistCount = collectedCount

    return {
        platform: 'tencent',
        userId: auth.numUin,
        ...(resolvedEuin ? { encryptedUin: resolvedEuin } : {}),
        nickname: profile.nickname || 'QQ用户',
        avatarUrl: profile.avatarUrl,
        signature: profile.signature,
        vipType: membership.vipType,
        isVip: membership.isVip,
        isSvip: membership.isSvip,
        canPlayVip: membership.isVip,
        canPlaySvip: membership.isSvip,
        stats,
    }
}

export const get_user_playlists = async (filter = '', cookie = '') => {
    const auth = parseTencentCookie(cookie)
    if (!auth.numUin || !auth.musickey) {
        throw invalidAccountError('QQ 音乐 Cookie 缺少有效的 uin 或 qqmusic_key')
    }

    const mode = normalizeFilter(filter)
    const needCreated = mode !== 'collected'
    const needCollected = mode === 'all' || mode === 'collected'
    const pageSize = 100
    const maxPages = 5

    const initialRequests = {
        homepage: {
            module: 'music.UnifiedHomepage.UnifiedHomepageSrv',
            method: 'GetHomepageHeader',
            param: { uin: auth.euin || auth.numUin, IsQueryTabDetail: 0 },
        },
    }
    if (needCreated) {
        initialRequests.created = {
            module: 'music.musicasset.PlaylistBaseRead',
            method: 'GetPlaylistByUin',
            param: { uin: auth.numUin },
        }
    }
    if (needCollected && auth.euin) {
        initialRequests.collected = {
            module: 'music.musicasset.PlaylistFavRead',
            method: 'CgiGetPlaylistFavInfo',
            param: { uin: auth.euin, offset: 0, size: pageSize },
        }
    }

    const [firstRes] = await Promise.all([
        postTencentMusicu(initialRequests, auth, cookie),
        verifyTencentSession(auth, cookie),
    ])
    if (TENCENT_AUTH_INVALID_CODES.has(Number(firstRes?.homepage?.code))) throw invalidAccountError()
    const hpProfile = Number(firstRes?.homepage?.code) === 0
        ? extractTencentHomepageProfile(firstRes.homepage.data)
        : { nickname: '', encryptedUin: '' }
    const resolvedEuin = auth.euin || hpProfile.encryptedUin

    const results = []
    const seen = new Set()
    const pushUnique = (item) => {
        if (!item || seen.has(item.id)) return
        seen.add(item.id)
        results.push(item)
    }

    if (needCreated) {
        const createdData = assertSubResponseOk(firstRes?.created, 'QQ 音乐自建歌单')
        const rawCreated = Array.isArray(createdData.v_playlist) ? createdData.v_playlist : []
        const mapped = rawCreated
            .map((item) => mapTencentCreatedPlaylist(item, hpProfile.nickname))
            .filter(Boolean)
        mapped.sort((a, b) => Number(b.isLiked) - Number(a.isLiked))
        mapped.forEach(pushUnique)
    }

    if (needCollected && resolvedEuin) {
        let collectedData = null
        let offset = 0
        let page = 0
        if (firstRes?.collected) {
            collectedData = assertSubResponseOk(firstRes.collected, 'QQ 音乐收藏歌单')
        } else {
            const colRes = await postTencentMusicu({
                collected: {
                    module: 'music.musicasset.PlaylistFavRead',
                    method: 'CgiGetPlaylistFavInfo',
                    param: { uin: resolvedEuin, offset: 0, size: pageSize },
                },
            }, auth, cookie)
            collectedData = assertSubResponseOk(colRes?.collected, 'QQ 音乐收藏歌单')
        }

        while (collectedData && page < maxPages) {
            const list = Array.isArray(collectedData.v_list) ? collectedData.v_list : []
            list.map(mapTencentCollectedPlaylist).filter(Boolean).forEach(pushUnique)
            offset += list.length
            page += 1
            if (!Number(collectedData.hasmore) || list.length === 0 || page >= maxPages) break
            const nextRes = await postTencentMusicu({
                collected: {
                    module: 'music.musicasset.PlaylistFavRead',
                    method: 'CgiGetPlaylistFavInfo',
                    param: { uin: resolvedEuin, offset, size: pageSize },
                },
            }, auth, cookie)
            collectedData = assertSubResponseOk(nextRes?.collected, 'QQ 音乐收藏歌单')
        }
    }

    return filterPlaylists(results, mode)
}

const TENCENT_SONG_ID_CACHE_TTL_MS = 5 * 60 * 1000
const TENCENT_SONG_ID_CACHE_MAX = 512
const tencentSongIdCache = new Map()
let tencentSongIdCacheFetchRef = null

export const resolveTencentNumericSongInfo = async (songIdOrMid) => {
    const raw = text(songIdOrMid)
    if (!raw) {
        throw Object.assign(new Error('QQ 音乐歌曲 ID 无效'), { status: 400, code: 'INVALID_SONG_ID' })
    }
    if (/^\d+$/.test(raw)) {
        return { songId: Number(raw), songType: 0 }
    }
    if (tencentSongIdCacheFetchRef !== globalThis.fetch) {
        tencentSongIdCache.clear()
        tencentSongIdCacheFetchRef = globalThis.fetch
    }
    const cached = tencentSongIdCache.get(raw)
    if (cached && Date.now() - cached.at < TENCENT_SONG_ID_CACHE_TTL_MS) {
        return cached.value
    }
    const query = encodeURIComponent(JSON.stringify({
        songinfo: {
            method: 'get_song_detail_yqq',
            module: 'music.pf_song_detail_svr',
            param: { song_mid: raw },
        },
    }))
    const response = await fetch(`${MUSICU_URL}?data=${query}`, { signal: AbortSignal.timeout(15_000) })
    if (!response.ok) {
        throw Object.assign(new Error(`QQ 音乐歌曲详情接口返回 ${response.status}`), { status: response.status })
    }
    const detail = await response.json()
    const trackInfo = detail?.songinfo?.data?.track_info
    const songId = Number(trackInfo?.id || 0)
    const songType = Number(trackInfo?.type ?? 0) || 0
    if (!songId) {
        throw Object.assign(new Error('未找到对应的 QQ 音乐曲目'), { status: 404, code: 'SONG_NOT_FOUND' })
    }
    const resolved = { songId, songType }
    tencentSongIdCache.delete(raw)
    tencentSongIdCache.set(raw, { value: resolved, at: Date.now() })
    while (tencentSongIdCache.size > TENCENT_SONG_ID_CACHE_MAX) {
        const oldest = tencentSongIdCache.keys().next().value
        if (oldest === undefined) break
        tencentSongIdCache.delete(oldest)
    }
    return resolved
}

export const set_user_favorite = async (songIdOrMid, like, cookie = '') => {
    const auth = parseTencentCookie(cookie)
    if (!auth.numUin || !auth.musickey) {
        throw invalidAccountError('QQ 音乐 Cookie 缺少有效的 uin 或 qqmusic_key')
    }
    const targetLike = Boolean(like)
    const { songId, songType } = await resolveTencentNumericSongInfo(songIdOrMid)
    const res = await postTencentMusicu({
        req: {
            module: 'music.musicasset.PlaylistDetailWrite',
            method: targetLike ? 'AddSonglist' : 'DelSonglist',
            param: {
                dirId: 201,
                v_songInfo: [{ songType, songId }],
            },
        },
    }, auth, cookie)

    const sub = res?.req || {}
    const subCode = Number(sub.code ?? -1)
    if (TENCENT_AUTH_INVALID_CODES.has(subCode)) {
        throw invalidAccountError()
    }
    // DelSonglist 对本就不在「我喜欢」里的曲目返回 2001，按幂等成功处理
    if (!targetLike && subCode === 2001) {
        return {
            success: true,
            platform: 'tencent',
            id: text(songIdOrMid),
            songId,
            liked: false,
            dirId: 201,
            alreadyAbsent: true,
        }
    }
    if (subCode !== 0) {
        throw Object.assign(
            new Error(sub?.data?.msg || sub?.data?.retmsg || `QQ 音乐${targetLike ? '加入' : '取消'}喜欢失败 (code=${subCode})`),
            { status: 422, code: 'FAVORITE_SYNC_REJECTED' }
        )
    }
    return {
        success: true,
        platform: 'tencent',
        id: text(songIdOrMid),
        songId,
        liked: targetLike,
        dirId: 201,
    }
}
