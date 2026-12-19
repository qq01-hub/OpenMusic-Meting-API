import { changeUrlQuery } from "./util.js"

export const parseCookieString = (cookieString) => {
    if (!cookieString) return {}
    const cookies = {}
    cookieString.split(';').forEach(item => {
        const [key, value] = item.trim().split('=')
        if (key && value) {
            cookies[key] = value
        }
    })
    return cookies
}

const QQ_SEARCH_TIMEOUT_MS = 10000

const readSafeQQJson = async (response) => {
    if (!response || response.ok === false) return null
    if (typeof response.text === 'function') {
        const rawText = await response.text()
        const trimmed = String(rawText || '').trim()
        if (!trimmed) return null
        const unwrapped = trimmed.replace(/^[a-zA-Z0-9_$]+\(([\s\S]*)\)\s*;?$/, '$1').trim()
        try {
            return JSON.parse(unwrapped)
        } catch {
            return null
        }
    }
    if (typeof response.json === 'function') {
        try {
            return await response.json()
        } catch {
            return null
        }
    }
    return null
}

export const fetchQQSearch = async (query, searchType, cookie = '') => {
    const cookieObj = parseCookieString(cookie)
    const uin = cookieObj.uin || '0'
    const qqmusic_key = cookieObj.qqmusic_key || ''

    const data = {
        req: {
            method: 'DoSearchForQQMusicDesktop',
            module: 'music.search.SearchCgiService',
            param: {
                query,
                page_num: 1,
                num_per_page: 30,
                search_type: searchType,
            },
        },
        comm: {
            uin,
            format: 'json',
            ct: 24,
            cv: 0,
            authst: qqmusic_key,
        },
    }

    const url = changeUrlQuery({ data: JSON.stringify(data) }, 'https://u.y.qq.com/cgi-bin/musicu.fcg')
    const headers = { Referer: 'https://y.qq.com/', 'User-Agent': 'Mozilla/5.0', Cookie: cookie }
    const desktop = async () => {
        const result = await fetch(url, {
            headers,
            signal: AbortSignal.timeout(searchType === 2 ? 15000 : QQ_SEARCH_TIMEOUT_MS),
        })
        if (result?.ok === false) return null
        return readSafeQQJson(result)
    }

    const json = await desktop().catch(() => null)
    const body = json?.req?.data?.body || {}
    if (searchType === 0 && Array.isArray(body.song?.list) && body.song.list.length > 0) {
        return body
    }
    if (searchType === 3 && Array.isArray(body.songlist?.list) && body.songlist.list.length > 0) {
        return body
    }
    if (searchType === 2 && Array.isArray(body.album?.list) && body.album.list.length > 0) {
        return body
    }

    // 新版 Desktop 搜索偶尔返回 estimate_sum>0 但 list 为空，回退到仍可用的公开搜索接口。
    if (searchType === 3) {
        const legacyUrl = changeUrlQuery({
            remoteplace: 'txt.yqq.playlist',
            searchid: Date.now(),
            query,
            page_no: 0,
            num_per_page: 30,
            format: 'json',
        }, 'https://c.y.qq.com/soso/fcgi-bin/client_music_search_songlist')
        const legacyRes = await fetch(legacyUrl, {
            headers,
            signal: AbortSignal.timeout(QQ_SEARCH_TIMEOUT_MS),
        }).catch(() => null)
        const legacy = await readSafeQQJson(legacyRes)
        return { songlist: { list: legacy?.data?.list || [] } }
    }

    const legacyUrl = changeUrlQuery({
        p: 1,
        n: 30,
        w: query,
        format: 'json',
        ...(searchType === 2 ? { t: 8 } : {}),
    }, 'https://c.y.qq.com/soso/fcgi-bin/client_search_cp')
    const legacyResponse = await fetch(legacyUrl, {
        headers,
        signal: AbortSignal.timeout(searchType === 2 ? 15000 : QQ_SEARCH_TIMEOUT_MS),
    }).catch((err) => {
        if (searchType === 2) throw err
        return null
    })
    if (searchType === 2) {
        if (!legacyResponse || legacyResponse.ok === false) {
            throw new Error(`QQ 音乐接口返回 ${legacyResponse?.status || 502}`)
        }
        const legacy = await readSafeQQJson(legacyResponse)
        const list = legacy?.data?.album?.list
        return { album: { list: Array.isArray(list) ? list : [] } }
    }
    const legacy = await readSafeQQJson(legacyResponse)
    const songs = (legacy?.data?.song?.list || []).map((song) => ({
        name: song.songname,
        singer: song.singer || [],
        album: { mid: song.albummid || '', name: song.albumname || '' },
        mid: song.songmid,
        interval: song.interval,
    }))
    return { song: { list: songs } }
}
