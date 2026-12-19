import crypto from 'crypto-browserify'
import { dbfsToLinearPeak, lufsToReplayGain } from '../../quality.js'
import { mapAlbumResult } from '../album-result.js'
import { kugouRsaEncrypt } from './crypto.js'
import { prepareKugouAudioCookie, registerKugouDevice } from './device.js'

const LITE_APPID = 3116
const LITE_CLIENTVER = 11440
const SIGN_SALT = 'LnT6xpN3khm36zse0QzvmgTZ3waWdRSA'
const TRACK_KEY_SALT = '185672dd44712f60bb1736df5a377e82'
const API_BASE = 'https://gateway.kugou.com'
const LYRIC_BASE = 'https://lyrics.kugou.com'
const MID = '0'
const SHARE_APPID = 1001
const SHARE_CLIENTVER = 20141
const SHARE_SIGN_SALT = 'OIlwieks28dk2k092lksi2UIkp'
const SHARE_COMMAND_URL = 'http://t.kugou.com/command/'
const H5_SIGN_SALT = 'NVPh5oo715z5DIWAeQlhMDsWXXQV4hwt'

const text = (value) => String(value ?? '').trim()
const md5 = (value) => crypto.createHash('md5').update(String(value)).digest('hex')
const randomMid = () => crypto.randomBytes(16).toString('hex')

// 酷狗不同客户端的身份参数必须整组成套使用：appid / clientver / page_id / pid / ppage_id
// tracker key 和请求签名分别使用对应平台的盐值
// lite 为扫码登录使用的概念版，standard 为标准版，可播范围以服务端权限为准
export const KUGOU_PROFILES = {
  lite: {
    name: 'lite',
    appid: LITE_APPID,
    clientver: LITE_CLIENTVER,
    signSalt: SIGN_SALT,
    trackSalt: TRACK_KEY_SALT,
    pageId: 967177915,
    pid: 411,
    ppageId: '356753938,823673182,967485191',
    isFreePart: 0,
  },
  standard: {
    name: 'standard',
    appid: 1005,
    clientver: 20489,
    signSalt: 'OIlwieks28dk2k092lksi2UIkp',
    trackSalt: '57ae12eb6890223e355ccfcb74edf70d',
    pageId: 151369488,
    pid: 2,
    ppageId: '463467626,350369493,788954147',
    isFreePart: 0,
  },
}

export const isKugouShareCode = (value = '') => /^\d{8,20}$/.test(text(value))

export const buildKugouShareKey = (data, appid = SHARE_APPID, clientver = SHARE_CLIENTVER) =>
  md5(String(appid) + SHARE_SIGN_SALT + String(clientver) + text(data))

export const buildKugouShareRequest = (code, {
  mid = MID,
  clienttime = Math.floor(Date.now() / 1000),
  clienttimems = Date.now(),
  deviceId = '',
} = {}) => {
  const data = text(code)
  const body = {
    appid: SHARE_APPID,
    clientver: SHARE_CLIENTVER,
    mid: text(mid) || MID,
    clienttime,
    key: buildKugouShareKey(data),
    data,
  }
  return {
    url: SHARE_COMMAND_URL,
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
      'KG-CLIENTTIMEMS': String(clienttimems),
      ...(text(deviceId) ? { 'KG-DEVID': text(deviceId) } : {}),
      'KG-RC': '1',
      'KG-RF': 'FFFFF787',
      'KG-Rec': '1',
      'KG-THash': '5d816a0',
      'User-Agent': 'KuGou2012-20141-NetworkSuperCall',
      'kg-rfb': '0',
    },
    body,
  }
}

export const extractKugouShareCollectionId = (payload = {}) => {
  if (Number(payload.status) !== 1 || Number(payload.err_code) !== 0) return ''
  const info = payload.data?.info || payload.info || {}
  const id = text(info.global_collection_id || info.copy_gcid)
  return /^collection_[A-Za-z0-9_]+$/i.test(id) ? id : ''
}

export const buildKugouSignature = (params, body = '', salt = SIGN_SALT) => {
  const serialized = Object.keys(params).sort().map((key) => {
    const value = params[key]
    return `${key}=${typeof value === 'object' ? JSON.stringify(value) : value}`
  }).join('')
  return md5(`${salt}${serialized}${body || ''}${salt}`)
}

export const normalizeKugouPlatform = (value = '') => {
  const normalized = text(value).toLowerCase()
  if (['lite', 'concept', 'youth'].includes(normalized)) return 'lite'
  if (['standard', 'default', 'normal', 'official'].includes(normalized)) return 'standard'
  return ''
}

export const parseKugouCookie = (raw = '') => Object.fromEntries(text(raw).split(';').map((part) => {
  const index = part.indexOf('=')
  return index > 0 ? [part.slice(0, index).trim(), part.slice(index + 1).trim()] : null
}).filter(Boolean))

export const serializeKugouCookie = (cookie = {}) => Object.entries(cookie)
  .filter(([key, value]) => key && !key.startsWith('__') && value !== undefined && value !== null && String(value).trim() !== '')
  .map(([key, value]) => `${key}=${String(value).trim()}`)
  .join('; ')

export const mergeKugouCookie = (rawCookie = '', updates = {}) => {
  const merged = { ...parseKugouCookie(rawCookie) }
  for (const [key, value] of Object.entries(updates || {})) {
    if (!key || key.startsWith('__')) continue
    if (value === null || value === undefined || String(value).trim() === '') {
      delete merged[key]
    } else {
      merged[key] = String(value).trim()
    }
  }
  return serializeKugouCookie(merged)
}

export const withKugouCookiePlatform = (rawCookie = '', platform = '') => {
  const normalized = normalizeKugouPlatform(platform)
  if (!normalized) return text(rawCookie)
  const parsed = parseKugouCookie(rawCookie)
  delete parsed.kg_platform
  parsed.KUGOU_API_PLATFORM = normalized
  return serializeKugouCookie(parsed)
}

export const getKugouCookiePlatform = (rawOrObj = '') => {
  const cookie = typeof rawOrObj === 'string' ? parseKugouCookie(rawOrObj) : (rawOrObj || {})
  return resolveKugouProfile(cookie).name
}

export const isKugouMembershipRequestParamError = (error) => [20010, 20017].includes(Number(error?.code || error?.error_code))
export const isKugouNonFatalError = (error) => {
  const code = Number(error?.code || error?.error_code || error?.status)
  // 20028 表示需要验证，交由播放请求重试并保留失败原因
  return code === 20010 || code === 20028 || code === 200101 || code === 31863 || (code >= 500 && code < 600)
}
export const buildKugouTrackKey = (hash, cookie = {}, profile = KUGOU_PROFILES.lite) => md5(`${text(hash).toLowerCase()}${profile.trackSalt}${profile.appid}${buildKugouDevice(cookie, profile).mid}${text(cookie.userid) || 0}`)
export const normalizeKugouId = (id) => {
  const [hash = '', albumAudioId = '0'] = text(id).split(',')
  return { hash: hash.toLowerCase(), albumAudioId: Number(albumAudioId) || 0 }
}

const imageUrl = (value) => text(value).replace('{size}', '400').replace('{hash}', '').replace('http://', 'https://')

export const mapKugouSong = (song = {}) => {
  const info = song.info || {}
  const transParam = song.trans_param || song.transParam || {}
  const hash = text(song.hash || song.Hash || song.fileHash || song.FileHash).toLowerCase()
  const fileName = text(song.FileName || song.filename || song.file_name)
  const fileTitle = fileName.includes(' - ') ? fileName.slice(fileName.indexOf(' - ') + 3).trim() : fileName
  const audioName = text(song.audio_name || song.audioName || song.name)
  const separator = audioName.indexOf(' - ')
  const audioAuthor = separator > 0 ? audioName.slice(0, separator).trim() : ''
  const audioTitle = separator > 0 ? audioName.slice(separator + 3).trim() : audioName
  const authors = Array.isArray(song.authors || song.singerinfo)
    ? (song.authors || song.singerinfo).map((author) => text(author?.author_name || author?.authorName || author?.name)).filter(Boolean).join(' / ')
    : ''
  const duration = Number(song.duration ?? song.Duration ?? song.timelength ?? song.timelen ?? song.time_length ?? info.duration ?? 0)
  return {
    id: hash,
    title: text(song.songname || song.songName || song.SongName || fileTitle || audioTitle),
    author: text(song.singername || song.singerName || song.SingerName || song.author_name || song.author || authors || audioAuthor),
    album: text(song.album_name || song.albumName || song.AlbumName || song.album || song.albumname || song.albuminfo?.name),
    pic: imageUrl(song.img || song.image || song.Image || song.album_img || song.albumImage || song.cover || transParam.union_cover || info.image),
    duration: duration > 10000 ? Math.round(duration / 1000) : duration,
    url: hash,
    lrc: hash,
    source: 'kugou',
  }
}

