import { request } from "./util.js"
import { map_song_list } from "./util.js"
import { buildUrlPayload } from "../../quality.js"

const QUALITY_MAP = {
    '128': { level: 'standard', encodeType: 'mp3' },
    'standard': { level: 'standard', encodeType: 'mp3' },
    'higher': { level: 'higher', encodeType: 'mp3' },
    '320': { level: 'exhigh', encodeType: 'mp3' },
    'exhigh': { level: 'exhigh', encodeType: 'mp3' },
    'flac': { level: 'lossless', encodeType: 'flac' },
    'lossless': { level: 'lossless', encodeType: 'flac' },
    'hires': { level: 'hires', encodeType: 'flac' },
    'jyeffect': { level: 'jyeffect', encodeType: 'flac' },
    'sky': { level: 'sky', encodeType: 'flac' },
    'jymaster': { level: 'jymaster', encodeType: 'flac' },
    'dolby': { level: 'dolby', encodeType: 'flac' },
}

/** 接口返回的 level → 对外 quality 键（档位对齐网易官方） */
const LEVEL_TO_KEY = {
    standard: 'standard',
    higher: 'higher',
    exhigh: 'exhigh',
    lossless: 'lossless',
    hires: 'hires',
    jyeffect: 'jyeffect',
    sky: 'sky',
    jymaster: 'jymaster',
    dolby: 'dolby',
}

/** 由高到低：杜比 → 母带 → 沉浸 → 臻音 → Hi-Res → 无损 → … */
const FALLBACK_CHAIN = [
    'dolby',
    'jymaster',
    'sky',
    'jyeffect',
    'hires',
    'lossless',
    'exhigh',
    'higher',
    'standard',
]

const resolveQuality = (quality) => {
    if (!quality) return { level: 'standard', encodeType: 'flac', key: 'standard' }
    const key = quality.toLowerCase()
    const mapped = QUALITY_MAP[key]
    if (!mapped) return { level: 'standard', encodeType: 'flac', key: 'standard' }
    return { ...mapped, key }
}

const buildFallbackLevels = (requestedLevel) => {
    const idx = FALLBACK_CHAIN.indexOf(requestedLevel)
    if (idx === -1) return [requestedLevel, 'standard']
    return FALLBACK_CHAIN.slice(idx)
}

const levelRank = (level) => {
    const idx = FALLBACK_CHAIN.indexOf(level)
    return idx === -1 ? FALLBACK_CHAIN.length : idx
}

/** 高清臻音等档：eapi 默认 os=android 会被静默降到无损，需伪装 pc/iphone */
/** 高清臻音等档：eapi 默认 os=android 会被静默降到无损，需伪装 pc/iphone */
const PREMIUM_LEVELS = new Set(['hires', 'jyeffect', 'sky', 'jymaster', 'dolby'])

const withClientOs = (cookie, level) => {
    if (!PREMIUM_LEVELS.has(level)) return cookie || {}
    if (typeof cookie === 'string') {
        const parts = cookie
            .split(';')
            .map((s) => s.trim())
            .filter(Boolean)
            .filter((p) => !/^os=/i.test(p))
        parts.push('os=pc')
        if (!parts.some((p) => /^appver=/i.test(p))) {
            parts.push('appver=3.0.18.203152')
        }
        return parts.join('; ')
    }
    return {
        ...(cookie || {}),
        os: 'pc',
        appver: cookie?.appver || '3.0.18.203152',
    }
}

const fetchUrlByLevel = async (id, cookie, level, encodeType) => {
    const data = {
        ids: '[' + id + ']',
        level,
        encodeType,
    }

    if (level === 'sky') {
        data.immerseType = 'c51'
    }

    const res = await request(
        'POST',
        `https://interface.music.163.com/eapi/song/enhance/player/url/v1`,
        data,
        {
            crypto: 'eapi',
            url: '/api/song/enhance/player/url/v1',
            cookie: withClientOs(cookie, level),
        },
    )

    if (Number(res?.code) === -460) {
        throw Object.assign(new Error('网易云接口触发临时风控 (-460)'), {
            code: 'NETEASE_RISK_CONTROL',
            neteaseCode: -460,
        })
    }

    const item = res.data?.[0]
    // 试听也有合法 URL，按平台标记识别，保留真正的短曲
    if (item?.freeTrialInfo) return { trialOnly: true }
    const url = item?.url?.replace('http://', 'https://') || ''
    if (!url) return null

    // 网易云常对高音质「静默降级」：仍返回 url，但 level 写真实档位
    const actualLevel = item.level || level
    return {
        url,
        level: actualLevel,
        br: item.br,
        size: item.size,
        type: item.type,
        duration: item.time,
        loudness: {
            gain: item.gain,
            peak: item.peak,
            closedGain: item.closedGain,
            closedPeak: item.closedPeak,
        },
    }
}

