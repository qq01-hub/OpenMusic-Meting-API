import { kugouAesDecrypt, kugouAesEncrypt, kugouRandomString, kugouRsaEncrypt } from './crypto.js'
import { prepareKugouAudioCookie, registerKugouDevice } from './device.js'
import {
  KUGOU_PROFILES,
  mergeKugouCookie,
  parseKugouCookie,
  requestKugou,
  resolveKugouProfile,
} from './index.js'

// 对齐 KuGouMusicApi module/login_token.js
const STD_TOKEN_KEY = '90b8382a1bb4ccdcf063102053fd75b8'
const STD_TOKEN_IV = 'f063102053fd75b8'
const LITE_TOKEN_KEY = 'c24f74ca2820225badc01946dba4fdf7'
const LITE_TOKEN_IV = 'adc01946dba4fdf7'
const LITE_T2_KEY = 'fd14b35e3f81af3817a20ae7adae7020'
const LITE_T2_IV = '17a20ae7adae7020'
const LITE_T1_KEY = '5e4ef500e9597fe004bd09a46d8add98'
const LITE_T1_IV = '04bd09a46d8add98'
const DEFAULT_MAC = '02:00:00:00:00:00'
const DEFAULT_LISTEN_MIXSONGID = 666075191

const text = (value) => String(value ?? '').trim()