export const buildKugouDevice = (cookie = {}, profile = KUGOU_PROFILES.lite) => ({
  dfid: text(cookie.dfid || cookie.kg_dfid || '-'),
  mid: text(cookie.KUGOU_API_MID || cookie.mid || cookie.kg_mid || MID),
  uuid: '-',
  appid: profile.appid,
  clientver: profile.clientver,
})

export const requestKugou = async (path, { params = {}, method = 'GET', body, cookie = {}, base = API_BASE, headers = {}, signed = true, profile = KUGOU_PROFILES.lite, responseType = 'json', timeoutMs = 15000 } = {}) => {
  const device = buildKugouDevice(cookie, profile)
  const clienttime = Math.floor(Date.now() / 1000)
  const allParams = signed ? { ...device, clienttime, ...params } : { ...params }
  if (signed && cookie.token) allParams.token = cookie.token
  if (signed && cookie.userid) allParams.userid = cookie.userid
  const bodyText = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body)
  if (signed) allParams.signature = buildKugouSignature(allParams, bodyText, profile.signSalt)
  const url = new URL(path, base)
  Object.entries(allParams).forEach(([key, value]) => url.searchParams.set(key, typeof value === 'object' ? JSON.stringify(value) : String(value)))
  const response = await fetch(url, {
    method,
    ...(timeoutMs > 0 ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
    headers: {
      Accept: 'application/json, text/plain, */*',
      'User-Agent': 'Android15-1070-11083-46-0-DiscoveryDRADProtocol-wifi',
      ...(signed ? {
        dfid: device.dfid,
        mid: device.mid,
        clienttime: String(clienttime),
        'kg-rc': '1',
        'kg-thash': '5d816a0',
        'kg-rec': '1',
        'kg-rf': 'B9EDA08A64250DEFFBCADDEE00F8F25F',
      } : {}),
      ...(body !== undefined ? { 'Content-Type': typeof body === 'string' ? 'application/x-www-form-urlencoded' : 'application/json' } : {}),
      'x-router': headers['x-router'] || '',
      ...headers,
      ...(text(cookie.__raw) ? { Cookie: cookie.__raw } : {}),
    },
    ...(body !== undefined ? { body: bodyText } : {}),
  })
  if (!response.ok) {
    const error = new Error(`酷狗接口返回 ${response.status}`)
    error.status = response.status
    throw error
  }
  if (responseType === 'arraybuffer') return response.arrayBuffer()
  const data = await response.json()
  if (data?.error_code !== undefined && Number(data.error_code) !== 0) {
    const error = new Error(data?.error || data?.msg || data?.data?.errmsg || (typeof data?.data === 'string' ? data.data : '') || '酷狗接口请求失败')
    error.code = Number(data.error_code)
    error.payload = data
    throw error
  }
  return data
}

export const extractKugouSongs = (data) => {
  const list = Array.isArray(data?.data)
    ? data.data
    : data?.data?.info || data?.data?.lists || data?.data?.songs || data?.data?.songlist || data?.data?.song_list || data?.info || []
  return Array.isArray(list) ? list.map(mapKugouSong).filter((song) => song.id) : []
}

const extractSongs = extractKugouSongs

const search = async (keyword, cookie) => {
  const data = await requestKugou('/song_search_v2', {
    base: 'https://songsearch.kugou.com',
    params: { keyword, page: 1, pagesize: 30, platform: 'WebFilter', filter: 2 },
    cookie,
    signed: false,
  })
  return extractSongs(data)
}

export const mapKugouPlaylist = (item = {}) => ({
  id: text(item.global_collection_id || item.gid || item.specialid || item.id),
  title: text(item.specialname || item.name || item.title),
  author: text(item.nickname || item.username || item.author_name),
  pic: imageUrl(item.img || item.image || item.imgurl),
  url: text(item.global_collection_id || item.gid || item.specialid || item.id),
  trackCount: Number(item.song_count || item.trackCount || 0),
  source: 'kugou',
})

const searchPlaylist = async (keyword, cookie) => {
  const profile = resolveKugouProfile(cookie)
  const data = await requestKugou('/v1/search/special', {
    params: { keyword, page: 1, pagesize: 30, platform: 'AndroidFilter' }, cookie, profile,
    headers: { 'x-router': 'complexsearch.kugou.com' },
  })
  const list = data?.data?.lists || data?.data?.info || data?.lists || []
  return Array.isArray(list) ? list.map(mapKugouPlaylist).filter((item) => item.id) : []
}

const searchAlbum = async (keyword, cookie) => {
  if (!text(keyword)) return []
  const profile = resolveKugouProfile(cookie)
  const data = await requestKugou('/v1/search/album', {
    params: {
      keyword: text(keyword), page: 1, pagesize: 30, platform: 'AndroidFilter',
      iscorrection: 1, category: '1', sorttype: 0, searchsong: 0,
    },
    cookie, profile,
    headers: { 'x-router': 'complexsearch.kugou.com' },
  })
  const list = data?.data?.lists || data?.data?.info
  if (!Array.isArray(list)) return []
  return list.filter(Boolean).map(item => mapAlbumResult({
    id: item.albumid || item.album_id || item.id,
    title: item.albumname || item.album_name || item.name || item.title,
    author: item.singer || item.singername || item.singer_name || item.author_name,
    pic: imageUrl(item.img || item.image || item.imgurl || item.pic || item.cover || item.album_img),
    trackCount: item.songcount ?? item.song_count ?? item.audio_count ?? item.trackCount,
    publishTime: item.publishtime || item.publish_time || item.publish_date || item.publishtime_str,
    company: item.company,
    source: 'kugou',
  })).filter(Boolean)
}

const album = async (id, cookie) => {
  const albumId = text(id)
  if (!/^[1-9]\d*$/.test(albumId)) return []

  const profile = resolveKugouProfile(cookie)
  const songs = []
  let pagesize = 100
  const requestPage = (page) => requestKugou('/v1/album_audio/lite', {
    method: 'POST',
    body: { album_id: albumId, is_buy: '', page, pagesize },
    cookie, profile,
    headers: { 'x-router': 'openapi.kugou.com', 'kg-tid': '255' },
  })
  for (let page = 1; page <= 3; page++) {
    let data
    try {
      data = await requestPage(page)
    } catch (error) {
      if (page !== 1 || Number(error?.code) !== 20010) throw error
      // 部分酷狗客户端将专辑接口的每页上限设为 50
      pagesize = 50
      data = await requestPage(page)
    }
    const payload = data?.data
    const list = Array.isArray(payload) ? payload : [
      payload?.list, payload?.audio_list, payload?.info, payload?.lists,
      payload?.songs, payload?.songlist, payload?.song_list,
    ].find(Array.isArray) || []
    const batch = list.slice(0, pagesize).filter(Boolean).map(item => {
      const info = item.audio_info
      const track = { ...item, ...info, ...item.base, ...info?.base }
      const albumInfo = track.album_info || track.albuminfo || payload?.album_info || payload?.albuminfo
      return mapKugouSong({
        ...track,
        album_name: track.album_name || track.albumName || track.AlbumName || track.albumname
          || albumInfo?.name || albumInfo?.album_name || albumInfo?.albumname,
        album_img: track.album_img || albumInfo?.img || albumInfo?.image || albumInfo?.cover,
      })
    })
    songs.push(...batch.filter(song => song.id))
    if (list.length < pagesize || (Number(payload?.total) > 0 && page * pagesize >= Number(payload.total))) break
  }
  return songs
}

