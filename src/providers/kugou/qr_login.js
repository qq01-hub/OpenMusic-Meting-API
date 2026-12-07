import { createHash, randomUUID } from 'node:crypto'
import { KUGOU_PROFILES, normalizeKugouPlatform, requestKugou } from './index.js'
import { registerKugouDevice } from './device.js'

const LOGIN_BASE = 'https://login-user.kugou.com'
const WEB_SIGN_SALT = 'NVPh5oo715z5DIWAeQlhMDsWXXQV4hwt'
const SRC_APP_ID = 2919
const DEFAULT_MAC = '02:00:00:00:00:00'
const QR_TTL_MS = 5 * 60 * 1000
const MAX_QR_SESSIONS = 500
const sessions = new Map()

const pruneSessions = () => {
  const now = Date.now()
  for (const [key, session] of sessions) {
    if (now > Number(session.expiresAt || 0) + 60_000) {
      sessions.delete(key)
    }
  }
  while (sessions.size > MAX_QR_SESSIONS) {
    const oldest = sessions.keys().next().value
    if (oldest === undefined) break
    sessions.delete(oldest)
  }
}

const text = (value) => String(value ?? '').trim()
const md5 = (value) => createHash('md5').update(String(value)).digest('hex')

const resolveQrProfile = (edition) => {
  const normalized = normalizeKugouPlatform(edition)
  return normalized === 'standard' ? KUGOU_PROFILES.standard : KUGOU_PROFILES.lite
}

const webSignature = (params) => md5(`${WEB_SIGN_SALT}${Object.keys(params)
  .map((key) => `${key}=${params[key]}`)
  .sort()
  .join('')}${WEB_SIGN_SALT}`)

const buildParams = (params = {}, profile = KUGOU_PROFILES.lite) => {
  const clienttime = Math.floor(Date.now() / 1000)
  const values = {
    appid: profile.appid,
    clientver: profile.clientver,
    clienttime,
    dfid: '-',
    mid: '0',
    uuid: '-',
    ...params,
  }
  values.signature = webSignature(values)
  return values
}

const cookieValue = (key, value) => `${key}=${value}`

const randomDeviceCode = () => randomUUID().replaceAll('-', '').slice(0, 10).toUpperCase()
const createDeviceIdentity = () => {
  const guid = md5(randomUUID())
  return {
    guid,
    mid: BigInt(`0x${md5(guid)}`).toString(10),
    dev: randomDeviceCode(),
    mac: DEFAULT_MAC,
  }
}

export const buildKugouQrCookie = (identity) => {
  const device = identity && typeof identity === 'object' ? identity : createDeviceIdentity()
  return [
    cookieValue('KUGOU_API_GUID', device.guid),
    cookieValue('KUGOU_API_MID', device.mid),
    cookieValue('KUGOU_API_DEV', device.dev),
    cookieValue('KUGOU_API_MAC', device.mac || DEFAULT_MAC),
    'dfid=-',
  ].join('; ')
}

const requestKugouQr = async (path, params, cookie = '', profile = KUGOU_PROFILES.lite) => {
  const url = new URL(path, LOGIN_BASE)
  Object.entries(buildParams(params, profile)).forEach(([key, value]) => url.searchParams.set(key, String(value)))
  const response = await fetch(url, {
    signal: AbortSignal.timeout(15000),
    headers: {
      Accept: 'application/json, text/plain, */*',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/122 Safari/537.36',
      Referer: 'https://h5.kugou.com/',
      Origin: 'https://h5.kugou.com',
      ...(cookie ? { Cookie: cookie } : {}),
    },
  })
  if (!response.ok) throw new Error(`酷狗扫码接口返回 ${response.status}`)
  return response.json()
}

// 对齐 KuGouMusicApi login_qr_key.js：外层 appid=1001 模拟 Android 端出码，qrcode_txt 内 appid 决定签发的平台版本（3116 概念版 / 1005 正版）
const createRequest = (device, profile = KUGOU_PROFILES.lite) => requestKugouQr('/v2/qrcode', {
  appid: 1001,
  type: 1,
  plat: 4,
  qrcode_txt: `https://h5.kugou.com/apps/loginQRCode/html/index.html?appid=${profile.appid}&`,
  srcappid: SRC_APP_ID,
}, buildKugouQrCookie(device), profile)

const checkRequest = (key, device, profile = KUGOU_PROFILES.lite) => requestKugouQr('/v2/get_userinfo_qrcode', {
  plat: 4,
  appid: profile.appid,
  srcappid: SRC_APP_ID,
  qrcode: key,
  dev: device.dev,
}, buildKugouQrCookie(device), profile)

export const getKugouQrSession = (key) => sessions.get(text(key)) || null

