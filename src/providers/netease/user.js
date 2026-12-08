import { request } from './util.js'

const text = (value) => String(value ?? '').trim()
const httpsUrl = (value) => text(value).replace(/^http:\/\//i, 'https://')

const parseCookieString = (cookieString = '') => {
    const cookies = {}
    String(cookieString || '').split(';').forEach((item) => {
        const idx = item.indexOf('=')
        if (idx <= 0) return
        const key = item.slice(0, idx).trim()
        const value = item.slice(idx + 1).trim()
        if (key && value) cookies[key] = value
    })
    return cookies
}

const detectSvip = (...sources) => sources.some((source) => {
    if (!source || typeof source !== 'object') return false
    return source.isSvip === true
        || source.is_svip === true
        || source.isSuperVip === true
        || source.is_super_vip === true
        || source.svip === true
        || source.superVip === true
        || source.super_vip === true
        || Number(source.svipType || source.svip_type || source.superVipType || source.super_vip_type) > 0
        || ['svip', 'supervip'].includes(String(source.vipStage || source.vip_stage || source.vipLevelName || source.vip_level_name || '').toLowerCase().replace(/[ _-]/g, ''))
})

const invalidAccountError = (message = '网易云账号登录已失效，请重新登录') =>
    Object.assign(new Error(message), { code: 'MUSIC_ACCOUNT_INVALID' })

const fetchNeteaseAccount = async (cookie = '') => {
    const parsed = parseCookieString(cookie)
    if (!parsed.MUSIC_U) {
        throw invalidAccountError('网易云 Cookie 缺少 MUSIC_U 登录凭证')
    }
    const res = await request(
        'POST',
        'https://music.163.com/weapi/w/nuser/account/get',
        {},
        { crypto: 'weapi', cookie }
    )
    if (Number(res?.code) === 301 || !res?.account?.id) {
        throw invalidAccountError(res?.message || res?.msg || '网易云账号登录已失效，请重新登录')
    }
    if (Number(res?.code) !== 200) {
        throw new Error(res?.message || res?.msg || `网易云账号接口返回异常 (${res?.code})`)
    }
    return res
}

export const normalizeUserPlaylistFilter = (value = '') => {
    const filter = text(value).toLowerCase()
    if (['liked', 'created', 'collected', 'all'].includes(filter)) return filter
    return 'all'
}

export const filterUserPlaylists = (playlists = [], filter = 'all') => {
    const mode = normalizeUserPlaylistFilter(filter)
    if (mode === 'liked') return playlists.filter((item) => item.category === 'liked' || item.isLiked)
    if (mode === 'created') return playlists.filter((item) => item.category === 'created' || item.category === 'liked')
    if (mode === 'collected') return playlists.filter((item) => item.category === 'collected')
    return playlists
}

export const map_user_playlist = (playlist = {}) => {
    const id = text(playlist.id)
    if (!id) return null
    const isLiked = Number(playlist.specialType) === 5
    const category = isLiked ? 'liked' : (playlist.subscribed ? 'collected' : 'created')
    return {
        id,
        title: text(playlist.name) || (isLiked ? '我喜欢的音乐' : '未命名歌单'),
        author: text(playlist.creator?.nickname),
        pic: httpsUrl(playlist.coverImgUrl),
        url: id,
        trackCount: Number(playlist.trackCount || 0) || 0,
        category,
        isLiked,
        isPrivate: Number(playlist.privacy) === 10,
        source: 'netease',
    }
}

export const get_user_profile = async (cookie = '') => {
    const accountRes = await fetchNeteaseAccount(cookie)
    const uid = accountRes.account?.id || accountRes.profile?.userId
    const [detailSettled, subcountSettled] = await Promise.allSettled([
        request('POST', `https://music.163.com/weapi/v1/user/detail/${uid}`, {}, { crypto: 'weapi', cookie }),
        request('POST', 'https://music.163.com/weapi/subcount', {}, { crypto: 'weapi', cookie }),
    ])
    const detail = detailSettled.status === 'fulfilled' && Number(detailSettled.value?.code) === 200
        ? detailSettled.value
        : null
    const subcount = subcountSettled.status === 'fulfilled' && Number(subcountSettled.value?.code) === 200
        ? subcountSettled.value
        : null

    const profile = detail?.profile || accountRes.profile || {}
    const vipType = Number(profile.vipType ?? accountRes.profile?.vipType ?? 0) || 0
    const isSvip = detectSvip(profile, accountRes.profile, accountRes.account)
    const isVip = isSvip || vipType > 0

    const stats = {}
    if (detail?.level !== undefined) stats.level = Number(detail.level) || 0
    if (detail?.listenSongs !== undefined) stats.listenSongs = Number(detail.listenSongs) || 0
    if (detail?.createDays !== undefined) stats.createDays = Number(detail.createDays) || 0
    if (profile.follows !== undefined) stats.follows = Number(profile.follows) || 0
    if (profile.followeds !== undefined) stats.fans = Number(profile.followeds) || 0
    if (subcount?.createdPlaylistCount !== undefined) {
        stats.createdPlaylistCount = Number(subcount.createdPlaylistCount) || 0
    } else if (profile.playlistCount !== undefined) {
        stats.createdPlaylistCount = Number(profile.playlistCount) || 0
    }
    if (subcount?.subPlaylistCount !== undefined) {
        stats.collectedPlaylistCount = Number(subcount.subPlaylistCount) || 0
    }

    return {
        platform: 'netease',
        userId: String(uid),
        nickname: text(profile.nickname || accountRes.profile?.nickname) || '网易云用户',
        avatarUrl: httpsUrl(profile.avatarUrl || accountRes.profile?.avatarUrl),
        signature: text(profile.signature || accountRes.profile?.signature),
        vipType,
        isVip,
        isSvip,
        canPlayVip: isVip,
        canPlaySvip: isSvip,
        stats,
    }
}

export const get_user_playlists = async (filter = '', cookie = '') => {
    const accountRes = await fetchNeteaseAccount(cookie)
    const uid = accountRes.account?.id || accountRes.profile?.userId
    const pageSize = 100
    const maxPages = 5
    const items = []
    const seen = new Set()

    for (let page = 0; page < maxPages; page += 1) {
        const res = await request(
            'POST',
            'https://music.163.com/weapi/user/playlist',
            {
                uid,
                limit: pageSize,
                offset: page * pageSize,
                includeVideo: true,
            },
            { crypto: 'weapi', cookie }
        )
        if (Number(res?.code) === 301) {
            throw invalidAccountError(res?.message || res?.msg || '网易云账号登录已失效，请重新登录')
        }
        if (Number(res?.code) !== 200) {
            throw new Error(res?.message || res?.msg || `网易云个人歌单接口返回异常 (${res?.code})`)
        }
        const batch = Array.isArray(res?.playlist) ? res.playlist : []
        for (const raw of batch) {
            const mapped = map_user_playlist(raw)
            if (mapped && !seen.has(mapped.id)) {
                seen.add(mapped.id)
                items.push(mapped)
            }
        }
        if (!res?.more || batch.length < pageSize) break
    }

    return filterUserPlaylists(items, filter)
}

const MAX_USER_CLOUD_SONGS = 5000
const USER_CLOUD_PAGE_SIZE = 200
const USER_CLOUD_CONCURRENCY = 4

export const map_user_cloud_song = (item = {}) => {
    if (!item || typeof item !== 'object') return null
    const simple = item.simpleSong && typeof item.simpleSong === 'object' ? item.simpleSong : {}
    const id = text(item.songId || simple.id)
    if (!/^\d+$/.test(id)) return null

    const rawFileTitle = text(item.fileName).replace(/\.[^.]{1,10}$/, '')
    const title = text(item.songName || simple.name || rawFileTitle) || '未知歌曲'

    const simpleArtists = Array.isArray(simple.ar)
        ? simple.ar.map((artist) => text(artist?.name)).filter(Boolean).join(' / ')
        : ''
    const rawArtist = text(item.artist)
    const artist = simpleArtists || (rawArtist && rawArtist !== '未知' ? rawArtist : '') || '未知歌手'

    const rawAlbum = text(item.album)
    const album = text(simple.al?.name) || (rawAlbum && rawAlbum !== '未知' ? rawAlbum : '')
    const pic = httpsUrl(simple.al?.picUrl || item.picUrl)
    const duration = Number(simple.dt || 0) || 0
    const fileSize = Number(item.fileSize || 0) || 0
    const bitrate = Number(item.bitrate || 0) || 0
    const addTime = Number(item.addTime || 0) || 0

    return {
        id,
        title,
        author: artist,
        album,
        pic,
        ...(duration > 0 ? { duration } : {}),
        ...(fileSize > 0 ? { fileSize } : {}),
        ...(bitrate > 0 ? { bitrate } : {}),
        ...(addTime > 0 ? { addTime } : {}),
        isCloud: true,
        url: id,
        lrc: id,
        source: 'netease',
    }
}

const fetch_user_cloud_page = async (cookie, limit, offset) => {
    const res = await request(
        'POST',
        'https://music.163.com/weapi/v1/cloud/get',
        { limit, offset },
        { crypto: 'weapi', cookie }
    )
    const code = Number(res?.code)
    if (code === 301) {
        throw invalidAccountError(res?.message || res?.msg || '网易云账号登录已失效，请重新登录')
    }
    if (code !== 200) {
        throw new Error(res?.message || res?.msg || `网易云云盘接口返回异常 (${code})`)
    }
    return {
        total: Number(res?.count ?? 0) || 0,
        size: Number(res?.size ?? 0) || 0,
        maxSize: Number(res?.maxSize ?? 0) || 0,
        hasMore: Boolean(res?.hasMore),
        batch: Array.isArray(res?.data) ? res.data : [],
    }
}

export const get_user_cloud = async (cookie = '', options = {}) => {
    const parsed = parseCookieString(cookie)
    if (!parsed.MUSIC_U) {
        throw invalidAccountError('网易云 Cookie 缺少 MUSIC_U 登录凭证')
    }
    const requestedLimit = Number(options.limit ?? options.maxSongs)
    const maxSongs = Math.max(
        1,
        Math.min(MAX_USER_CLOUD_SONGS, Number.isFinite(requestedLimit) && requestedLimit > 0 ? requestedLimit : MAX_USER_CLOUD_SONGS)
    )
    const initialOffset = Math.max(0, Number(options.offset) || 0)

    const songs = []
    const seen = new Set()
    let rawConsumed = 0
    let stoppedEarly = false

    const appendBatch = (batch) => {
        for (const raw of batch) {
            if (songs.length >= maxSongs) break
            rawConsumed += 1
            const mapped = map_user_cloud_song(raw)
            if (mapped && !seen.has(mapped.id)) {
                seen.add(mapped.id)
                songs.push(mapped)
            }
        }
    }

    const firstLimit = Math.min(USER_CLOUD_PAGE_SIZE, maxSongs)
    const firstPage = await fetch_user_cloud_page(cookie, firstLimit, initialOffset)
    const total = firstPage.total
    const size = firstPage.size
    const maxSize = firstPage.maxSize
    let lastHasMore = firstPage.hasMore
    appendBatch(firstPage.batch)

    if (lastHasMore && firstPage.batch.length > 0 && songs.length < maxSongs) {
        if (total > initialOffset + rawConsumed) {
            const targetTotal = Math.min(total - initialOffset, maxSongs)
            const jobs = []
            for (let rel = rawConsumed; rel < targetTotal; rel += USER_CLOUD_PAGE_SIZE) {
                jobs.push({
                    offset: initialOffset + rel,
                    limit: Math.min(USER_CLOUD_PAGE_SIZE, targetTotal - rel),
                })
            }
            for (let i = 0; i < jobs.length && songs.length < maxSongs; i += USER_CLOUD_CONCURRENCY) {
                const wave = jobs.slice(i, i + USER_CLOUD_CONCURRENCY)
                const outcomes = await Promise.allSettled(
                    wave.map((job) => fetch_user_cloud_page(cookie, job.limit, job.offset))
                )
                let waveHalted = false
                for (const outcome of outcomes) {
                    if (outcome.status === 'rejected') {
                        if (outcome.reason?.code === 'MUSIC_ACCOUNT_INVALID') {
                            throw outcome.reason
                        }
                        stoppedEarly = true
                        waveHalted = true
                        break
                    }
                    const pageRes = outcome.value
                    appendBatch(pageRes.batch)
                    lastHasMore = pageRes.hasMore
                    if (!pageRes.hasMore || pageRes.batch.length === 0 || songs.length >= maxSongs) {
                        waveHalted = true
                        break
                    }
                }
                if (waveHalted) break
            }
        } else {
            while (lastHasMore && songs.length < maxSongs) {
                const remaining = maxSongs - songs.length
                const nextLimit = Math.min(USER_CLOUD_PAGE_SIZE, remaining)
                try {
                    const pageRes = await fetch_user_cloud_page(cookie, nextLimit, initialOffset + rawConsumed)
                    if (pageRes.batch.length === 0) {
                        lastHasMore = false
                        break
                    }
                    appendBatch(pageRes.batch)
                    lastHasMore = pageRes.hasMore
                    if (pageRes.batch.length < nextLimit) break
                } catch (error) {
                    if (error?.code === 'MUSIC_ACCOUNT_INVALID') throw error
                    stoppedEarly = true
                    break
                }
            }
        }
    }

    const nextOffset = initialOffset + rawConsumed
    const hitCap = songs.length >= maxSongs
    const hasMore = stoppedEarly
        ? true
        : (hitCap ? (Boolean(lastHasMore) || nextOffset < total) : Boolean(lastHasMore))
    const totalCount = (!hasMore && !stoppedEarly)
        ? Math.max(initialOffset + songs.length, rawConsumed > 0 ? nextOffset : total)
        : Math.max(total, nextOffset, initialOffset + songs.length)
    return {
        platform: 'netease',
        songs,
        total: totalCount,
        size,
        maxSize,
        offset: initialOffset,
        nextOffset,
        hasMore,
    }
}

export const set_user_favorite = async (trackId, like, cookie = '') => {
    const parsed = parseCookieString(cookie)
    if (!parsed.MUSIC_U) {
        throw invalidAccountError('网易云 Cookie 缺少 MUSIC_U 登录凭证')
    }
    const cleanId = text(trackId)
    if (!/^\d+$/.test(cleanId)) {
        throw Object.assign(new Error('网易云歌曲 ID 无效'), { status: 400, code: 'INVALID_SONG_ID' })
    }
    const targetLike = Boolean(like)
    const numericId = Number(cleanId)
    const res = await request(
        'POST',
        'https://music.163.com/weapi/radio/like',
        { alg: 'itembased', trackId: numericId, like: targetLike, time: 3 },
        { crypto: 'weapi', cookie }
    )
    const code = Number(res?.code)
    if (code === 301) {
        throw invalidAccountError(res?.message || res?.msg || '网易云账号登录已失效，请重新登录')
    }
    if (code === 200) {
        return {
            success: true,
            platform: 'netease',
            id: cleanId,
            liked: targetLike,
            ...(res?.playlistId ? { playlistId: String(res.playlistId) } : {}),
        }
    }

    // 部分特殊曲目 /radio/like 返回 500，尝试通过用户「我喜欢的音乐」歌单增删兜底
    if (code === 500) {
        try {
            const likedPlaylists = await get_user_playlists('liked', cookie)
            const likedPid = likedPlaylists?.[0]?.id
            if (likedPid) {
                const manip = await request(
                    'POST',
                    'https://music.163.com/weapi/playlist/manipulate/tracks',
                    {
                        op: targetLike ? 'add' : 'del',
                        pid: likedPid,
                        trackIds: JSON.stringify([numericId]),
                        imme: 'true',
                    },
                    { crypto: 'weapi', cookie }
                )
                const manipCode = Number(manip?.code)
                if (manipCode === 301) {
                    throw invalidAccountError(manip?.message || manip?.msg || '网易云账号登录已失效，请重新登录')
                }
                if (manipCode === 200 || (targetLike && manipCode === 502)) {
                    return {
                        success: true,
                        platform: 'netease',
                        id: cleanId,
                        liked: targetLike,
                        playlistId: String(likedPid),
                    }
                }
            }
        } catch (fallbackError) {
            if (fallbackError?.code === 'MUSIC_ACCOUNT_INVALID') throw fallbackError
        }
    }

    throw Object.assign(
        new Error(res?.message || res?.msg || `网易云${targetLike ? '加入' : '取消'}喜欢被平台拒绝 (${code})`),
        { status: 422, code: 'FAVORITE_SYNC_REJECTED' }
    )
}