export const buildKugouFmRequest = (cookie = {}, clienttime = Date.now(), profile = resolveKugouProfile(cookie)) => {
  const userid = text(cookie.userid)
  const body = {
    appid: profile.appid,
    clienttime,
    mid: text(cookie.KUGOU_API_MID || cookie.mid || cookie.kg_mid || MID),
    action: 'play',
    recommend_source_locked: 0,
    song_pool_id: 0,
    callerid: 0,
    m_type: 1,
    platform: 'ios',
    area_code: 1,
    remain_songcnt: 0,
    clientver: profile.clientver,
    is_overplay: 0,
    mode: 'normal',
    fakem: 'ca981cfc583a4c37f28d2d49000013c16a0a',
    key: md5(String(profile.appid) + profile.signSalt + String(profile.clientver) + String(clienttime)),
  }
  if (userid) {
    body.userid = userid
    body.kguid = userid
  }
  if (text(cookie.token)) body.token = cookie.token
  if (cookie.vip_type !== undefined && cookie.vip_type !== '') body.vip_type = cookie.vip_type
  return { path: '/v2/personal_recommend', method: 'POST', body, router: 'persnfm.service.kugou.com', profile }
}

const personalFm = async (cookie) => {
  const profile = resolveKugouProfile(cookie)
  const request = buildKugouFmRequest(cookie, Date.now(), profile)
  const data = await requestKugou(request.path, {
    method: request.method,
    body: request.body,
    cookie,
    profile,
    headers: { 'x-router': request.router },
  })
  return extractSongs(data)
}

export const buildKugouSongRequest = (id) => {
  const { hash, albumAudioId } = normalizeKugouId(id)
  return {
    path: '/v1/audio/audio',
    method: 'GET',
    base: 'http://kmr.service.kugou.com',
    params: { data: [{ hash, audio_id: albumAudioId }] },
    headers: { 'x-router': 'kmr.service.kugou.com' },
  }
}

const song = async (id, cookie) => {
  const profile = resolveKugouProfile(cookie)
  const request = buildKugouSongRequest(id)
  return extractSongs(await requestKugou(request.path, {
    method: request.method, params: request.params, cookie, profile,
    base: request.base, headers: request.headers,
  }))
}