export const createKugouQrSession = async ({ edition, kugouPlatform, platform, request = createRequest } = {}) => {
  pruneSessions()
  const profile = resolveQrProfile(edition || kugouPlatform || platform)
  const editionLabel = profile.name === 'standard' ? '酷狗正版' : '酷狗概念版'
  const device = createDeviceIdentity()
  const response = await request(device, profile)
  const key = text(response?.data?.qrcode || response?.data?.key || response?.qrcode || response?.key)
  if (!key || Number(response?.status) === 0) {
    throw new Error(response?.error || response?.msg || '获取酷狗登录二维码失败')
  }

  const session = {
    key,
    profile,
    device,
    cookie: buildKugouQrCookie(device),
    expiresAt: Date.now() + QR_TTL_MS,
    phase: 'waiting',
    result: { status: 'waiting', message: `等待酷狗音乐 App 扫码（${editionLabel}）`, kugouPlatform: profile.name },
    inflight: null,
  }
  sessions.set(key, session)
  return {
    platform: 'kugou',
    kugouPlatform: profile.name,
    key,
    qrurl: `https://h5.kugou.com/apps/loginQRCode/html/index.html?qrcode=${encodeURIComponent(key)}`,
    message: `请使用酷狗音乐 App 扫码（${editionLabel}）`,
  }
}

const credentialCookie = (data, session, dfid = '-') => {
  const token = text(data?.token)
  const userid = text(data?.userid || data?.user_id)
  if (!token || !userid) return ''
  const profileName = session.profile?.name || 'lite'
  const values = {
    token,
    userid,
    t1: text(data?.t1),
    vip_token: text(data?.vip_token),
    vip_type: text(data?.vip_type),
    dfid: text(dfid) || '-',
    KUGOU_API_PLATFORM: profileName,
    KUGOU_API_GUID: session.device.guid,
    KUGOU_API_DEV: session.device.dev,
    KUGOU_API_MID: session.device.mid,
    KUGOU_API_MAC: session.device.mac || DEFAULT_MAC,
  }
  return Object.entries(values).filter(([, value]) => value).map(([key, value]) => cookieValue(key, value)).join('; ')
}

export const checkKugouQrSession = async (key, { request = checkRequest, registerDevice } = {}) => {
  const session = getKugouQrSession(key)
  if (!session) return { status: 'expired', message: '二维码会话不存在或已过期' }
  if (session.result?.status === 'confirmed' || session.result?.status === 'expired') return { ...session.result }
  if (Date.now() >= session.expiresAt) {
    session.phase = 'expired'
    session.result = { status: 'expired', message: '二维码已过期，请刷新' }
    sessions.delete(session.key)
    return { ...session.result }
  }
  if (session.inflight) return session.inflight

  const profile = session.profile || KUGOU_PROFILES.lite
  const editionLabel = profile.name === 'standard' ? '酷狗正版' : '酷狗概念版'

  session.inflight = (async () => {
    try {
      const response = await request(session.key, session.device, profile)
      const data = response?.data || {}
      const status = Number(data?.status ?? response?.status)
      if (status === 4) {
        const token = text(data?.token)
        const userid = text(data?.userid || data?.user_id)
        if (!token || !userid) return { status: 'error', message: '酷狗登录成功但未返回 token 或 userid，请重新扫码' }

        let dfid = '-'
        const doRegister = typeof registerDevice === 'function'
          ? registerDevice
          : (request === checkRequest ? (cookieObj, targetProfile) => registerKugouDevice(cookieObj, targetProfile, requestKugou) : null)
        if (doRegister) {
          try {
            const registered = await doRegister({
              token,
              userid,
              dfid: '-',
              KUGOU_API_GUID: session.device.guid,
              KUGOU_API_MID: session.device.mid,
              KUGOU_API_DEV: session.device.dev,
              KUGOU_API_MAC: session.device.mac || DEFAULT_MAC,
              KUGOU_API_PLATFORM: profile.name,
            }, profile)
            const registeredDfid = text(registered?.dfid || (typeof registered === 'string' ? registered : ''))
            if (registeredDfid && registeredDfid !== '-') dfid = registeredDfid
          } catch {
            // 设备注册失败不阻塞登录保存，后续取链/验证会自动补注册
          }
        }

        const cookie = credentialCookie(data, session, dfid)
        if (!cookie) return { status: 'error', message: '酷狗登录成功但未返回 token 或 userid，请重新扫码' }
        session.phase = 'confirmed'
        session.result = {
          status: 'confirmed',
          message: '登录成功',
          cookie,
          userId: userid,
          kugouPlatform: profile.name,
          validation: { valid: true, source: 'qr' },
        }
        setTimeout(() => sessions.delete(session.key), 60_000)
        return { ...session.result }
      }
      if (status === 2) {
        session.phase = 'scanned'
        session.result = { status: 'scanned', message: `已扫码，请在酷狗音乐 App 上确认（${editionLabel}）`, kugouPlatform: profile.name }
      } else if (status === 0 || status === 3) {
        session.phase = 'expired'
        session.result = { status: 'expired', message: '二维码已过期，请刷新', kugouPlatform: profile.name }
        setTimeout(() => sessions.delete(session.key), 60_000)
      } else {
        session.phase = 'waiting'
        session.result = { status: 'waiting', message: `等待酷狗音乐 App 扫码（${editionLabel}）`, kugouPlatform: profile.name }
      }
      return { ...session.result }
    } catch (error) {
      return { status: 'error', message: error?.message || '查询酷狗扫码状态失败' }
    } finally {
      session.inflight = null
    }
  })()

  return session.inflight
}