const isNeteaseNetworkOrTimeoutError = (err) => {
    if (!err) return false
    const name = String(err.name || '')
    const code = String(err.code || err.cause?.code || '')
    const msg = String(err.message || '')
    if (name === 'AbortError' || name === 'TimeoutError') return true
    if (['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'ENETUNREACH', 'EHOSTUNREACH', 'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN'].includes(code)) {
        return true
    }
    return /fetch failed|timed?\s*out|network/i.test(msg)
}

export const get_song_url = async (id, cookie = '', options = {}) => {
    const requested = resolveQuality(options.quality)
    const levels = buildFallbackLevels(requested.level)
    // 已试过的真实档位，避免 jymaster→返回 lossless 后再重复请求 lossless
    const seenActual = new Set()
    let sawNormalResponse = false
    let riskControlError = null
    let jumpToStandardOnly = false

    for (const tryLevel of levels) {
        if (seenActual.has(tryLevel)) continue
        if (jumpToStandardOnly && tryLevel !== 'standard') continue
        try {
            const encode = QUALITY_MAP[tryLevel]?.encodeType
                || (tryLevel === 'standard' || tryLevel === 'higher' || tryLevel === 'exhigh' ? 'mp3' : 'flac')
            const result = await fetchUrlByLevel(id, cookie, tryLevel, encode)
            sawNormalResponse = true
            if (result?.trialOnly) return result
            if (!result?.url) continue

            const actualLevel = result.level
            seenActual.add(actualLevel)

            // 若返回档位比请求档位更低，视为平台静默降级，以真实 level 标注
            if (actualLevel !== tryLevel) {
                console.log(`[netease] requested ${tryLevel} but API returned ${actualLevel} for ${id}`)
            }

            // 只接受「不高于请求档」的结果（防止异常抬高）；rank 越小越高
            if (levelRank(actualLevel) < levelRank(requested.level)) {
                // 实际比请求还高（少见），仍按实际返回
            }

            const qualityKey = LEVEL_TO_KEY[actualLevel] || actualLevel
            if (qualityKey !== requested.key) {
                console.log(`[netease] quality ${requested.key} unavailable for ${id}, got ${qualityKey}`)
            }
            return buildUrlPayload(
                result.url,
                qualityKey,
                requested.key,
                'netease',
                result.loudness,
                result.duration,
            )
        } catch (e) {
            if (e?.code === 'NETEASE_RISK_CONTROL') {
                riskControlError = e
            } else if (isNeteaseNetworkOrTimeoutError(e)) {
                if (tryLevel === 'standard' || jumpToStandardOnly) {
                    console.error(`[netease] fetch url level=${tryLevel} network timeout, abort chain:`, e?.message || e)
                    break
                }
                jumpToStandardOnly = true
            }
            console.error(`[netease] fetch url level=${tryLevel} failed:`, e?.message || e)
        }
    }

    if (!sawNormalResponse && riskControlError) {
        throw riskControlError
    }

    return null
}

export const get_song_info = async (id, cookie = '') => {
    const ids = [id]
    const data = {
        c: '[' + ids.map((id) => '{"id":' + id + '}').join(',') + ']',
    }
    let res = await request('POST', `https://music.163.com/api/v3/song/detail`, data, {
        crypto: 'weapi',
        cookie: cookie || {}
    })

    if (!Array.isArray(res?.songs)) {
        throw new Error(res?.message || res?.msg || '网易云歌曲详情获取失败')
    }

    res = map_song_list(res)
    return res
}