export const extractKugouGcid = (value = '') => {
  let input = text(value)
  if (/^https?:\/\//i.test(input)) {
    const url = new URL(input)
    if (!isKugouShareUrl(url)) return ''
    input = url.pathname.replace(/^\/songlist\//i, '').replace(/\/$/, '')
  }
  const match = input.match(/^(?:gcid_)?([0-9a-y]+z[0-9a-y]+z[0-9a-y]+z[0-9a-y]+[0-9a-f]{2})$/i)
  return match ? match[1] : ''
}

const isKugouShareUrl = (url) => ['http:', 'https:'].includes(url.protocol) &&
  (url.hostname === 'kugou.com' || url.hostname.endsWith('.kugou.com')) && !url.username && !url.password && !url.port

export const decodeKugouGcid = (value = '') => {
  const gcid = extractKugouGcid(value)
  if (!gcid) return ''
  const fields = gcid.slice(0, -2).toLowerCase().split('z')
  return 'collection_' + fields.map((field) => [...field].reduce((number, digit) => number * 35n + BigInt(parseInt(digit, 35)), 0n).toString()).join('_')
}

const resolveKugouPlaylistId = async (value, cookie = {}, redirects = 0) => {
  const input = text(value)
  const decoded = decodeKugouGcid(input)
  if (decoded) return decoded
  if (isKugouShareCode(input)) {
    const request = buildKugouShareRequest(input, {
      mid: cookie.KUGOU_API_MID || cookie.mid || cookie.kg_mid || MID,
      deviceId: cookie.KUGOU_API_DEV || cookie.kg_devid || '',
    })
    const response = await fetch(request.url, {
      method: request.method,
      headers: request.headers,
      body: JSON.stringify(request.body),
    })
    if (!response.ok) throw new Error('酷狗分享码接口返回 ' + response.status)
    const collectionId = extractKugouShareCollectionId(await response.json())
    if (!collectionId) {
      const error = new Error('酷狗分享码解析失败')
      error.code = 20006
      throw error
    }
    return collectionId
  }

  if (!/^https?:\/\//i.test(input)) {
    if (isKugouCollectionId(input) || /^\d+$/.test(input)) return input
    throw new Error('无效的酷狗歌单 ID 或 gcid')
  }
  const url = new URL(input)
  if (!isKugouShareUrl(url)) throw new Error('无效的酷狗分享链接')
  const collectionId = url.searchParams.get('global_collection_id') || url.searchParams.get('global_specialid')
  if (isKugouCollectionId(collectionId)) return collectionId
  const specialId = url.searchParams.get('specialid')
  if (/^[1-9]\d*$/.test(specialId || '')) return specialId
  if (redirects >= 5 || url.pathname.startsWith('/songlist/')) throw new Error('酷狗分享链接未包含有效歌单 ID')
  const response = await fetch(url, { redirect: 'manual', headers: { 'User-Agent': 'Mozilla/5.0' } })
  await response.body?.cancel()
  const location = response.headers.get('location')
  if (response.status >= 300 && response.status < 400 && location) {
    return resolveKugouPlaylistId(new URL(location, url).href, cookie, redirects + 1)
  }
  throw new Error('酷狗分享链接未返回歌单重定向')
}

export const buildKugouPlaylistRequest = (id, { page = 1, pagesize = 100, clienttime = Date.now(), mid = randomMid() } = {}) => {
  const size = Number(pagesize) > 0 ? Number(pagesize) : 100
  const currentPage = Number(page) > 0 ? Number(page) : 1
  const params = {
    appid: 1058, srcappid: 2919, clientver: 20000, clienttime,
    mid, uuid: mid, dfid: '-', uid: 0, token: '', type: 0, module: 'playlist',
    page: currentPage, pagesize: size,
    ...(isKugouCollectionId(id) ? { global_collection_id: text(id) } : { specialid: text(id) }),
  }
  return {
    base: 'https://pubsongscdn.kugou.com',
    path: '/v2/get_other_list_file',
    signed: false,
    headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://activity.kugou.com/' },
    params: { ...params, signature: buildKugouSignature(params, '', H5_SIGN_SALT) },
  }
}

export const isKugouCollectionId = (value = '') => /^collection_[A-Za-z0-9_]+$/i.test(text(value))

export const encryptKugouRsa = (data, profile = KUGOU_PROFILES.lite) =>
  kugouRsaEncrypt(data, profile?.name === 'standard' ? 'standard' : 'lite')

const runKugouWithDeviceReg = async (cookie, profile, operation) => {
  let activeCookie = prepareKugouAudioCookie(cookie, profile)
  try {
    return await operation(activeCookie)
  } catch (error) {
    const dfid = text(activeCookie.dfid || activeCookie.kg_dfid)
    if (Number(error?.code || error?.error_code) !== 20028 || (dfid && dfid !== '-')) throw error
    activeCookie = await registerKugouDevice(activeCookie, profile, requestKugou)
    return operation(activeCookie)
  }
}

const fetchAuthenticatedKugouPlaylist = async (collectionId, cookie) => {
  const profile = resolveKugouProfile(cookie)
  const pagesize = 100
  const maxPages = 10
  const allSongs = []
  let total = Infinity
  for (let page = 0; page < maxPages && allSongs.length < total; page += 1) {
    const data = await runKugouWithDeviceReg(cookie, profile, (activeCookie) => requestKugou('/pubsongs/v2/get_other_list_file_nofilt', {
      method: 'GET',
      params: {
        area_code: 1,
        begin_idx: page * pagesize,
        plat: 1,
        type: 1,
        mode: 1,
        personal_switch: 1,
        extend_fields: 'abtags,hot_cmt,popularization',
        pagesize,
        global_collection_id: collectionId,
      },
      cookie: activeCookie,
      profile,
    }))
    if (Number(data?.status) !== 1) return null
    const batch = Array.isArray(data?.data?.songs)
      ? data.data.songs
      : Array.isArray(data?.data?.info) ? data.data.info : []
    total = Number(data?.data?.count ?? batch.length)
    if (!batch.length) break
    allSongs.push(...batch)
    if (batch.length < pagesize) break
  }
  return allSongs.map(mapKugouSong).filter((song) => song.id)
}

const playlist = async (id, cookie) => {
  let resolvedId = ''
  try {
    resolvedId = await resolveKugouPlaylistId(id, cookie)
    const allSongs = []
    const mid = randomMid()
    let page = 1
    let total = Infinity
    while (allSongs.length < total) {
      const request = buildKugouPlaylistRequest(resolvedId, { page, mid })
      const data = await requestKugou(request.path, request)
      if (Number(data?.status) !== 1) throw new Error(data?.errmsg || '酷狗歌单接口请求失败')
      const pageSongs = Array.isArray(data?.data?.info) ? data.data.info : []
      total = Number(data?.data?.count || 0)
      if (!pageSongs.length) break
      allSongs.push(...pageSongs)
      page += 1
    }
    const mapped = allSongs.map(mapKugouSong).filter((song) => song.id)
    if (mapped.length) return mapped
  } catch (error) {
    // 公开 H5 歌单接口对私密歌单返回 20010 或异常；先记录并允许带登录态的私密歌单接口兜底
    if (!isKugouNonFatalError(error) && !(text(cookie?.token) && text(cookie?.userid) && isKugouCollectionId(resolvedId))) {
      throw error
    }
  }

  if (text(cookie?.token) && text(cookie?.userid) && isKugouCollectionId(resolvedId)) {
    try {
      const authSongs = await fetchAuthenticatedKugouPlaylist(resolvedId, cookie)
      if (Array.isArray(authSongs)) return authSongs
    } catch (error) {
      if ([35005, 20018].includes(Number(error?.code || error?.error_code))) {
        throw Object.assign(new Error('酷狗 token 已失效，请重新登录'), { code: 'MUSIC_ACCOUNT_INVALID' })
      }
      if (!isKugouNonFatalError(error)) throw error
    }
  }
  return []
}

const KUGOU_QUALITY_MAP = {
  standard: { request: 128, name: '标准' },
  '128': { request: 128, name: '标准' },
  '320': { request: 320, name: '极高' },
  exhigh: { request: 320, name: '极高' },
  flac: { request: 'flac', name: '无损' },
  lossless: { request: 'flac', name: '无损' },
  hires: { request: 'high', name: 'Hi-Res音质' },
  atmos: { request: 'viper_atmos', name: '蝰蛇全景声2.0' },
  master: { request: 'super', name: '母带' },
  viper_atmos: { request: 'viper_atmos', name: '蝰蛇全景声2.0' },
  viper_tape: { request: 'viper_tape', name: '蝰蛇母带音质' },
  viper_clear: { request: 'viper_clear', name: '蝰蛇超清音质' },
  viper_hifi: { request: 'viper_hifi', name: '蝰蛇HiFi音质' },
  acappella: { request: 'magic_acappella', name: '人声伴奏' },
  multitrack: { request: 'multitrack', name: '多轨音质' },
}

export const getKugouQuality = (quality = 'standard') => KUGOU_QUALITY_MAP[String(quality).toLowerCase()] || KUGOU_QUALITY_MAP.standard

/**
 * 酷狗 /v5/url 返回的 volume 为歌曲绝对响度（LUFS，如 -10.4），volume_peak 为 True Peak（dBFS，如 -0.1 / +0.2）。
 * 统一换算为与 QQ / 网易云 / 汽水一致的 -18 LUFS 增益修正值（gain）与线性峰值（peak）。
 */
export const mapKugouLoudness = (info = {}) => {
  const toFinite = (v) => (v !== null && v !== undefined && v !== '' && typeof v !== 'boolean' && Number.isFinite(Number(v))) ? Number(v) : undefined
  const rawVolume = toFinite(info.volume)
  const rawPeak = toFinite(info.volume_peak)
  if (rawVolume === 0 && rawPeak === 0) return undefined
  const gain = lufsToReplayGain(rawVolume)
  const peak = dbfsToLinearPeak(rawPeak)
  const loudness = {}
  if (gain !== undefined) loudness.gain = gain
  if (peak !== undefined) loudness.peak = peak
  return Object.keys(loudness).length ? loudness : undefined
}

export const getKugouActualQuality = (info = {}) => {
  const responseQuality = text(info.quality || info.quality_name).toLowerCase()
  const explicit = KUGOU_QUALITY_MAP[responseQuality] ||
    Object.values(KUGOU_QUALITY_MAP).find((quality) => quality.request === responseQuality)
  if (explicit && !['super', 'high', 'flac', '320', '128'].includes(responseQuality)) return explicit

  const bitrate = Number(info.bitRate ?? info.bitrate ?? info.bit_rate ?? 0)
  const kbps = bitrate > 10_000 ? bitrate / 1000 : bitrate
  const fileSize = Number(info.fileSize ?? info.filesize ?? info.file_size ?? 0)
  const rawDuration = Number(info.timeLength ?? info.timelength ?? info.duration ?? 0)
  const durationSec = rawDuration > 10_000 ? rawDuration / 1000 : rawDuration
  const estimatedKbps = fileSize > 0 && durationSec > 0 ? (fileSize * 8) / durationSec / 1000 : 0
  const effectiveKbps = kbps > 0 ? kbps : estimatedKbps
  const extension = text(info.extName || info.extname || info.ext || '').toLowerCase()
  if (extension || effectiveKbps > 0) {
    if (extension === 'flac' || effectiveKbps >= 700) {
      return effectiveKbps >= 1450 ? KUGOU_QUALITY_MAP.hires : KUGOU_QUALITY_MAP.flac
    }
    if (effectiveKbps >= 280) return KUGOU_QUALITY_MAP['320']
    return KUGOU_QUALITY_MAP.standard
  }

  return KUGOU_QUALITY_MAP.standard
}

const positive = (value) => value === true || Number(value) > 0 || ['true', 'yes', 'vip'].includes(String(value || '').toLowerCase())
const svip = (value) => value === true || Number(value) > 0 || ['true', 'yes', 'svip', 'super_vip', 'supervip'].includes(String(value || '').toLowerCase())

export const parseKugouVipTime = (value) => {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return 0
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value > 100_000_000_000 ? value : value * 1000
  }
  const valueText = text(value)
  if (!valueText || valueText.startsWith('0000-')) return 0
  if (/^\d{10}$/.test(valueText)) return Number(valueText) * 1000
  if (/^\d{13}$/.test(valueText)) return Number(valueText)
  const candidate = valueText.replace(' ', 'T')
  const timestamp = Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(candidate) ? candidate : `${candidate}+08:00`)
  return Number.isFinite(timestamp) ? timestamp : 0
}

export const summarizeKugouMemberships = (payload = {}, now = Date.now()) => {
  const data = payload?.data?.data || payload?.data || payload || {}
  const memberships = new Map()
  const add = (id, name, expires, flag) => {
    const expiresAt = parseKugouVipTime(expires)
    const item = {
      id,
      name,
      expireTime: expiresAt ? text(expires) : '',
      expiresAt,
      status: expiresAt ? (expiresAt > now ? 'active' : 'expired') : (positive(flag) ? 'active' : 'inactive'),
    }
    const previous = memberships.get(id)
    if (!previous || expiresAt > (previous.expiresAt || 0) || (item.status === 'active' && previous.status !== 'active')) {
      memberships.set(id, item)
    }
  }
  for (const item of Array.isArray(data.busi_vip) ? data.busi_vip : []) {
    const business = text(item?.busi_type).toLowerCase()
    const product = text(item?.product_type).toLowerCase()
    if (!business || !product) continue
    const label = business === 'concept'
      ? (product === 'tvip' ? '概念畅听VIP' : product === 'svip' ? '概念VIP' : `概念${product.toUpperCase()}`)
      : `${business}/${product}`
    add(`${business}/${product}`, label, item?.vip_end_time || item?.vip_clearday, item?.is_vip)
  }
  const ordinaryExpire = data.vip_end_time || data.expire_time || data.expire
  if (parseKugouVipTime(ordinaryExpire) || positive(data.is_vip) || Number(data.vip_type) > 0) {
    add('regular/vip', '豪华VIP', ordinaryExpire, data.is_vip || data.vip_type)
  }
  const superExpire = data.su_vip_end_time || data.su_vip_clearday
  if (parseKugouVipTime(superExpire) || [data.is_svip, data.isSvip, data.svip, data.super_vip, data.superVip, data.is_super_vip, data.isSuperVip].some(svip)) {
    add('regular/svip', '超级VIP', superExpire, data.is_svip ?? data.super_vip ?? 1)
  }
  return [...memberships.values()].map(({ expiresAt, ...rest }) => rest)
}