export const formatKugouLocalDate = (value = new Date()) => {
  const date = value instanceof Date ? value : new Date(value)
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

const ensureDeviceFields = (cookie = {}, profile) => {
  const prepared = prepareKugouAudioCookie(cookie, profile)
  return {
    ...prepared,
    KUGOU_API_DEV: text(prepared.KUGOU_API_DEV) || kugouRandomString(10).toUpperCase(),
    KUGOU_API_MAC: text(prepared.KUGOU_API_MAC) || DEFAULT_MAC,
    dfid: text(prepared.dfid || prepared.kg_dfid) || '-',
  }
}

const runWithDeviceRegistration = async (cookie, profile, request, operation) => {
  let activeCookie = cookie
  let registered = false
  try {
    return { response: await operation(activeCookie), cookie: activeCookie, registered }
  } catch (error) {
    const dfid = text(activeCookie.dfid || activeCookie.kg_dfid)
    if (Number(error?.code || error?.error_code) !== 20028 || (dfid && dfid !== '-')) throw error
    activeCookie = await registerKugouDevice(activeCookie, profile, request)
    registered = true
    return { response: await operation(activeCookie), cookie: activeCookie, registered }
  }
}

const isKugouAuthError = (errorOrCode) => {
  const code = typeof errorOrCode === 'object' ? Number(errorOrCode?.code || errorOrCode?.error_code) : Number(errorOrCode)
  return code === 20018 || code === 35005
}

const extractKugouMessage = (payload, fallback = '') => text(
  payload?.error_msg
  || payload?.errmsg
  || payload?.error
  || payload?.msg
  || payload?.message
  || (typeof payload?.data === 'string' ? payload.data : '')
  || fallback,
)

/**
 * 酷狗 Token 续期（对齐 KuGouMusicApi module/login_token.js -> /v5/login_by_token）。
 * 同时支持标准版（standard, appid=1005）与概念版（lite, appid=3116）。
 */
export const refreshKugouToken = async (rawCookie = '', { request = requestKugou, now = Date.now() } = {}) => {
  const parsed = parseKugouCookie(rawCookie)
  const token = text(parsed.token)
  const userid = text(parsed.userid)
  if (!token || !userid) {
    return { success: false, error: '酷狗 Cookie 缺少 token 或 userid，无法刷新' }
  }

  const profile = resolveKugouProfile(parsed)
  const isLite = profile.name === 'lite'
  const cookie = ensureDeviceFields({ ...parsed, __raw: rawCookie }, profile)

  try {
    const dateNow = Number(now) || Date.now()
    const clienttime = Math.floor(dateNow / 1000)
    const p3 = kugouAesEncrypt(
      { clienttime, token },
      { key: isLite ? LITE_TOKEN_KEY : STD_TOKEN_KEY, iv: isLite ? LITE_TOKEN_IV : STD_TOKEN_IV },
    )
    const encryptParams = kugouAesEncrypt({})
    const pk = kugouRsaEncrypt({ clienttime_ms: dateNow, key: encryptParams.key }, profile.name)

    const buildBody = (activeCookie) => {
      const t2 = kugouAesEncrypt(
        `${activeCookie.KUGOU_API_GUID}|0f607264fc6318a92b9e13c65db7cd3c|${activeCookie.KUGOU_API_MAC}|${activeCookie.KUGOU_API_DEV}|${dateNow}`,
        { key: LITE_T2_KEY, iv: LITE_T2_IV },
      )
      const t1 = kugouAesEncrypt(
        activeCookie.t1 ? `${activeCookie.t1}|${dateNow}` : `|${dateNow}`,
        { key: LITE_T1_KEY, iv: LITE_T1_IV },
      )
      const dataMap = {
        dfid: activeCookie.dfid || '-',
        p3,
        plat: 1,
        t1: isLite ? t1 : 0,
        t2: isLite ? t2 : 0,
        t3: 'MCwwLDAsMCwwLDAsMCwwLDA=',
        pk,
        params: encryptParams.str,
        userid,
        clienttime_ms: dateNow,
      }
      if (isLite) dataMap.dev = activeCookie.KUGOU_API_DEV
      return dataMap
    }

    const { response: res, cookie: finalCookie } = await runWithDeviceRegistration(
      cookie,
      profile,
      request,
      (activeCookie) => request('/v5/login_by_token', {
        method: 'POST',
        body: buildBody(activeCookie),
        cookie: activeCookie,
        profile,
        headers: { 'x-router': 'login.user.kugou.com' },
      }),
    )

    if (Number(res?.status) !== 1 || !res?.data) {
      return {
        success: false,
        authExpired: isKugouAuthError(res),
        error: extractKugouMessage(res, '酷狗 Token 刷新失败'),
      }
    }

    let data = { ...res.data }
    if (data.secu_params) {
      const decrypted = kugouAesDecrypt(data.secu_params, encryptParams.key)
      if (decrypted && typeof decrypted === 'object') {
        data = { ...data, ...decrypted }
      } else if (typeof decrypted === 'string' && decrypted.trim()) {
        data.token = decrypted.trim()
      }
    }

    const nextToken = text(data.token)
    if (!nextToken) {
      return { success: false, error: '酷狗 Token 刷新成功但未返回新 token' }
    }

    const updates = {
      token: nextToken,
      userid: text(data.userid) || userid,
      KUGOU_API_PLATFORM: profile.name,
      KUGOU_API_GUID: finalCookie.KUGOU_API_GUID,
      KUGOU_API_MID: finalCookie.KUGOU_API_MID,
      KUGOU_API_DEV: finalCookie.KUGOU_API_DEV,
      KUGOU_API_MAC: finalCookie.KUGOU_API_MAC,
      dfid: finalCookie.dfid || '-',
    }
    if (text(data.t1)) updates.t1 = text(data.t1)
    if (data.vip_type !== undefined && data.vip_type !== '') updates.vip_type = String(data.vip_type)
    if (text(data.vip_token)) updates.vip_token = text(data.vip_token)
    // token 更新后旧的 trackercdngz auth 可能失配，清除以便按新 token 重新签发
    if (nextToken !== token && parsed.auth) updates.auth = null

    return {
      success: true,
      cookie: mergeKugouCookie(rawCookie, updates),
      kugouPlatform: profile.name,
      userId: updates.userid,
      data,
    }
  } catch (error) {
    return {
      success: false,
      authExpired: isKugouAuthError(error),
      error: isKugouAuthError(error)
        ? '酷狗登录已失效，请重新扫码登录'
        : (error?.message || '酷狗 Token 刷新异常'),
    }
  }
}

/**
 * 拉取酷狗用户基础资料（对齐 KuGouMusicApi module/user_detail.js -> /v3/get_my_info）。
 */
export const fetchKugouUserDetail = async (cookie = {}, profile = resolveKugouProfile(cookie), { request = requestKugou, now = Date.now() } = {}) => {
  const token = text(cookie.token)
  const userid = text(cookie.userid)
  if (!token || !userid) return null
  try {
    const clienttime = Math.floor((Number(now) || Date.now()) / 1000)
    const pk = kugouRsaEncrypt({ token, clienttime }, profile.name).toUpperCase()
    const numericId = Number(userid)
    const res = await request('/v3/get_my_info', {
      method: 'POST',
      params: { plat: 1 },
      body: {
        visit_time: clienttime,
        usertype: 1,
        p: pk,
        userid: Number.isSafeInteger(numericId) ? numericId : userid,
      },
      cookie,
      profile,
      timeoutMs: 8000,
      headers: { 'x-router': 'usercenter.kugou.com' },
    })
    const info = res?.data || {}
    const nickname = text(info.nickname || info.nick_name)
    const avatarUrl = text(info.pic || info.avatar || info.avatar_url || info.headimg).replace('http://', 'https://')
    if (!nickname && !avatarUrl) return null
    return { nickname, avatarUrl }
  } catch {
    return null
  }
}

/**
 * 概念版听歌上报（对齐 KuGouMusicApi module/youth_listen_song.js -> /youth/v2/report/listen_song）。
 */
export const reportKugouLiteListen = async (cookie, { mixsongid = DEFAULT_LISTEN_MIXSONGID, request = requestKugou } = {}) => {
  return request('/youth/v2/report/listen_song', {
    method: 'POST',
    params: { clientver: 10566 },
    body: { mixsongid },
    cookie,
    profile: KUGOU_PROFILES.lite,
    timeoutMs: 10_000,
    headers: {
      'User-Agent': 'Android13-1070-10566-201-0-ReportPlaySongToServerProtocol-wifi',
      'Content-Type': 'application/json; charset=utf-8',
    },
  })
}

const isAlreadyClaimedDayVip = (code, msg) => Number(code) === 131001 || /已领|已经领|重复领|领过|已签到/.test(text(msg))
const isAlreadyUpgradedVip = (code, msg) => Number(code) === 297002 || /已经领取过升级|已升级|仅限一次|重复升级/.test(text(msg))
const needsListenReport = (msg) => /听歌|播放|listen|任务未完成|未满足/.test(text(msg).toLowerCase())

/**
 * 酷狗概念版每日领取免费 VIP（对齐 KuGouMusicApi youth_day_vip + youth_day_vip_upgrade）：
 * 1. /youth/v1/recharge/receive_vip_listen_song 领取当日畅听 VIP（如提示未听歌则自动补报一次 listen_song 后重试）
 * 2. /youth/v1/listen_song/upgrade_vip_reward 每日升级概念 VIP
 */
export const claimKugouLiteVip = async (rawCookie = '', {
  receiveDay = formatKugouLocalDate(),
  upgrade = true,
  request = requestKugou,
} = {}) => {
  const parsed = parseKugouCookie(rawCookie)
  const token = text(parsed.token)
  const userid = text(parsed.userid)
  if (!token || !userid) {
    return { success: false, error: '酷狗 Cookie 缺少 token 或 userid' }
  }

  const profile = resolveKugouProfile(parsed)
  if (profile.name !== 'lite') {
    return { success: false, error: '仅酷狗概念版（lite）账号支持每日领取概念版 VIP' }
  }

  let activeCookie = ensureDeviceFields({ ...parsed, __raw: rawCookie }, KUGOU_PROFILES.lite)
  let deviceRegistered = false

  const callDayVip = async (targetCookie) => request('/youth/v1/recharge/receive_vip_listen_song', {
    method: 'POST',
    params: { source_id: 90139, receive_day: receiveDay },
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    cookie: targetCookie,
    profile: KUGOU_PROFILES.lite,
    timeoutMs: 12_000,
  })

  const dayVip = { ok: false, alreadyClaimed: false, code: 0, message: '' }
  let authExpired = false

  const attemptDayVip = async () => {
    const out = await runWithDeviceRegistration(activeCookie, KUGOU_PROFILES.lite, request, callDayVip)
    activeCookie = out.cookie
    if (out.registered) deviceRegistered = true
    return out.response
  }

  try {
    const res = await attemptDayVip()
    if (Number(res?.status) === 1) {
      dayVip.ok = true
      dayVip.message = '畅听VIP领取成功（+1天）'
    } else {
      dayVip.code = Number(res?.error_code || 0)
      dayVip.message = extractKugouMessage(res, '畅听VIP领取失败')
      if (isAlreadyClaimedDayVip(dayVip.code, dayVip.message)) {
        dayVip.ok = true
        dayVip.alreadyClaimed = true
        dayVip.message = '今日畅听VIP已领取'
      } else if (isKugouAuthError(res)) {
        authExpired = true
      }
    }
  } catch (error) {
    dayVip.code = Number(error?.code || error?.error_code || 0)
    dayVip.message = extractKugouMessage(error?.payload, error?.message || '畅听VIP领取失败')
    if (isAlreadyClaimedDayVip(dayVip.code, dayVip.message)) {
      dayVip.ok = true
      dayVip.alreadyClaimed = true
      dayVip.message = '今日畅听VIP已领取'
    } else if (isKugouAuthError(error)) {
      authExpired = true
    } else if (needsListenReport(dayVip.message)) {
      // 未满足当日听歌条件时补报一次听歌再重试领取
      try {
        await reportKugouLiteListen(activeCookie, { request })
        const retryRes = await attemptDayVip()
        if (Number(retryRes?.status) === 1) {
          dayVip.ok = true
          dayVip.code = 0
          dayVip.message = '畅听VIP领取成功（+1天）'
        } else {
          dayVip.code = Number(retryRes?.error_code || dayVip.code)
          dayVip.message = extractKugouMessage(retryRes, dayVip.message)
          if (isAlreadyClaimedDayVip(dayVip.code, dayVip.message)) {
            dayVip.ok = true
            dayVip.alreadyClaimed = true
            dayVip.message = '今日畅听VIP已领取'
          }
        }
      } catch (retryError) {
        const retryCode = Number(retryError?.code || retryError?.error_code || 0)
        const retryMsg = extractKugouMessage(retryError?.payload, retryError?.message || '')
        if (isAlreadyClaimedDayVip(retryCode, retryMsg)) {
          dayVip.ok = true
          dayVip.alreadyClaimed = true
          dayVip.message = '今日畅听VIP已领取'
        } else if (isKugouAuthError(retryError)) {
          authExpired = true
        } else if (retryMsg) {
          dayVip.code = retryCode || dayVip.code
          dayVip.message = retryMsg
        }
      }
    }
  }

  let upgradeVip = null
  if (upgrade && !authExpired) {
    upgradeVip = { ok: false, alreadyUpgraded: false, code: 0, message: '' }
    const callUpgrade = async (targetCookie) => request('/youth/v1/listen_song/upgrade_vip_reward', {
      method: 'POST',
      params: { kugouid: userid, ad_type: 1 },
      cookie: targetCookie,
      profile: KUGOU_PROFILES.lite,
      timeoutMs: 12_000,
    })
    try {
      const out = await runWithDeviceRegistration(activeCookie, KUGOU_PROFILES.lite, request, callUpgrade)
      activeCookie = out.cookie
      if (out.registered) deviceRegistered = true
      const res = out.response
      if (Number(res?.status) === 1) {
        upgradeVip.ok = true
        upgradeVip.message = '概念VIP升级成功（+1天）'
      } else {
        upgradeVip.code = Number(res?.error_code || 0)
        upgradeVip.message = extractKugouMessage(res, '概念VIP升级失败')
        if (isAlreadyUpgradedVip(upgradeVip.code, upgradeVip.message)) {
          upgradeVip.ok = true
          upgradeVip.alreadyUpgraded = true
          upgradeVip.message = '今日概念VIP已升级'
        } else if (isKugouAuthError(res)) {
          authExpired = true
        }
      }
    } catch (error) {
      upgradeVip.code = Number(error?.code || error?.error_code || 0)
      upgradeVip.message = extractKugouMessage(error?.payload, error?.message || '概念VIP升级失败')
      if (isAlreadyUpgradedVip(upgradeVip.code, upgradeVip.message)) {
        upgradeVip.ok = true
        upgradeVip.alreadyUpgraded = true
        upgradeVip.message = '今日概念VIP已升级'
      } else if (isKugouAuthError(error)) {
        authExpired = true
      }
    }
  }

  const updatedCookie = deviceRegistered
    ? mergeKugouCookie(rawCookie, {
      dfid: activeCookie.dfid,
      KUGOU_API_GUID: activeCookie.KUGOU_API_GUID,
      KUGOU_API_MID: activeCookie.KUGOU_API_MID,
      KUGOU_API_DEV: activeCookie.KUGOU_API_DEV,
      KUGOU_API_MAC: activeCookie.KUGOU_API_MAC,
      KUGOU_API_PLATFORM: 'lite',
    })
    : ''

  const success = !authExpired && (dayVip.ok || Boolean(upgradeVip?.ok))
  const alreadyClaimed = dayVip.alreadyClaimed && (!upgradeVip || upgradeVip.alreadyUpgraded)
  const parts = [dayVip.message, upgradeVip?.message].filter(Boolean)
  const message = authExpired
    ? '酷狗登录已失效，请先刷新或重新扫码登录'
    : (parts.join('；') || (success ? '概念版 VIP 领取完成' : '概念版 VIP 领取失败'))

  return {
    success,
    receiveDay,
    alreadyClaimed,
    authExpired,
    dayVip,
    upgradeVip,
    message,
    ...(updatedCookie ? { updatedCookie } : {}),
    ...(success ? {} : { error: message }),
  }
}
