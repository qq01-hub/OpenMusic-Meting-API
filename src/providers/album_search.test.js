import { afterEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import api from '../service/api.js'
import Providers from './index.js'
import neteaseCrypto from './netease/crypto.js'

const providers = new Providers()
const app = new Hono().get('/api', api)
const cookie = 'test_session=fixture'
const cover = 'https://example.test/cover.jpg'
const qqCover = mid => `https://y.gtimg.cn/music/photo_new/T002R300x300M000${mid}.jpg`
const qqSearch = list => ({ req: { data: { body: { album: { list } } } } })
const qqSongs = list => ({ code: 0, req_1: { code: 0, data: { songList: list } } })
const kugouSong = hash => ({
    audio_info: { hash, duration: 231000 },
    base: { audio_name: '歌曲', author_name: '歌手' },
    album_info: { album_name: '专辑', cover },
})
const albumResult = (source, id, pic = cover) => ({
    id, title: '专辑', name: '专辑', author: '歌手', artist: '歌手', pic, cover: pic,
    url: id, trackCount: 2, publishTime: '2023-11-14', company: '', source,
})

const mockResponses = (...payloads) => {
    const mock = vi.fn(async () => { throw new Error('Unexpected upstream request') })
    for (const payload of payloads) {
        if (payload instanceof Error) mock.mockRejectedValueOnce(payload)
        else mock.mockResolvedValueOnce(payload instanceof Response ? payload : new Response(JSON.stringify(payload)))
    }
    vi.stubGlobal('fetch', mock)
    return mock
}

const request = url => app.request(url, { headers: { 'X-OpenMusic-Cookie': cookie } })
const call = (server, type, id) => providers.get(server).handle(type, id, cookie)
afterEach(() => vi.unstubAllGlobals())

const cases = [
    {
        server: 'netease', id: '42', trackId: '123', expected: albumResult('netease', '42'),
        search: { code: 200, result: { albums: [
            { id: 42, name: '专辑', artists: [{ name: '歌手' }], blurPicUrl: cover, size: '2', publishTime: 1700000000000 },
            { name: '缺少 ID' },
        ] } },
        detail: { code: 200, album: { name: '专辑', picUrl: cover }, songs: [
            { id: 123, name: '歌曲', ar: [{ name: '歌手' }], dt: 231000 },
        ] },
        track: { title: '歌曲', author: '歌手', duration: 231000 },
    },
    {
        server: 'tencent', id: 'ab12c', trackId: 'songmid1', expected: albumResult('tencent', 'ab12c', qqCover('ab12c')),
        search: qqSearch([{ albumMID: 'ab12c', albumName: '专辑', singerName: '歌手', song_count: 2, publicTime: '2023-11-14' }]),
        detail: qqSongs([{ songInfo: { mid: 'songmid1', title: '歌曲', singer: [{ name: '歌手' }], album: { name: '专辑' }, interval: 231 } }]),
        track: { id: 'songmid1', songmid: 'songmid1', title: '歌曲', author: '歌手', duration: 231000 },
    },
    {
        server: 'kugou', id: '42', trackId: 'a123', expected: albumResult('kugou', '42'),
        search: { data: { lists: [
            { albumid: 42, albumname: '专辑', singer: '歌手', img: cover.replace('https:', 'http:'), songcount: 2, publish_time: '2023-11-14' },
        ] } },
        detail: { data: { songs: [kugouSong('A123')] } },
        track: { id: 'a123', title: '歌曲', author: '歌手', duration: 231, source: 'kugou' },
    },
    {
        server: 'qishui', id: '7640000000000000042', trackId: '7640000000000000123',
        expected: albumResult('qishui', '7640000000000000042'),
        search: { data: { items: [
            { entity: { album: { id: '7640000000000000042', name: '专辑', artists: [{ name: '歌手' }],
                url_cover: { url_list: [cover] }, count_tracks: 2, release_date: 1700000000 } } },
        ] } },
        detail: { album_info: { name: '专辑', url_cover: cover }, tracks: [
            { id: '7640000000000000123', name: '歌曲', artists: [{ name: '歌手' }], duration: 231000 },
        ] },
        track: { id: '7640000000000000123', name: '歌曲', artist: '歌手', duration: 231, source: 'qishui', _rank: 0 },
    },
]

describe('专辑搜索和曲目 API', () => {
    it.each(cases)('$server 搜索结果遵循统一格式，专辑链接返回曲目和播放入口', async ({ server, id, trackId, expected, search, detail, track }) => {
        const fetch = mockResponses(search, detail)
        const response = await request(`/api?server=${server}&type=search_album&id=专辑`)
        expect(response.status).toBe(200)
        const [album] = await response.json()
        expect(album).toEqual({ ...expected, url: expect.any(String) })
        const albumLink = new URL(album.url)
        expect(albumLink.searchParams.get('type')).toBe('album')
        expect(albumLink.searchParams.get('id')).toBe(id)
        expect(albumLink.searchParams.get('server')).toBe(server)

        const trackResponse = await request(album.url)
        expect(trackResponse.status).toBe(200)
        const songs = await trackResponse.json()
        expect(songs).toHaveLength(1)
        expect(songs[0]).toMatchObject({ ...track, album: '专辑', pic: expected.pic })
        expect(new URL(songs[0].url).searchParams.get('type')).toBe('url')
        expect(new URL(songs[0].url).searchParams.get('id')).toBe(trackId)
        expect(new URL(songs[0].lrc).searchParams.get('type')).toBe('lrc')
        expect(new URL(songs[0].lrc).searchParams.get('id')).toBe(trackId)
        expect(fetch).toHaveBeenCalledTimes(2)
    })

    it.each(cases)('$server 对空关键词和非法专辑 ID 不发起请求', async ({ server }) => {
        const fetch = mockResponses()
        expect(await call(server, 'search_album', '  ')).toEqual([])
        expect(await call(server, 'album', '')).toEqual([])
        expect(await call(server, 'album', '../42?invalid=1')).toEqual([])
        expect(fetch).not.toHaveBeenCalled()
    })

    it('网易发送 eapi 类型 10，保留发行公司并使用毫秒时间戳', async () => {
        const fetch = mockResponses({ code: 200, result: { albums: [
            { id: 8, name: '专辑', artist: { name: '歌手' }, company: '唱片公司', publishTime: 86400000 },
        ] } }, { code: 200, songs: [] })
        expect(await call('netease', 'search_album', '  专辑  ')).toEqual([{
            ...albumResult('netease', '8', ''), trackCount: 0, company: '唱片公司', publishTime: '1970-01-02',
        }])
        const [url, options] = fetch.mock.calls[0]
        expect(url).toBe('https://interface.music.163.com/eapi/cloudsearch')
        expect(options.method).toBe('POST')
        const params = new URLSearchParams(options.body).get('params')
        const [path, data] = neteaseCrypto.decrypt(Buffer.from(params, 'hex')).toString().split('-36cd479b6b5-')
        expect(path).toBe('/api/cloudsearch/pc')
        expect(JSON.parse(data)).toMatchObject({ type: 10, s: '专辑', limit: 30, offset: 0, total: true })
        expect(await call('netease', 'album', 8)).toEqual([])
        expect(fetch.mock.calls[1][0]).toBe('https://music.163.com/weapi/v1/album/8')
    })

    it('网易优先使用曲目自己的专辑和封面，且保留上游错误', async () => {
        mockResponses(
            { albums: [], album: { name: '专辑', picUrl: cover }, songs: [null,
                { id: 1, name: '歌曲', al: { name: '曲目专辑', picUrl: 'https://example.test/track.jpg' } },
            ] },
            { code: 502, message: '上游超时' },
        )
        const [song] = await call('netease', 'album', '42')
        expect(song).toMatchObject({ album: '曲目专辑', pic: 'https://example.test/track.jpg' })
        await expect(call('netease', 'search_album', '专辑')).rejects.toThrow('上游超时')
    })

    it('QQ Desktop 搜索为空时使用公开 t=8，兼容旧字段和纯数字 ID', async () => {
        const fetch = mockResponses(qqSearch([]), { data: { album: { list: [
            { albumid: 42, albumname: '专辑', singer_list: [{ name: '歌手' }, { singerName: '另一位' }],
                song_count: '无效', publicTime: '无效' },
        ] } } })
        expect(await call('tencent', 'search_album', '专辑')).toEqual([{
            ...albumResult('tencent', '42', ''), author: '歌手 / 另一位', artist: '歌手 / 另一位', trackCount: 0, publishTime: '',
        }])
        const primary = new URL(fetch.mock.calls[0][0])
        expect(JSON.parse(primary.searchParams.get('data')).req.param).toMatchObject({ query: '专辑', search_type: 2 })
        const legacy = new URL(fetch.mock.calls[1][0])
        expect(legacy.pathname).toContain('client_search_cp')
        expect(legacy.searchParams.get('t')).toBe('8')
        expect(legacy.searchParams.get('w')).toBe('专辑')
    })

    it('QQ Desktop 请求失败且旧版搜索返回空正文时返回空数组', async () => {
        const fetch = mockResponses(new Error('network error'), new Response(''))
        expect(await call('tencent', 'search_album', '专辑')).toEqual([])
        expect(fetch).toHaveBeenCalledTimes(2)
    })

    it.each([
        { id: '42', param: { albumId: 42 }, legacyField: 'albumid' },
        { id: 'ab12c', param: { albumMid: 'ab12c' }, legacyField: 'albummid' },
    ])('QQ 专辑 $id 兼容新版 RPC 和旧版查询', async ({ id, param, legacyField }) => {
        const fetch = mockResponses(qqSongs([]), { code: 0, data: { name: '专辑', mid: 'ab12c', list: [
            { songname: '歌曲', songmid: 'songmid1', singer: [{ name: '歌手' }], interval: 231 },
            null,
        ] } })
        expect(await call('tencent', 'album', id)).toEqual([{
            id: 'songmid1', title: '歌曲', album: '专辑', author: '歌手', duration: 231000,
            songmid: 'songmid1', pic: qqCover('ab12c'), url: 'songmid1', lrc: 'songmid1',
        }])
        expect(fetch.mock.calls[0][0]).toBe('https://u.y.qq.com/cgi-bin/musicu.fcg')
        expect(JSON.parse(fetch.mock.calls[0][1].body).req_1).toEqual({
            module: 'music.musichallAlbum.AlbumSongList', method: 'GetAlbumSongList',
            param: { ...param, begin: 0, num: 100, order: 2 },
        })
        expect(new URL(fetch.mock.calls[1][0]).searchParams.get(legacyField)).toBe(id)
    })

    it('酷狗专辑搜索使用专辑路由和筛选参数并兼容 info 列表', async () => {
        const fetch = mockResponses({ data: { info: [
            { album_id: 42, album_name: '专辑', singername: '歌手', imgurl: 'http://example.test/{size}/cover.jpg' },
            { name: '缺少 ID' },
        ] } })
        expect(await call('kugou', 'search_album', '专辑')).toEqual([{
            ...albumResult('kugou', '42', 'https://example.test/400/cover.jpg'), trackCount: 0, publishTime: '',
        }])
        const [url, options] = fetch.mock.calls[0]
        expect(url.pathname).toBe('/v1/search/album')
        expect(Object.fromEntries(url.searchParams)).toMatchObject({
            keyword: '专辑', page: '1', pagesize: '30', platform: 'AndroidFilter',
            iscorrection: '1', category: '1', sorttype: '0', searchsong: '0',
        })
        expect(options.headers['x-router']).toBe('complexsearch.kugou.com')
    })

    it('酷狗专辑曲目最多查询三页，每页按原顺序最多 100 首', async () => {
        const page = number => ({ data: { songs: Array.from({ length: 100 }, (_, index) => kugouSong(`${number}-${index}`)) } })
        const fetch = mockResponses(page(1), page(2), page(3))
        const songs = await call('kugou', 'album', '42')
        expect(songs).toHaveLength(300)
        expect(songs[100]).toMatchObject({ id: '2-0', album: '专辑', pic: cover, duration: 231 })
        expect(fetch.mock.calls.map(([, options]) => JSON.parse(options.body))).toEqual([1, 2, 3].map(page => ({
            album_id: '42', is_buy: '', page, pagesize: 100,
        })))
        const [url, options] = fetch.mock.calls[0]
        expect(url.pathname).toBe('/v1/album_audio/lite')
        expect(options).toMatchObject({ method: 'POST', headers: { 'x-router': 'openapi.kugou.com', 'kg-tid': '255' } })
    })

    it('酷狗拒绝每页 100 首时从第一页以 50 首重试并按 total 结束', async () => {
        const fetch = mockResponses({ error_code: 20010, errmsg: 'invalid param' },
            { data: { total: 51, songs: Array.from({ length: 50 }, (_, index) => kugouSong(String(index))) } },
            { data: { total: 51, songs: [kugouSong('last')] } })
        expect(await call('kugou', 'album', '42')).toHaveLength(51)
        expect(fetch.mock.calls.map(([, options]) => {
            const { page, pagesize } = JSON.parse(options.body)
            return [page, pagesize]
        })).toEqual([[1, 100], [1, 50], [2, 50]])
    })

    it.each([{ data: {} }, new Response('not found', { status: 404 })])('汽水专辑接口无结果或不可用时在混合结果中去重', async primary => {
        const album = { id: '42', name: '专辑', artist: { name: '歌手' } }
        const fetch = mockResponses(primary, { data: { sections: [
            { items: [{ entity: { album } }, { album }, { entity: { track: { id: '2', name: '歌曲' } } }] },
        ] } })
        expect(await call('qishui', 'search_album', '专辑')).toEqual([{
            ...albumResult('qishui', '42', ''), trackCount: 0, publishTime: '',
        }])
        const urls = fetch.mock.calls.map(([url]) => new URL(url))
        expect(urls.map(url => url.pathname)).toEqual(['/luna/pc/search/album', '/luna/pc/search/mixed'])
        expect(urls.map(url => url.searchParams.get('q'))).toEqual(['专辑', '专辑'])
    })

    it('汽水详情主路径返回 404 后使用 PC 备用路径并补充曲目专辑信息', async () => {
        const fetch = mockResponses(new Response('not found', { status: 404 }), {
            album_info: { name: '专辑', url_cover: cover }, tracks: [
                { track_wrapper: { track: { base_info: { id: '12', name: '歌曲' } } } },
            ],
        })
        expect(await call('qishui', 'album', '42')).toEqual([
            { id: '12', name: '歌曲', artist: '未知歌手', album: '专辑', pic: cover,
                duration: 0, url: '12', lrc: '12', source: 'qishui', _rank: 0 },
        ])
        const urls = fetch.mock.calls.map(([url]) => new URL(url))
        expect(urls.map(url => url.pathname)).toEqual(['/luna/pc/album/detail', '/luna/pc/albums/42'])
        expect(urls[0].searchParams.get('album_id')).toBe('42')
        expect(fetch.mock.calls[1][1].headers.Cookie).toBe(cookie)
    })
})