export const mapKugouMembership = (payload = {}, cookie = {}, now = Date.now()) => {
  const data = payload?.data?.data || payload?.data || payload || {}
  const vipType = Number(data.vip_type ?? data.vipType ?? data.type ?? cookie.vip_type ?? 0) || 0
  const busiVip = Array.isArray(data.busi_vip) ? data.busi_vip : []
  let conceptSvip = false
  let conceptTvip = false
  let conceptOtherVip = false
  let busiRegularVip = false
  let busiRegularSvip = false
  let conceptExpireTime = ''
  let conceptExpireAt = 0

  for (const item of busiVip) {
    if (!item || typeof item !== 'object') continue
    const business = text(item.busi_type).toLowerCase()
    const product = text(item.product_type).toLowerCase()
    const rawExpire = item.vip_end_time || item.vip_clearday
    const expiresAt = parseKugouVipTime(rawExpire)
    const active = expiresAt > 0 ? expiresAt > now : positive(item.is_vip)
    if (!active) continue
    if (business === 'concept') {
      if (product === 'svip') conceptSvip = true
      else if (product === 'tvip') conceptTvip = true
      else conceptOtherVip = true
      if (expiresAt > conceptExpireAt) {
        conceptExpireAt = expiresAt
        conceptExpireTime = text(rawExpire)
      }
    } else if (['svip', 'super_vip', 'supervip'].includes(product)) {
      busiRegularSvip = true
    } else if (product.includes('vip') || positive(item.is_vip)) {
      busiRegularVip = true
    }
  }

  const superExpireRaw = data.su_vip_end_time || data.su_vip_clearday
  const superExpireAt = parseKugouVipTime(superExpireRaw)
  const topLevelSvip = [
    data.is_svip, data.isSvip, data.svip, data.super_vip, data.superVip,
    data.is_super_vip, data.isSuperVip,
  ].some(svip) || ['svip', 'super_vip', 'supervip'].includes(String(data.product_type ?? data.productType ?? data.vip_name ?? data.vipName ?? '').toLowerCase())
  // 注意：概念版 busi_vip 中 busi_type=concept 的 product_type=svip 仅代表概念版 VIP，
  // 对齐 KuGouMusicApi/module/privilege_lite.js，不能播放蝰蛇母带/超清/全景声，仅正版超级 VIP 具备 SVIP 权限。
  const isSvip = busiRegularSvip || (superExpireAt > 0 ? superExpireAt > now : topLevelSvip)

  const ordinaryExpireRaw = data.vip_end_time || data.expire_time || data.expire
  const ordinaryExpireAt = parseKugouVipTime(ordinaryExpireRaw)
  const topLevelVip = [data.is_vip, data.isVip, data.vip, data.vip_status, data.vipStatus].some(positive) || vipType > 0
  const ordinaryVipActive = ordinaryExpireAt > 0 ? ordinaryExpireAt > now : topLevelVip

  const conceptVip = conceptSvip || conceptTvip || conceptOtherVip
  const conceptTier = conceptSvip ? 'svip' : conceptTvip ? 'tvip' : conceptVip ? 'vip' : ''
  const isVip = isSvip || busiRegularVip || ordinaryVipActive || conceptVip
  const memberships = summarizeKugouMemberships(data, now)
  const activeExpire = (superExpireAt > now && text(superExpireRaw))
    || conceptExpireTime
    || (ordinaryExpireAt > now && text(ordinaryExpireRaw))
    || memberships.find((item) => item.status === 'active' && item.expireTime)?.expireTime
    || ''

  return {
    vipType,
    isVip,
    isSvip,
    canPlayVip: isVip,
    canPlaySvip: isSvip,
    conceptVip,
    ...(conceptTier ? { conceptTier } : {}),
    ...(activeExpire ? { vipExpireTime: activeExpire } : {}),
    ...(memberships.length ? { memberships } : {}),
  }
}
const KUGOU_FAIL_LABELS = {
  pkg: '版权受限',
  buy: '需购买/会员',
  vip: '需会员',
  ssa: '需要验证',
}

/**
 * 选择主用身份：显式标注平台时以标注为准；没有标注时，带登录凭证沿用 lite
 * （Meting 的扫码登录是 lite appid 体系签发的 token），匿名则走标准版
 */
export const resolveKugouProfile = (cookie = {}) => {
  const platform = normalizeKugouPlatform(cookie.KUGOU_API_PLATFORM || cookie.kg_platform)
  if (platform === 'lite') return KUGOU_PROFILES.lite
  if (platform === 'standard') return KUGOU_PROFILES.standard
  return text(cookie.token) ? KUGOU_PROFILES.lite : KUGOU_PROFILES.standard
}

const otherKugouProfile = (profile) => (profile.name === 'lite' ? KUGOU_PROFILES.standard : KUGOU_PROFILES.lite)

/** 备用请求移除账号凭证，保留配套的 mid 和 dfid 设备信息 */
const anonymousKugouCookie = (cookie = {}) => ({ ...cookie, token: '', userid: '', auth: '', vip_token: '', __raw: '' })

export const buildKugouAudioParams = (hash, albumAudioId, requested, cookie, profile = KUGOU_PROFILES.lite) => ({
  album_id: 0, area_code: 1, hash, ssa_flag: 'is_fromtrack', version: 11430, clientver: 11430,
  page_id: profile.pageId, quality: requested.request, album_audio_id: albumAudioId,
  behavior: 'play', pid: profile.pid, cmd: 26, pidversion: 3001, cdnBackup: 1,
  IsFreePart: profile.isFreePart, ppage_id: profile.ppageId, module: '',
  key: buildKugouTrackKey(hash, cookie, profile),
})

const requestKugouAudioInfo = async (hash, albumAudioId, requested, cookie, profile) => {
  const data = await requestKugou('/v5/url', {
    params: buildKugouAudioParams(hash, albumAudioId, requested, cookie, profile),
    cookie,
    profile,
    headers: { 'x-router': 'trackercdn.kugou.com' },
  })
  return data?.data || data
}

const requestKugouAuthorizedAudioInfo = async (hash, albumAudioId, requested, cookie, profile) => {
  if (!text(cookie.token) || !text(cookie.userid)) return null
  let authorization = text(cookie.auth)
  if (!authorization) {
    const verified = await requestKugou('/v1/user_verify', {
      params: { module_id: 51 }, cookie, profile, timeoutMs: 10_000,
      headers: { 'x-router': 'trackercdngz.kugou.com' },
    })
    authorization = Number(verified?.status) === 1 ? text(verified?.data?.auth) : ''
  }
  if (!authorization) return null
  const grant = await requestKugou('/v1/authorization', {
    params: { authorization, module_id: 51, album_audio_id: albumAudioId, hash, clientver: 11561 },
    cookie, profile, timeoutMs: 10_000, headers: { 'x-router': 'trackercdngz.kugou.com' },
  })
  if (Number(grant?.status) !== 1) return null
  const auth = text(grant?.data?.auth)
  const openTime = Number(grant?.data?.open_time)
  if (!auth || !Number.isFinite(openTime) || openTime <= 0) return null
  const { IsFreePart, ...params } = buildKugouAudioParams(hash, albumAudioId, requested, cookie, profile)
  const data = await requestKugou('/tracker/v5/url', {
    params: { ...params, auth, open_time: openTime, need_m: 0, ptype: 0, need_ogg: 1, mtype: 0, module_id: 51, clientver: 11561 },
    cookie, profile, timeoutMs: 10_000,
  })
  return data?.data || data
}

