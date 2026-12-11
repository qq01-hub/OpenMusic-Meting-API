import { mapAlbumResult } from '../album-result.js'
import { map_song_list, request } from './util.js'

export const get_search_albums = async (id, cookie = '') => {
    const keyword = String(id ?? '').trim()
    if (!keyword) return []

    const res = await request('POST', 'https://interface.music.163.com/eapi/cloudsearch', {
        s: keyword, type: 10, limit: 30, offset: 0, total: true,
    }, { crypto: 'eapi', cookie: cookie || {}, url: '/api/cloudsearch/pc' })

    if (res.code && Number(res.code) !== 200) throw new Error(res.message || '网易云专辑搜索失败')
    const albums = res.result?.albums
    if (!Array.isArray(albums)) return []
    return albums.filter(Boolean).map(album => mapAlbumResult({
        id: album.id,
        title: album.name,
        author: (Array.isArray(album.artists) ? album.artists : [album.artist])
            .map(artist => artist?.name).filter(Boolean).join(' / '),
        pic: album.picUrl || album.blurPicUrl,
        trackCount: album.size,
        publishTime: Number(album.publishTime) ? new Date(Number(album.publishTime)) : '',
        company: album.company,
        source: 'netease',
    })).filter(Boolean)
}

export const get_album = async (id, cookie = '') => {
    const albumId = String(id ?? '').trim()
    if (!/^[1-9]\d*$/.test(albumId)) return []

    const res = await request('POST', `https://music.163.com/api/v1/album/${encodeURIComponent(albumId)}`, {}, {
        crypto: 'weapi', cookie: cookie || {},
    })
    if (res.code && Number(res.code) !== 200) throw new Error(res.message || '网易云专辑查询失败')
    const songs = Array.isArray(res.songs) ? res.songs.filter(song => song?.id) : []
    return map_song_list({ songs }).map((song, index) => ({
        ...song,
        title: song.title || '',
        album: song.album || res.album?.name || '',
        pic: songs[index].al?.picUrl || res.album?.picUrl || songs[index].album?.picUrl || '',
    }))
}
