import config from '../../config.js'
import { mapAlbumResult } from '../album-result.js'
import { map_song } from './playlist.js'
import { fetchQQSearch } from './search_api.js'
import { get_song_url } from './song.js'
import { parseTencentCookie, postTencentMusicu } from './user.js'
import { changeUrlQuery } from './util.js'

export const get_search_albums = async (id, cookie = '') => {
    const keyword = String(id ?? '').trim()
    if (!keyword) return []

    const body = await fetchQQSearch(keyword, 2, cookie)
    return (body.album?.list || []).filter(Boolean).map(album => {
        const mid = album.albumMID || album.albumMid || album.album_mid || album.albummid || album.mid
        const singers = album.singer_list || album.singer
        return mapAlbumResult({
            id: mid || album.albumID || album.albumId || album.albumid || album.id,
            title: album.albumName || album.album_name || album.albumname || album.name || album.title,
            author: album.singerName || album.singer_name || album.singername || (Array.isArray(singers)
                ? singers.map(singer => singer?.name || singer?.singerName || singer?.singer_name || singer).filter(name => typeof name === 'string').join(' / ')
                : singers),
            pic: mid ? `https://y.gtimg.cn/music/photo_new/T002R300x300M000${mid}.jpg` : '',
            trackCount: album.song_count ?? album.songCount ?? album.songnum,
            publishTime: album.publicTime || album.public_time || album.pub_time || album.aDate,
            company: album.company,
            source: 'tencent',
        })
    }).filter(Boolean)
}

const fetchAlbumSongList = async (param, cookie) => {
    const json = await postTencentMusicu({
        req_1: {
            module: 'music.musichallAlbum.AlbumSongList',
            method: 'GetAlbumSongList',
            param: { ...param, begin: 0, num: 100, order: 2 },
        },
    }, parseTencentCookie(cookie), cookie)
    const { code, data } = json?.req_1 || {}
    if (Number(json?.code || 0) || Number(code || 0)) return null
    const list = data?.songList || data?.songlist || data?.songs
    return Array.isArray(list) && list.length
        ? { list, name: data.albumInfo?.name || data.album?.name, mid: data.albumInfo?.mid || data.album?.mid || data.albumMid }
        : null
}

const fetchLegacyAlbum = async (albumId, numeric, cookie) => {
    const url = changeUrlQuery({
        [numeric ? 'albumid' : 'albummid']: albumId,
        format: 'json',
    }, 'https://c.y.qq.com/v8/fcg-bin/fcg_v8_album_info_cp.fcg')
    const response = await fetch(url, {
        headers: { Referer: 'https://y.qq.com/', 'User-Agent': 'Mozilla/5.0', ...(cookie ? { Cookie: cookie } : {}) },
        signal: AbortSignal.timeout(15000),
    })
    if (!response.ok) throw new Error(`QQ 音乐接口返回 ${response.status}`)
    const json = await response.json()
    const data = json?.data
    if (Number(json?.code || 0) || !Array.isArray(data?.list)) return { list: [] }
    return { list: data.list, name: data.name, mid: data.mid || data.albummid }
}

export const get_album = async (id, cookie = '') => {
    const albumId = String(id ?? '').trim()
    if (!/^[a-z0-9]{1,64}$/i.test(albumId)) return []
    const numeric = /^\d+$/.test(albumId)
    if (numeric && (!Number.isSafeInteger(Number(albumId)) || Number(albumId) <= 0)) return []
    const param = numeric ? { albumId: Number(albumId) } : { albumMid: albumId }
    const detail = await fetchAlbumSongList(param, cookie).catch(() => null)
        || await fetchLegacyAlbum(albumId, numeric, cookie)

    const songs = detail.list.map(item => item?.songInfo || item?.song_info || item?.musicData || item)
        .filter(song => song?.songmid || song?.mid).map(song => {
            const track = map_song({
                ...song,
                albumname: song.albumname || song.album?.name || detail.name,
                albummid: song.albummid || song.album?.mid || detail.mid || param.albumMid,
            })
            return { ...track, id: track.songmid }
        })
    if (config.OVERSEAS && songs.length) {
        songs[0].url = (await get_song_url(songs.map(song => song.songmid).join(','), cookie))?.url || ''
    }
    return songs
}