const pickKugouPrivAudioInfo = (payload, requestedQuality) => {
  const candidates = []
  const collect = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) {
      node.forEach(collect)
      return
    }
    if (node.info && typeof node.info === 'object') candidates.push(node.info)
    if (node.tracker_url || node.play_url || node.url || node.backupUrl || node.backup_url) candidates.push(node)
    if (Array.isArray(node.relate_goods)) node.relate_goods.forEach(collect)
    if (Array.isArray(node.data)) node.data.forEach(collect)
  }
  collect(payload?.data || payload)
  const playable = candidates.filter((item) => Boolean(kugouAudioLink(item)))
  if (!playable.length) return null
  const target = String(requestedQuality ?? '').toLowerCase()
  return playable.find((item) => text(item.quality || item.quality_name).toLowerCase() === target) || playable[0]
}

// 对齐 KuGouMusicApi module/song_url_new.js (/v6/priv_url)，作为概念版带 vip_token 时的补充取链路径
const requestKugouPrivAudioInfo = async (hash, albumAudioId, requested, cookie, profile) => {
  if (profile.name !== 'lite' || !text(cookie.token) || !text(cookie.userid) || !text(cookie.vip_token)) return null
  const clienttimeMs = Date.now()
  const body = {
    area_code: '1',
    behavior: 'play',
    qualities: ['128', '320', 'flac', 'high', 'multitrack', 'viper_atmos', 'viper_tape', 'viper_clear', 'super'],
    resource: {
      album_audio_id: albumAudioId,
      collect_list_id: '3',
      collect_time: clienttimeMs,
      hash,
      id: 0,
      page_id: 1,
      type: 'audio',
    },
    token: text(cookie.token),
    tracker_param: {
      all_m: 1,
      auth: text(cookie.auth),
      is_free_part: 0,
      key: buildKugouTrackKey(hash, cookie, profile),
      module_id: 0,
      need_climax: 1,
      need_xcdn: 1,
      open_time: '',
      pid: String(profile.pid),
      pidversion: '3001',
      priv_vip_type: '6',
      viptoken: text(cookie.vip_token),
    },
    userid: text(cookie.userid),
    vip: Number(cookie.vip_type || 0) || 0,
  }
  const data = await requestKugou('/v6/priv_url', {
    method: 'POST',
    body,
    cookie,
    profile,
    timeoutMs: 10_000,
    headers: { 'x-router': 'tracker.kugou.com' },
  })
  return pickKugouPrivAudioInfo(data, requested.request)
}

const kugouAudioLink = (info) =>
  [info?.play_url, info?.url, info?.ori_url, info?.tracker_url, info?.backupUrl, info?.backup_url].flat()
    .find((value) => {
      if (typeof value !== 'string' || !/^https?:\/\/\S+$/i.test(value.trim())) return false
      try {
        return Boolean(new URL(value.trim()).hostname)
      } catch {
        return false
      }
    })?.trim() || ''

const describeKugouAudioFailure = (info = {}) => {
  const steps = Array.isArray(info?.fail_process) ? info.fail_process : []
  const label = steps.map((step) => KUGOU_FAIL_LABELS[step] || step).join(' / ')
  return text(label || info?.error_msg || info?.error || '')
}

const audioUrl = async (id, quality, cookie) => {
  const { hash, albumAudioId } = normalizeKugouId(id)
  const requested = getKugouQuality(quality)
  const primary = resolveKugouProfile(cookie)
  let deviceCookie = prepareKugouAudioCookie(cookie, primary)
  // 不同客户端可用曲库可能不同，主请求无地址时使用另一平台匿名重试一次
  const attempts = [primary, otherKugouProfile(primary)]
  let reason = ''
  let pic = ''
  for (const [index, profile] of attempts.entries()) {
    let attemptCookie = prepareKugouAudioCookie(index === 0 ? deviceCookie : anonymousKugouCookie(deviceCookie), profile)
    let registrationAttempted = false
    const withDeviceRegistration = async (operation) => {
      try {
        return await operation()
      } catch (error) {
        const dfid = text(attemptCookie.dfid || attemptCookie.kg_dfid)
        if (Number(error.code) !== 20028 || (dfid && dfid !== '-') || registrationAttempted) throw error
        registrationAttempted = true
        try {
          attemptCookie = await registerKugouDevice(attemptCookie, profile, requestKugou)
          if (index === 0) deviceCookie = attemptCookie
        } catch {
          // 注册失败保留原始验证原因，继续尝试其他可用播放链路
          throw error
        }
        return operation()
      }
    }
    let info
    try {
      info = await withDeviceRegistration(() => requestKugouAudioInfo(hash, albumAudioId, requested, attemptCookie, profile))
    } catch (error) {
      if (!isKugouNonFatalError(error)) throw error
      reason = text(error.message) || reason
    }
    reason = describeKugouAudioFailure(info) || reason
    if (!kugouAudioLink(info)) {
      try {
        const authorized = await withDeviceRegistration(() => requestKugouAuthorizedAudioInfo(hash, albumAudioId, requested, attemptCookie, profile))
        if (authorized) {
          pic ||= imageUrl(info?.trans_param?.union_cover || info?.img || info?.image)
          info = authorized
        }
      } catch (error) {
        // Auth 为补充链路，请求失败仍保留原有备用身份的播放机会
        reason = text(error.message) || reason
      }
    }
    if (!kugouAudioLink(info)) {
      try {
        const privileged = await withDeviceRegistration(() => requestKugouPrivAudioInfo(hash, albumAudioId, requested, attemptCookie, profile))
        if (privileged) {
          pic ||= imageUrl(info?.trans_param?.union_cover || info?.img || info?.image)
          info = privileged
        }
      } catch (error) {
        reason = text(error.message) || reason
      }
    }
    const cover = imageUrl(info?.trans_param?.union_cover || info?.img || info?.image)
    pic ||= cover
    const url = kugouAudioLink(info)
    if (url) {
      const actual = getKugouActualQuality(info)
      return {
        url, quality: actual.name,
        duration: Number(info?.timeLength || info?.duration || 0) || undefined,
        loudness: mapKugouLoudness(info),
        pic: cover || pic,
      }
    }
    reason = describeKugouAudioFailure(info) || reason
  }
  return { url: '', reason: reason || '该曲目当前无可播放地址', ...(pic ? { pic } : {}) }
}
const lyric = async (id, cookie) => {
  const { hash } = normalizeKugouId(id)
  const searchData = await requestKugou('/search', {
    base: LYRIC_BASE, params: { ver: 1, man: 'yes', client: 'pc', hash }, cookie, signed: false,
  })
  const item = searchData?.candidates?.[0]
  if (!item?.id || !item?.accesskey) return { lyric: '' }
  const result = await requestKugou('/download', {
    base: LYRIC_BASE, params: { ver: 1, client: 'pc', id: item.id, accesskey: item.accesskey, fmt: 'lrc', charset: 'utf8' }, cookie, signed: false,
  })
  const content = result?.content || ''
  return { lyric: content ? Buffer.from(content, 'base64').toString('utf8') : '' }
}

const normalizeKugouPlaylistFilter = (value = '') => {
  const filter = text(value).toLowerCase()
  if (['liked', 'created', 'collected', 'all'].includes(filter)) return filter
  return 'all'
}

const filterKugouPlaylists = (playlists = [], filter = 'all') => {
  const mode = normalizeKugouPlaylistFilter(filter)
  if (mode === 'liked') return playlists.filter((item) => item.category === 'liked' || item.isLiked)
  if (mode === 'created') return playlists.filter((item) => item.category === 'created' || item.category === 'liked')
  if (mode === 'collected') return playlists.filter((item) => item.category === 'collected')
  return playlists
}

const requireKugouLogin = (cookie = {}) => {
  const token = text(cookie.token)
  const userid = text(cookie.userid)
  if (!token || !userid) {
    throw Object.assign(new Error('酷狗音乐 Cookie 缺少 token 或 userid 登录凭证'), { code: 'MUSIC_ACCOUNT_INVALID' })
  }
  return { token, userid }
}

