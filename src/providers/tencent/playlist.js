import config from "../../config.js"
import { get_song_url } from "./song.js"
import { changeUrlQuery } from "./util.js"
import { parseTencentCookie, postTencentMusicu, resolveTencentEuin, TENCENT_AUTH_INVALID_CODES, verifyTencentSession } from "./user.js"

const map_song = (song) => {
    const songmid = song.songmid || song.mid
    const albummid = song.albummid || song.album?.mid || ''
    return {
        author: (song.singer || []).reduce((i, v) => ((i ? i + " / " : i) + v.name), ''),
        title: song.songname || song.name || song.title || '',
        album: song.albumname || song.album?.name || '',
        duration: Number(song.interval || 0) * 1000 || undefined,
        pic: albummid ? `https://y.gtimg.cn/music/photo_new/T002R300x300M000${albummid}.jpg` : '',
        url: config.OVERSEAS ? '' : songmid,
        lrc: songmid,
        songmid,
    }
}

/** 旧接口：部分歌单因隐私设置返回 subcode=4000 且无 cdlist */
const get_playlist_legacy = async (id, uin, cookie = '') => {
    const data = {
        type: 1,
        utf8: 1,
        disstid: id,
        loginUin: uin,
        format: 'json'
    }

    const headers = {
        Referer: 'https://y.qq.com/n/yqq/playlist',
        ...(cookie ? { Cookie: cookie } : {}),
    }

    const url = changeUrlQuery(data, 'http://c.y.qq.com/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg')
    const result = await (await fetch(url, { headers })).json()
    return result?.cdlist?.[0]?.songlist || null
}

/** 鉴权歌单接口：支持个人私密歌单及 dirid=201「我喜欢」 */
const get_playlist_authenticated = async ({ disstid = 0, dirid = 0, encHostUin = '' }, cookie = '') => {
    const auth = parseTencentCookie(cookie)
    if (!auth.numUin || !auth.musickey) return null

    const pageSize = 1000
    const songs = []
    let songBegin = 0
    let total = Infinity

    while (songBegin < total) {
        const param = {
            disstid,
            dirid,
            tag: true,
            song_begin: songBegin,
            song_num: pageSize,
            userinfo: true,
            orderlist: true,
            onlysonglist: false,
            ...(encHostUin ? { enc_host_uin: encHostUin } : {}),
        }
        const result = await postTencentMusicu({
            req_1: {
                module: 'music.srfDissInfo.DissInfo',
                method: 'CgiGetDiss',
                param,
            },
        }, auth, cookie)

        const reqCode = Number(result?.req_1?.code ?? -1)
        if (TENCENT_AUTH_INVALID_CODES.has(reqCode)) {
            throw Object.assign(new Error('QQ 音乐账号登录已失效，请重新登录'), { code: 'MUSIC_ACCOUNT_INVALID' })
        }
        if (result?.code !== 0 || reqCode !== 0) {
            return null
        }

        const data = result.req_1.data || {}
        const list = data.songlist || []
        songs.push(...list)

        total = data.total_song_num ?? data.dirinfo?.songnum ?? data.songnum ?? songs.length
        if (!list.length) break
        songBegin += list.length
        if (list.length < pageSize) break
    }

    return songs
}

/** 新接口：绕过旧接口隐私限制 */
const get_playlist_dissinfo = async (id, uin, cookie = '') => {
    const disstid = parseInt(id, 10)
    const pageSize = 1000
    const songs = []
    let songBegin = 0
    let total = Infinity

    while (songBegin < total) {
        const body = {
            comm: {
                cv: 4747474,
                ct: 24,
                format: 'json',
                inCharset: 'utf-8',
                outCharset: 'utf-8',
                platform: 'yqq.json',
                needNewCode: 1,
                uin: uin || 0,
            },
            req_1: {
                module: 'music.srfDissInfo.aiDissInfo',
                method: 'uniform_get_Dissinfo',
                param: {
                    disstid,
                    userinfo: 1,
                    tag: 1,
                    orderlist: 1,
                    song_begin: songBegin,
                    song_num: pageSize,
                    onlysonglist: 0,
                    enc_host_uin: '',
                },
            },
        }

        const headers = {
            Origin: 'https://y.qq.com',
            Referer: `https://y.qq.com/n/yqq/playsquare/${id}.html`,
            'Content-Type': 'application/json',
            ...(cookie ? { Cookie: cookie } : {}),
        }

        const result = await (await fetch('https://u.y.qq.com/cgi-bin/musicu.fcg', {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
        })).json()

        if (result?.code !== 0 || result?.req_1?.code !== 0) {
            throw new Error(result?.req_1?.msg || result?.msg || 'tencent playlist dissinfo failed')
        }

        const data = result.req_1.data || {}
        const list = data.songlist || []
        songs.push(...list)

        total = data.dirinfo?.songnum ?? data.songnum ?? songs.length
        if (!list.length) break
        songBegin += list.length
        if (list.length < pageSize) break
    }

    return songs
}

const get_playlist = async (id, cookie = '') => {
    const auth = parseTencentCookie(cookie)
    const uin = auth.uin || '0'
    const normalizedId = String(id || '').trim()

    let songlist = null
    const favMatch = /^(?:fav|dirid):(\d+)$/i.exec(normalizedId)
    if (favMatch) {
        const dirid = Number(favMatch[1])
        await verifyTencentSession(auth, cookie)
        const encHostUin = await resolveTencentEuin(cookie)
        if (!encHostUin) {
            throw Object.assign(new Error('QQ 音乐账号缺少有效的登录凭证'), { code: 'MUSIC_ACCOUNT_INVALID' })
        }
        songlist = await get_playlist_authenticated({ disstid: 0, dirid, encHostUin }, cookie) || []
    } else {
        songlist = await get_playlist_legacy(normalizedId, uin, cookie)
        if (!songlist && auth.numUin && auth.musickey) {
            const disstid = parseInt(normalizedId, 10)
            if (Number.isFinite(disstid) && disstid > 0) {
                songlist = await get_playlist_authenticated({ disstid, dirid: 0 }, cookie)
            }
        }
        if (!songlist) {
            songlist = await get_playlist_dissinfo(normalizedId, uin, cookie)
        }
    }

    let jsonp
    if (config.OVERSEAS) {
        const ids = songlist.map(song => song.songmid || song.mid)
        jsonp = (await get_song_url(ids.join(','), cookie))?.url || ''
    }

    const res = songlist.map(map_song)
    if (config.OVERSEAS && res.length) res[0].url = jsonp
    return res
}


export { get_playlist, map_song }