export const buildKugouUserDetailRequest = (cookie = {}, {
  clienttime = Math.floor(Date.now() / 1000),
  profile = resolveKugouProfile(cookie),
} = {}) => {
  const { token, userid } = requireKugouLogin(cookie)
  return {
    path: '/v3/get_my_info',
    method: 'POST',
    params: { plat: 1 },
    body: {
      visit_time: clienttime,
      usertype: 1,
      p: encryptKugouRsa({ token, clienttime }, profile).toUpperCase(),
      userid: Number(userid) || userid,
    },
    headers: { 'x-router': 'usercenter.kugou.com' },
    profile,
  }
}

export const buildKugouUserPlaylistRequest = (cookie = {}, {
  page = 1,
  pagesize = 100,
  profile = resolveKugouProfile(cookie),
} = {}) => {
  const { token, userid } = requireKugouLogin(cookie)
  return {
    path: '/v7/get_all_list',
    method: 'POST',
    params: { plat: 1, userid: Number(userid) || userid, token },
    body: {
      userid,
      token,
      total_ver: 979,
      type: 2,
      page,
      pagesize,
    },
    headers: { 'x-router': 'cloudlist.service.kugou.com' },
    profile,
  }
}

export const mapKugouUserPlaylist = (item = {}, currentUserId = '') => {
  if (!item || Number(item.is_del) === 1 || (item.status !== undefined && Number(item.status) === 0)) return null
  const id = text(item.global_collection_id || item.list_create_gid || item.gid || item.specialid || item.listid)
  if (!id) return null
  const title = text(item.name || item.specialname || item.title)
  const isLiked = Number(item.listid) === 2 || Number(item.type) === 1 || title === '我喜欢'
  const creatorId = text(item.list_create_userid || item.userid)
  const isCollected = !isLiked && (
    Number(item.source) === 2
    || (creatorId && currentUserId && creatorId !== String(currentUserId))
  )
  const category = isLiked ? 'liked' : isCollected ? 'collected' : 'created'
  const isPrivate = Number(item.is_pri) === 1 || (item.is_publish !== undefined && Number(item.is_publish) === 0)
  return {
    id,
    title: title || (isLiked ? '我喜欢' : '未命名歌单'),
    author: text(item.list_create_username || item.nickname || item.username),
    pic: imageUrl(item.pic || item.img || item.image || item.imgurl),
    url: id,
    trackCount: Number(item.count ?? item.song_count ?? item.trackCount ?? 0) || 0,
    category,
    isLiked,
    isPrivate,
    source: 'kugou',
  }
}

const isKugouDetailAuthError = (error) => [35005, 20018, 20006].includes(Number(error?.code || error?.error_code))
const isKugouPlaylistAuthError = (error) => [35005, 20018, 20017, 20006, 20010].includes(Number(error?.code || error?.error_code))

const getUserProfile = async (cookie) => {
  const { userid } = requireKugouLogin(cookie)
  const profile = resolveKugouProfile(cookie)
  const detailReq = buildKugouUserDetailRequest(cookie, { profile })
  const [detailSettled, vipSettled] = await Promise.allSettled([
    runKugouWithDeviceReg(cookie, profile, (activeCookie) => requestKugou(detailReq.path, {
      method: detailReq.method,
      params: detailReq.params,
      body: detailReq.body,
      headers: detailReq.headers,
      cookie: activeCookie,
      profile,
    })),
    runKugouWithDeviceReg(cookie, profile, (activeCookie) => requestKugou('/v1/get_union_vip', {
      base: 'https://kugouvip.kugou.com',
      params: { busi_type: 'concept' },
      cookie: activeCookie,
      profile,
    })),
  ])

  if (detailSettled.status === 'rejected') {
    if (isKugouDetailAuthError(detailSettled.reason)) {
      throw Object.assign(new Error('酷狗账号登录已失效，请重新登录'), { code: 'MUSIC_ACCOUNT_INVALID' })
    }
    if (vipSettled.status === 'rejected') throw detailSettled.reason
  }
  if (vipSettled.status === 'rejected' && isKugouDetailAuthError(vipSettled.reason)) {
    throw Object.assign(new Error('酷狗账号登录已失效，请重新登录'), { code: 'MUSIC_ACCOUNT_INVALID' })
  }

  const detail = detailSettled.status === 'fulfilled' ? (detailSettled.value?.data || detailSettled.value || {}) : {}
  const vipData = vipSettled.status === 'fulfilled' ? vipSettled.value : {}
  const membership = mapKugouMembership(vipData, cookie)
  const stats = {}
  if (detail.follows !== undefined) stats.follows = Number(detail.follows) || 0
  if (detail.fans !== undefined) stats.fans = Number(detail.fans) || 0
  if (detail.total_listen_count !== undefined) stats.listenSongs = Number(detail.total_listen_count) || 0

  return {
    platform: 'kugou',
    kugouPlatform: profile.name,
    userId: text(detail.userid || detail.user_id || userid),
    nickname: text(detail.nickname || detail.nick_name || vipData?.data?.nickname) || '酷狗用户',
    avatarUrl: imageUrl(detail.pic || detail.avatar || detail.headimg || vipData?.data?.avatar),
    signature: text(detail.descri || detail.signature || detail.intro),
    ...membership,
    stats,
  }
}

const getUserPlaylists = async (filter, cookie) => {
  const { userid } = requireKugouLogin(cookie)
  const profile = resolveKugouProfile(cookie)
  const pagesize = 100
  const maxPages = 5
  const results = []
  const seen = new Set()

  for (let page = 1; page <= maxPages; page += 1) {
    const req = buildKugouUserPlaylistRequest(cookie, { page, pagesize, profile })
    let data
    try {
      data = await runKugouWithDeviceReg(cookie, profile, (activeCookie) => requestKugou(req.path, {
        method: req.method,
        params: req.params,
        body: req.body,
        headers: req.headers,
        cookie: activeCookie,
        profile,
      }))
    } catch (error) {
      if (isKugouPlaylistAuthError(error)) {
        throw Object.assign(new Error('酷狗账号登录已失效，请重新登录'), { code: 'MUSIC_ACCOUNT_INVALID' })
      }
      throw error
    }
    const list = Array.isArray(data?.data?.info) ? data.data.info : []
    for (const raw of list) {
      const mapped = mapKugouUserPlaylist(raw, userid)
      if (mapped && !seen.has(mapped.id)) {
        seen.add(mapped.id)
        results.push(mapped)
      }
    }
    if (list.length < pagesize) break
  }

  results.sort((a, b) => Number(b.isLiked) - Number(a.isLiked))
  return filterKugouPlaylists(results, filter)
}

const KUGOU_LIKED_LIST_CACHE_TTL_MS = 5 * 60 * 1000
const KUGOU_LIKED_LIST_CACHE_MAX = 256
const kugouLikedListCache = new Map()
let kugouLikedListCacheFetchRef = null

const resolveKugouLikedListMeta = async (cookie, profile) => {
  const { userid } = requireKugouLogin(cookie)
  if (kugouLikedListCacheFetchRef !== globalThis.fetch) {
    kugouLikedListCache.clear()
    kugouLikedListCacheFetchRef = globalThis.fetch
  }
  const cacheKey = `${userid}:${profile.name}`
  const cached = kugouLikedListCache.get(cacheKey)
  if (cached && Date.now() - cached.at < KUGOU_LIKED_LIST_CACHE_TTL_MS) {
    return cached.value
  }
  const req = buildKugouUserPlaylistRequest(cookie, { page: 1, pagesize: 100, profile })
  let data
  try {
    data = await runKugouWithDeviceReg(cookie, profile, (activeCookie) => requestKugou(req.path, {
      method: req.method,
      params: req.params,
      body: req.body,
      headers: req.headers,
      cookie: activeCookie,
      profile,
    }))
  } catch (error) {
    if (isKugouPlaylistAuthError(error)) {
      throw Object.assign(new Error('酷狗账号登录已失效，请重新登录'), { code: 'MUSIC_ACCOUNT_INVALID' })
    }
    throw error
  }
  const list = Array.isArray(data?.data?.info) ? data.data.info : []
  const liked = list.find((item) => item && Number(item.is_del) !== 1 && (
    Number(item.listid) === 2 || Number(item.type) === 1 || text(item.name) === '我喜欢'
  ))
  const value = {
    listid: Number(liked?.listid || 2),
    globalCollectionId: text(liked?.global_collection_id || liked?.list_create_gid || liked?.gid),
  }
  kugouLikedListCache.delete(cacheKey)
  kugouLikedListCache.set(cacheKey, { value, at: Date.now() })
  while (kugouLikedListCache.size > KUGOU_LIKED_LIST_CACHE_MAX) {
    const oldest = kugouLikedListCache.keys().next().value
    if (oldest === undefined) break
    kugouLikedListCache.delete(oldest)
  }
  return value
}

const findKugouLikedFileId = async (globalCollectionId, targetHash, cookie, profile) => {
  if (!globalCollectionId) return 0
  const normalizedHash = text(targetHash).toLowerCase()
  const pagesize = 100
  const maxPages = 20
  let total = Infinity
  for (let page = 0; page < maxPages && page * pagesize < total; page += 1) {
    let data
    try {
      data = await runKugouWithDeviceReg(cookie, profile, (activeCookie) => requestKugou('/pubsongs/v2/get_other_list_file_nofilt', {
        method: 'GET',
        params: {
          area_code: 1,
          begin_idx: page * pagesize,
          plat: 1,
          type: 1,
          mode: 1,
          personal_switch: 1,
          pagesize,
          global_collection_id: globalCollectionId,
        },
        cookie: activeCookie,
        profile,
      }))
    } catch (error) {
      if (isKugouPlaylistAuthError(error)) {
        throw Object.assign(new Error('酷狗账号登录已失效，请重新登录'), { code: 'MUSIC_ACCOUNT_INVALID' })
      }
      throw error
    }
    if (Number(data?.status) !== 1) return 0
    const batch = Array.isArray(data?.data?.songs)
      ? data.data.songs
      : Array.isArray(data?.data?.info) ? data.data.info : []
    total = Number(data?.data?.count ?? batch.length)
    for (const item of batch) {
      const itemHash = text(item?.hash || item?.FileHash || item?.filehash).toLowerCase()
      if (itemHash && itemHash === normalizedHash) {
        return Number(item?.fileid ?? item?.file_id ?? 0) || 0
      }
    }
    if (batch.length < pagesize) break
  }
  return 0
}

export const setKugouUserFavorite = async (id, like, rawCookie = '', options = {}) => {
  const cookie = typeof rawCookie === 'string'
    ? { ...parseKugouCookie(rawCookie), __raw: rawCookie }
    : rawCookie
  const { token, userid } = requireKugouLogin(cookie)
  const profile = resolveKugouProfile(cookie)
  const { hash, albumAudioId } = normalizeKugouId(id)
  if (!hash) {
    throw Object.assign(new Error('酷狗歌曲 ID 无效'), { status: 400, code: 'INVALID_SONG_ID' })
  }
  const targetLike = Boolean(like)
  const { listid, globalCollectionId } = await resolveKugouLikedListMeta(cookie, profile)

  if (targetLike) {
    let songName = text(options.name)
    let artistName = text(options.artist)
    let albumId = Number(options.albumId || 0) || 0
    let mixsongId = Number(options.mixsongId || albumAudioId || 0) || 0
    if (!songName) {
      try {
        const detailList = await song(id, cookie)
        const detail = Array.isArray(detailList) ? detailList[0] : null
        if (detail?.name) songName = text(detail.name)
        if (!artistName && detail?.artist) artistName = text(detail.artist)
      } catch {
        // 无法反查曲名时退化使用 hash，不阻塞写入
      }
    }
    const displayName = artistName && songName
      ? `${artistName} - ${songName}`
      : (songName || hash)
    const clienttime = Math.floor(Date.now() / 1000)
    let res
    try {
      res = await runKugouWithDeviceReg(cookie, profile, (activeCookie) => requestKugou('/cloudlist.service/v6/add_song', {
        method: 'POST',
        params: { last_time: clienttime, last_area: 'gztx', userid, token },
        body: {
          userid,
          token,
          listid,
          list_ver: 0,
          type: 0,
          slow_upload: 1,
          scene: 'false;null',
          data: [{
            number: 1,
            name: displayName,
            hash,
            size: 0,
            sort: 0,
            timelen: 0,
            bitrate: 0,
            album_id: albumId,
            mixsongid: mixsongId,
          }],
        },
        cookie: activeCookie,
        profile,
      }))
    } catch (error) {
      if (isKugouPlaylistAuthError(error)) {
        throw Object.assign(new Error('酷狗账号登录已失效，请重新登录'), { code: 'MUSIC_ACCOUNT_INVALID' })
      }
      throw error
    }
    if (Number(res?.status) !== 1) {
      throw Object.assign(
        new Error(text(res?.errmsg || res?.error || '酷狗加入喜欢失败')),
        { status: 422, code: 'FAVORITE_SYNC_REJECTED' },
      )
    }
    const fileid = Number(res?.data?.info?.[0]?.fileid || 0) || undefined
    return {
      success: true,
      platform: 'kugou',
      id: hash,
      liked: true,
      listid,
      ...(fileid ? { fileid } : {}),
    }
  }

  const fileid = await findKugouLikedFileId(globalCollectionId, hash, cookie, profile)
  if (!fileid) {
    return {
      success: true,
      platform: 'kugou',
      id: hash,
      liked: false,
      listid,
      alreadyAbsent: true,
    }
  }
  let res
  try {
    res = await runKugouWithDeviceReg(cookie, profile, (activeCookie) => requestKugou('/v4/delete_songs', {
      method: 'POST',
      body: {
        listid,
        userid,
        data: [{ fileid }],
        type: 0,
        token,
        list_ver: 0,
      },
      headers: { 'x-router': 'cloudlist.service.kugou.com' },
      cookie: activeCookie,
      profile,
    }))
  } catch (error) {
    if (isKugouPlaylistAuthError(error)) {
      throw Object.assign(new Error('酷狗账号登录已失效，请重新登录'), { code: 'MUSIC_ACCOUNT_INVALID' })
    }
    throw error
  }
  if (Number(res?.status) !== 1) {
    throw Object.assign(
      new Error(text(res?.errmsg || res?.error || '酷狗取消喜欢失败')),
      { status: 422, code: 'FAVORITE_SYNC_REJECTED' },
    )
  }
  return {
    success: true,
    platform: 'kugou',
    id: hash,
    liked: false,
    listid,
    fileid,
  }
}

const handle = async (type, id, rawCookie = '', options = {}) => {
  const cookie = { ...parseKugouCookie(rawCookie), __raw: rawCookie }
  if (type === 'search') return search(id, cookie)
  if (type === 'song') return song(id, cookie)
  if (type === 'playlist') return playlist(id, cookie)
  if (type === 'search_playlist') return searchPlaylist(id, cookie)
  if (type === 'album') return album(id, cookie)
  if (type === 'search_album') return searchAlbum(id, cookie)
  if (type === 'url') return audioUrl(id, options.quality || 'standard', cookie)
  if (type === 'lrc') return lyric(id, cookie)
  if (type === 'pic') {
    const audioPic = (await audioUrl(id, 'standard', cookie)).pic || ''
    if (audioPic) return audioPic
    try {
      return (await song(id, cookie))?.[0]?.pic || ''
    } catch {
      return ''
    }
  }
  if (type === 'fm') return personalFm(cookie)
  if (type === 'user_profile') return getUserProfile(cookie)
  if (type === 'user_playlist') return getUserPlaylists(id, cookie)
  return []
}

const support_type = ['url', 'pic', 'lrc', 'song', 'playlist', 'album', 'search', 'search_playlist', 'search_album', 'fm', 'user_profile', 'user_playlist']

export default { register: (ctx) => ctx.register('kugou', { handle, support_type, setFavorite: setKugouUserFavorite }) }
