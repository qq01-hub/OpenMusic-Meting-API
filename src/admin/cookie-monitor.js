import store from './store.js'
import { validateCookie } from './cookie-validator.js'
import { refreshTencentCookie, refreshTencentCookieByRefreshToken } from '../providers/tencent/refresh.js'
import { getKugouCookiePlatform } from '../providers/kugou/index.js'
import { claimKugouLiteVip, formatKugouLocalDate, refreshKugouToken } from '../providers/kugou/account.js'
import { lookup as dnsLookup } from 'node:dns/promises'
import net from 'node:net'

const isPrivateIp = (ip) => {
    const raw = String(ip || '').trim().toLowerCase().replace(/^\[|\]$/g, '')
    if (!raw) return true
    let addr = raw
    if (raw.startsWith('::ffff:')) {
        const tail = raw.slice(7)
        if (/^\d+\.\d+\.\d+\.\d+$/.test(tail)) {
            addr = tail
        } else {
            const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail)
            if (hexMatch) {
                const hi = parseInt(hexMatch[1], 16)
                const lo = parseInt(hexMatch[2], 16)
                addr = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
            }
        }
    }
    if (addr.startsWith('169.254.') || /^fe[89ab]/i.test(raw)) return true
    if (process.env.ALLOW_PRIVATE_WEBHOOK === '1') return false
    if (net.isIPv4(addr)) {
        const [a, b] = addr.split('.').map(Number)
        return a === 0 || a === 10 || a === 127
            || (a === 172 && b >= 16 && b <= 31)
            || (a === 192 && b === 168)
            || (a === 100 && b >= 64 && b <= 127)
            || a >= 224
    }
    if (net.isIPv6(addr)) {
        if (addr === '::1' || addr === '::') return true
        return /^(fc|fd|fe[89ab]|ff)/i.test(addr)
    }
    return true
}

const assertSafeWebhookUrl = async (rawUrl) => {
    if (!store.isValidWebhookUrl(rawUrl)) {
        throw new Error('Webhook 地址不受支持或指向内网/保留地址')
    }
    const parsed = new URL(rawUrl)
    const host = parsed.hostname.replace(/^\[|\]$/g, '')
    if (net.isIP(host)) {
        if (isPrivateIp(host)) throw new Error('Webhook 目标 IP 不允许访问')
        return
    }
    const records = await dnsLookup(host, { all: true })
    if (!records.length || records.some(record => isPrivateIp(record.address))) {
        throw new Error('Webhook 域名解析到受限内网或保留地址')
    }
}

const applyTemplateValues = (node, replacements) => {
    if (typeof node === 'string') {
        return node.replace(/\{\{(\w+)\}\}/g, (match, key) => (
            replacements[key] !== undefined ? String(replacements[key]) : match
        ))
    }
    if (Array.isArray(node)) {
        return node.map(item => applyTemplateValues(item, replacements))
    }
    if (node && typeof node === 'object') {
        const result = {}
        for (const [key, value] of Object.entries(node)) {
            result[key] = applyTemplateValues(value, replacements)
        }
        return result
    }
    return node
}
const getPlatformName = (platform) => ({
    netease: '网易云音乐',
    tencent: 'QQ音乐',
    qishui: '汽水音乐',
    kugou: '酷狗音乐',
}[platform] || platform || '未知平台')

// QQ musickey 严格 72 小时过期，满 48 小时提前主动续期
const TENCENT_PROACTIVE_REFRESH_AGE_MS = 48 * 60 * 60 * 1000
// 酷狗 token 满 12 小时提前主动续期（兼容正版与概念版）
const KUGOU_PROACTIVE_REFRESH_AGE_MS = 12 * 60 * 60 * 1000

export const isFmPriorityCookie = (cookie, getPriorityId = store.getFmPriorityCookieId.bind(store)) =>
    Boolean(cookie?.fmPriority || getPriorityId(cookie?.platform) === cookie?.id)

class CookieMonitor {
    constructor() {
        this.timer = null
        this.isRunning = false
        this.isChecking = false
        this.lastCheckTime = null
        this.checkCount = 0
        this.errorCount = 0
        this.refreshingCookies = new Map()
        this.claimingKugouCookies = new Map()
    }

    start() {
        if (this.isRunning) {
            console.log('[CookieMonitor] 监测服务已在运行中')
            return
        }

        const config = store.getMonitorConfig()
        if (!config.enabled) {
            console.log('[CookieMonitor] 监测服务未启用')
            return
        }

        this.isRunning = true
        this.scheduleNextCheck()
        console.log(`[CookieMonitor] 监测服务已启动，间隔: ${config.interval}分钟`)
    }

    stop() {
        if (this.timer) {
            clearTimeout(this.timer)
            this.timer = null
        }
        this.isRunning = false
        console.log('[CookieMonitor] 监测服务已停止')
    }

    restart() {
        this.stop()
        this.start()
    }

    scheduleNextCheck() {
        if (this.timer) {
            clearTimeout(this.timer)
            this.timer = null
        }
        if (!this.isRunning) return

        const config = store.getMonitorConfig()
        const intervalMs = config.interval * 60 * 1000

        this.timer = setTimeout(async () => {
            this.timer = null
            if (!this.isRunning) return
            await this.performCheck()
            this.scheduleNextCheck()
        }, intervalMs)
    }

    async performCheck({ manual = false } = {}) {
        if (!manual && !this.isRunning) return { executed: false, reason: 'stopped' }
        if (this.isChecking) return { executed: false, reason: 'in_progress' }

        this.isChecking = true
        this.lastCheckTime = Date.now()
        this.checkCount++

        console.log(`[CookieMonitor] 开始第 ${this.checkCount} 次检查...`)

        try {
            const cookies = store.getCookies()
            const activeCookies = cookies.filter(c => c.isActive)

            for (const cookie of activeCookies) {
                await this.checkCookie(cookie)
            }

            await store.addMonitorLog({
                type: 'check_complete',
                totalChecked: activeCookies.length,
                checkCount: this.checkCount
            })

            console.log(`[CookieMonitor] 检查完成，共检查 ${activeCookies.length} 个Cookie`)
            return { executed: true, totalChecked: activeCookies.length }
        } catch (error) {
            this.errorCount++
            console.error('[CookieMonitor] 检查出错:', error.message)
            
            await store.addMonitorLog({
                type: 'check_error',
                error: error.message,
                checkCount: this.checkCount
            })
            return { executed: true, error: error.message }
        } finally {
            this.isChecking = false
        }
    }

    async checkCookie(cookie) {
        try {
            let result = await validateCookie(cookie.platform, cookie.cookie)
            
            const wasValid = cookie.isValid
            let nowValid = result.valid
            const wasCanPlayVip = cookie.userInfo?.canPlayVip
            let nowCanPlayVip = result.userInfo?.canPlayVip
            const shouldProactiveRefresh = cookie.platform === 'tencent'
                && this.shouldProactivelyRefreshTencentCookie(cookie)
            const shouldProactiveRefreshKugou = cookie.platform === 'kugou'
                && this.shouldProactivelyRefreshKugouCookie(cookie)

            // QQ：失效、失去 VIP 能力或临期满 48 小时先尝试自动续期
            if (cookie.platform === 'tencent' && (!nowValid || (wasCanPlayVip === true && nowCanPlayVip === false) || shouldProactiveRefresh)) {
                const reason = !nowValid
                    ? 'Cookie 失效自动续期'
                    : (wasCanPlayVip === true && nowCanPlayVip === false)
                        ? 'VIP 能力异常自动续期'
                        : '临期主动续期'
                console.log(`[CookieMonitor] QQ Cookie 触发${reason}: ${cookie.note || cookie.id}`)
                const refreshResult = await this.refreshTencentCookie(cookie, { reason })
                if (refreshResult.success) {
                    const latest = store.getCookie(cookie.id)
                    if (!latest) return { valid: false, changed: false }
                    const checkedCookieValue = latest.cookie
                    result = await validateCookie(latest.platform, checkedCookieValue)
                    const currentAfterValidate = store.getCookie(cookie.id)
                    if (!currentAfterValidate || currentAfterValidate.cookie !== checkedCookieValue) {
                        return { valid: currentAfterValidate?.isValid ?? false, changed: false }
                    }
                    nowValid = result.valid
                    nowCanPlayVip = result.userInfo?.canPlayVip
                    const suppressNotifications = isFmPriorityCookie(currentAfterValidate)
                    if (!suppressNotifications && wasValid === true && nowValid === false) {
                        await this.handleCookieInvalid(currentAfterValidate, result.error)
                    }
                    if (!suppressNotifications && nowValid && nowCanPlayVip === false) {
                        if (wasCanPlayVip === true) await this.handleVipLost(currentAfterValidate)
                        else if (wasCanPlayVip === undefined) await this.handleVipUnavailable(currentAfterValidate)
                    }
                    await store.updateCookie(cookie.id, {
                        isValid: nowValid,
                        validatedAt: Date.now(),
                        userInfo: result.userInfo,
                        validationError: result.error
                    }, 'monitor', true, { trusted: true, expectedCookie: checkedCookieValue })
                    return { valid: nowValid, changed: wasValid !== nowValid, refreshed: true }
                }
            }

            // 酷狗：失效、失去 VIP 能力或满 12 小时尝试自动续期；概念版有效账号按日自动领取 VIP
            if (cookie.platform === 'kugou') {
                let validatedCookieValue = cookie.cookie
                let refreshedKugou = false
                if (!nowValid || (wasCanPlayVip === true && nowCanPlayVip === false) || shouldProactiveRefreshKugou) {
                    const reason = !nowValid
                        ? 'Token 失效自动续期'
                        : (wasCanPlayVip === true && nowCanPlayVip === false)
                            ? 'VIP 能力异常自动续期'
                            : '定期主动续期'
                    console.log(`[CookieMonitor] 酷狗 Cookie 触发${reason}: ${cookie.note || cookie.id}`)
                    const refreshResult = await this.refreshKugouCookie(cookie, { reason })
                    if (refreshResult.success) {
                        refreshedKugou = true
                        const latest = store.getCookie(cookie.id)
                        if (!latest || latest.cookie !== refreshResult.cookie) {
                            return { valid: latest?.isValid ?? false, changed: false }
                        }
                        validatedCookieValue = latest.cookie
                        result = await validateCookie(latest.platform, validatedCookieValue)
                        nowValid = result.valid
                        nowCanPlayVip = result.userInfo?.canPlayVip
                    }
                }

                const latestBeforeClaim = store.getCookie(cookie.id)
                if (!latestBeforeClaim || latestBeforeClaim.cookie !== validatedCookieValue) {
                    return { valid: latestBeforeClaim?.isValid ?? false, changed: false }
                }
                let claimedKugouVip = false

                if (nowValid && this.shouldAutoClaimKugouVip(latestBeforeClaim)) {
                    const claimResult = await this.claimKugouVip(latestBeforeClaim, { manual: false })
                    if (claimResult?.success && !claimResult.skipped) {
                        claimedKugouVip = true
                        if (claimResult.cookie) validatedCookieValue = claimResult.cookie
                        if (claimResult.validation) {
                            result = claimResult.validation
                            nowValid = result.valid
                            nowCanPlayVip = result.userInfo?.canPlayVip
                        }
                    }
                }

                const currentAfterKugou = store.getCookie(cookie.id)
                if (!currentAfterKugou || currentAfterKugou.cookie !== validatedCookieValue) {
                    return { valid: currentAfterKugou?.isValid ?? false, changed: false }
                }
                const suppressNotifications = isFmPriorityCookie(currentAfterKugou)
                if (!suppressNotifications && wasValid === true && nowValid === false) {
                    await this.handleCookieInvalid(currentAfterKugou, result.error)
                }
                if (!suppressNotifications && nowValid && nowCanPlayVip === false) {
                    if (wasCanPlayVip === true) await this.handleVipLost(currentAfterKugou)
                    else if (wasCanPlayVip === undefined) await this.handleVipUnavailable(currentAfterKugou)
                }
                await store.updateCookie(cookie.id, {
                    isValid: nowValid,
                    validatedAt: Date.now(),
                    userInfo: result.userInfo,
                    validationError: result.error,
                }, 'monitor', true, { trusted: true, expectedCookie: validatedCookieValue })
                return {
                    valid: nowValid,
                    changed: wasValid !== nowValid,
                    ...(refreshedKugou ? { refreshed: true } : {}),
                    ...(claimedKugouVip ? { claimedVip: true } : {}),
                }
            }

            const currentAfterValidate = store.getCookie(cookie.id)
            if (!currentAfterValidate || currentAfterValidate.cookie !== cookie.cookie) {
                return { valid: currentAfterValidate?.isValid ?? false, changed: false }
            }

            const suppressNotifications = isFmPriorityCookie(currentAfterValidate)
            if (!suppressNotifications && wasValid === true && nowValid === false) {
                await this.handleCookieInvalid(currentAfterValidate, result.error)
            }

            if (!suppressNotifications && nowValid && nowCanPlayVip === false) {
                console.log(`[CookieMonitor] 检测到无法播放VIP: ${currentAfterValidate.note || currentAfterValidate.id}, wasCanPlayVip: ${wasCanPlayVip}, nowCanPlayVip: ${nowCanPlayVip}`)
                if (wasCanPlayVip === true) {
                    await this.handleVipLost(currentAfterValidate)
                } else if (wasCanPlayVip === undefined) {
                    await this.handleVipUnavailable(currentAfterValidate)
                }
            }

            await store.updateCookie(cookie.id, {
                isValid: nowValid,
                validatedAt: Date.now(),
                userInfo: result.userInfo,
                validationError: result.error
            }, 'monitor', true, { trusted: true, expectedCookie: cookie.cookie })

            return { valid: nowValid, changed: wasValid !== nowValid }
        } catch (error) {
            console.error(`[CookieMonitor] 检查Cookie ${cookie.id} 出错:`, error.message)
            return { valid: false, error: error.message }
        }
    }

    async handleCookieInvalid(cookie, reason) {
        const platformName = getPlatformName(cookie.platform)
        
        console.log(`[CookieMonitor] Cookie失效: ${platformName} - ${cookie.note || cookie.id}`)

        await store.addMonitorLog({
            type: 'cookie_invalid',
            cookieId: cookie.id,
            platform: cookie.platform,
            platformName: platformName,
            note: cookie.note,
            reason: reason || '未知原因'
        })

        await this.sendWebhookNotification({
            event: 'cookie_invalid',
            title: `Cookie失效通知 - ${platformName}`,
            message: `平台: ${platformName}\n备注: ${cookie.note || '无'}\n失效时间: ${new Date().toLocaleString('zh-CN')}\n原因: ${reason || 'Cookie已失效'}\n\n请及时更新Cookie以确保服务正常`,
            priority: 5
        })
    }

    async handleVipLost(cookie) {
        const platformName = getPlatformName(cookie.platform)
        
        console.log(`[CookieMonitor] VIP播放能力丢失: ${platformName} - ${cookie.note || cookie.id}`)

        await store.addMonitorLog({
            type: 'vip_lost',
            cookieId: cookie.id,
            platform: cookie.platform,
            platformName: platformName,
            note: cookie.note,
            reason: 'VIP播放能力已丢失，仅能播放试听版本'
        })

        await this.sendWebhookNotification({
            event: 'vip_lost',
            title: `VIP播放能力丢失 - ${platformName}`,
            message: `平台: ${platformName}\n备注: ${cookie.note || '无'}\n发现时间: ${new Date().toLocaleString('zh-CN')}\n状态: Cookie有效但无法播放VIP音乐\n\n请检查VIP会员状态或更新Cookie`,
            priority: 4
        })
    }

    async handleVipUnavailable(cookie) {
        const platformName = getPlatformName(cookie.platform)
        
        console.log(`[CookieMonitor] Cookie无法播放VIP音乐: ${platformName} - ${cookie.note || cookie.id}`)

        await store.addMonitorLog({
            type: 'vip_unavailable',
            cookieId: cookie.id,
            platform: cookie.platform,
            platformName: platformName,
            note: cookie.note,
            reason: 'Cookie有效但无法播放VIP音乐'
        })

        await this.sendWebhookNotification({
            event: 'vip_unavailable',
            title: `无法播放VIP音乐 - ${platformName}`,
            message: `平台: ${platformName}\n备注: ${cookie.note || '无'}\n发现时间: ${new Date().toLocaleString('zh-CN')}\n状态: Cookie有效但无法播放VIP音乐\n\n请检查VIP会员状态或更新Cookie`,
            priority: 4
        })
    }

    async refreshTencentCookie(cookie, options = {}) {
        return await this.refreshTencentCookieWithOptions(cookie, options)
    }

    hasTencentRefreshCredentials(cookie) {
        if (!cookie || cookie.platform !== 'tencent') return false
        const cookieObj = this.parseCookieString(cookie.cookie)
        const uin = cookieObj.uin || cookieObj.wxuin || cookieObj.qqmusic_uin || ''
        const musickey = cookieObj.qqmusic_key || cookieObj.qm_keyst || ''
        const refreshCredential = cookieObj.refresh_key || cookieObj.psrf_qqrefresh_token || cookieObj.refresh_token || cookie.refreshToken || ''
        return Boolean(uin && musickey && refreshCredential)
    }

    shouldProactivelyRefreshTencentCookie(cookie, now = Date.now()) {
        if (!this.hasTencentRefreshCredentials(cookie)) return false
        const cookieObj = this.parseCookieString(cookie.cookie)
        const rawCreateTime = Number(cookieObj.psrf_musickey_createtime || 0)
        if (!Number.isFinite(rawCreateTime) || rawCreateTime <= 0) return false
        const createTimeMs = rawCreateTime > 100_000_000_000 ? rawCreateTime : rawCreateTime * 1000
        return (now - createTimeMs) >= TENCENT_PROACTIVE_REFRESH_AGE_MS
    }

    async refreshTencentCookieWithOptions(cookie, options = {}) {
        const cookieId = cookie?.id
        if (cookieId && this.refreshingCookies.has(cookieId)) {
            return await this.refreshingCookies.get(cookieId)
        }
        const task = this._executeRefreshTencentCookie(cookie, options)
        if (cookieId) this.refreshingCookies.set(cookieId, task)
        try {
            return await task
        } finally {
            if (cookieId && this.refreshingCookies.get(cookieId) === task) {
                this.refreshingCookies.delete(cookieId)
            }
        }
    }

    async _executeRefreshTencentCookie(cookie, { manual = false, reason = '' } = {}) {
        try {
            const current = (cookie?.id && store.getCookie(cookie.id)) || cookie
            // 优先完整 Cookie 续期（对齐 QQMusicApi refresh_credential，需 musickey + refresh_key 等）
            let refreshResult = await refreshTencentCookie(current.cookie)

            const cookieObj = this.parseCookieString(current.cookie)
            const refreshToken = cookieObj.psrf_qqrefresh_token || cookieObj.refresh_token || current.refreshToken
            const uin = cookieObj.uin || cookieObj.wxuin || cookieObj.qqmusic_uin || ''

            // 完整 Cookie 失败时，用解析出的字段再试一次（补全 refreshToken / uin 兜底）
            if (!refreshResult?.success && refreshToken && uin) {
                const fallback = await refreshTencentCookieByRefreshToken(refreshToken, uin, {
                    musickey: cookieObj.qqmusic_key || cookieObj.qm_keyst || '',
                    refresh_key: cookieObj.refresh_key || '',
                    access_token: cookieObj.psrf_qqaccess_token || '',
                    openid: cookieObj.psrf_qqopenid || '',
                    tmeLoginType: cookieObj.tmeLoginType || cookieObj.login_type || '',
                    unionid: cookieObj.unionid || '',
                    str_musicid: cookieObj.str_musicid || '',
                    psrf_access_token_expiresAt: cookieObj.psrf_access_token_expiresAt || '',
                    psrf_qqdevice: cookieObj.psrf_qqdevice || '',
                })
                if (fallback?.success) refreshResult = fallback
            }

            if (refreshResult.success) {
                const mergedCookie = this.mergeCookieString(current.cookie, refreshResult.cookie)

                const updateData = {
                    cookie: mergedCookie,
                    isValid: true,
                    validationError: null,
                    validatedAt: Date.now()
                }

                if (refreshResult.refreshToken) {
                    updateData.refreshToken = refreshResult.refreshToken
                } else if (refreshToken) {
                    updateData.refreshToken = refreshToken
                }

                await store.updateCookie(current.id, updateData, manual ? 'admin' : 'monitor', true, { trusted: true })

                const resultText = manual
                    ? 'Cookie手动刷新成功'
                    : reason
                        ? `${reason}成功`
                        : 'Cookie自动刷新成功'

                await store.addMonitorLog({
                    type: 'cookie_refreshed',
                    cookieId: current.id,
                    platform: 'tencent',
                    platformName: 'QQ音乐',
                    note: current.note,
                    result: resultText
                })

                if (!manual) {
                    await this.sendWebhookNotification({
                        event: 'cookie_refreshed',
                        title: 'Cookie自动刷新成功 - QQ音乐',
                        message: `平台: QQ音乐\n备注: ${current.note || '无'}\n刷新时间: ${new Date().toLocaleString('zh-CN')}\n状态: ${resultText}\n\n无需手动操作`,
                        priority: 3
                    })
                }

                return { success: true, cookie: mergedCookie }
            }

            console.error(`[CookieMonitor] QQ Cookie续期失败: ${refreshResult.error}`)
            return { success: false, error: refreshResult.error }
        } catch (e) {
            console.error(`[CookieMonitor] 刷新QQ音乐Cookie出错:`, e.message)
            return { success: false, error: e.message }
        }
    }

    hasKugouRefreshCredentials(cookie) {
        if (!cookie || cookie.platform !== 'kugou') return false
        const cookieObj = this.parseCookieString(cookie.cookie)
        return Boolean(cookieObj.token && cookieObj.userid)
    }

    shouldProactivelyRefreshKugouCookie(cookie, now = Date.now()) {
        if (!this.hasKugouRefreshCredentials(cookie)) return false
        const lastRefreshed = Number(cookie.kugouLastRefreshAt || cookie.updatedAt || cookie.createdAt || 0)
        if (!Number.isFinite(lastRefreshed) || lastRefreshed <= 0) return false
        return (now - lastRefreshed) >= KUGOU_PROACTIVE_REFRESH_AGE_MS
    }

    shouldAutoClaimKugouVip(cookie, now = Date.now()) {
        if (!cookie || cookie.platform !== 'kugou') return false
        if (store.getMonitorConfig().kugouAutoClaimEnabled === false) return false
        if (getKugouCookiePlatform(cookie.cookie) !== 'lite') return false
        return cookie.kugouLastClaimDate !== formatKugouLocalDate(now)
    }

    async refreshKugouCookie(cookie, options = {}) {
        const cookieId = cookie?.id
        if (cookieId && this.refreshingCookies.has(cookieId)) {
            return await this.refreshingCookies.get(cookieId)
        }
        const task = this._executeRefreshKugouCookie(cookie, options)
        if (cookieId) this.refreshingCookies.set(cookieId, task)
        try {
            return await task
        } finally {
            if (cookieId && this.refreshingCookies.get(cookieId) === task) {
                this.refreshingCookies.delete(cookieId)
            }
        }
    }

    async _executeRefreshKugouCookie(cookie, { manual = false, reason = '' } = {}) {
        try {
            const current = (cookie?.id && store.getCookie(cookie.id)) || cookie
            if (!current || current.platform !== 'kugou') {
                return { success: false, error: '酷狗 Cookie 不存在' }
            }
            const refreshResult = await refreshKugouToken(current.cookie)
            if (!refreshResult.success) {
                console.error(`[CookieMonitor] 酷狗 Cookie 续期失败: ${refreshResult.error}`)
                return { success: false, error: refreshResult.error }
            }

            const now = Date.now()
            const updateData = {
                cookie: refreshResult.cookie,
                isValid: true,
                validationError: null,
                validatedAt: now,
                kugouLastRefreshAt: now,
            }
            let validation = null
            if (manual) {
                validation = await validateCookie('kugou', refreshResult.cookie)
                updateData.isValid = validation.valid
                updateData.userInfo = validation.userInfo
                updateData.validationError = validation.error
            }

            await store.updateCookie(current.id, updateData, manual ? 'admin' : 'monitor', true, {
                trusted: true,
                expectedCookie: current.cookie,
            })

            const editionName = refreshResult.kugouPlatform === 'standard' ? '酷狗正版' : '酷狗概念版'
            const resultText = manual
                ? `${editionName} Token 手动刷新成功`
                : reason
                    ? `${editionName} ${reason}成功`
                    : `${editionName} Token 自动刷新成功`

            await store.addMonitorLog({
                type: 'cookie_refreshed',
                cookieId: current.id,
                platform: 'kugou',
                platformName: editionName,
                note: current.note,
                result: resultText,
            })

            if (!manual) {
                await this.sendWebhookNotification({
                    event: 'cookie_refreshed',
                    title: `Cookie自动刷新成功 - ${editionName}`,
                    message: `平台: ${editionName}\n备注: ${current.note || '无'}\n刷新时间: ${new Date().toLocaleString('zh-CN')}\n状态: ${resultText}\n\n无需手动操作`,
                    priority: 3,
                })
            }

            return {
                success: true,
                cookie: refreshResult.cookie,
                kugouPlatform: refreshResult.kugouPlatform,
                ...(validation ? { validation } : {}),
            }
        } catch (error) {
            console.error('[CookieMonitor] 刷新酷狗 Cookie 出错:', error.message)
            return { success: false, error: error.message }
        }
    }

    async claimKugouVip(cookie, options = {}) {
        const cookieId = cookie?.id
        if (cookieId && this.claimingKugouCookies.has(cookieId)) {
            return await this.claimingKugouCookies.get(cookieId)
        }
        const task = this._executeClaimKugouVip(cookie, options)
        if (cookieId) this.claimingKugouCookies.set(cookieId, task)
        try {
            return await task
        } finally {
            if (cookieId && this.claimingKugouCookies.get(cookieId) === task) {
                this.claimingKugouCookies.delete(cookieId)
            }
        }
    }

    async _executeClaimKugouVip(cookie, { manual = false, force = false } = {}) {
        try {
            let current = (cookie?.id && store.getCookie(cookie.id)) || cookie
            if (!current || current.platform !== 'kugou') {
                return { success: false, error: '酷狗 Cookie 不存在' }
            }
            if (getKugouCookiePlatform(current.cookie) !== 'lite') {
                return { success: false, error: '仅酷狗概念版（lite）账号支持每日领取概念版 VIP' }
            }

            const today = formatKugouLocalDate()
            if (!manual && !force && current.kugouLastClaimDate === today) {
                return { success: true, skipped: true, message: '今日已领取过概念版 VIP' }
            }

            let claimResult = await claimKugouLiteVip(current.cookie, { receiveDay: today, upgrade: true })
            if (claimResult.authExpired) {
                const refreshed = await this.refreshKugouCookie(current, { reason: '领 VIP 自动续期' })
                if (refreshed.success) {
                    current = (cookie?.id && store.getCookie(cookie.id)) || { ...current, cookie: refreshed.cookie }
                    claimResult = await claimKugouLiteVip(current.cookie, { receiveDay: today, upgrade: true })
                }
            }

            const now = Date.now()
            const nextCookieValue = claimResult.updatedCookie || current.cookie
            const updateData = {
                kugouLastClaimAt: now,
                kugouLastClaimResult: claimResult.message || claimResult.error || '',
            }
            if (claimResult.updatedCookie) updateData.cookie = claimResult.updatedCookie
            if (claimResult.success || claimResult.alreadyClaimed) {
                updateData.kugouLastClaimDate = today
            }

            let validation = null
            if (claimResult.success) {
                validation = await validateCookie('kugou', nextCookieValue)
                updateData.isValid = validation.valid
                updateData.validatedAt = Date.now()
                updateData.userInfo = validation.userInfo
                updateData.validationError = validation.error
            }

            await store.updateCookie(current.id, updateData, manual ? 'admin' : 'monitor', true, {
                trusted: true,
                expectedCookie: current.cookie,
            })

            await store.addMonitorLog({
                type: 'kugou_vip_claimed',
                cookieId: current.id,
                platform: 'kugou',
                platformName: '酷狗概念版',
                note: current.note,
                success: claimResult.success,
                result: claimResult.message || claimResult.error || '',
            })

            return {
                success: claimResult.success,
                alreadyClaimed: claimResult.alreadyClaimed,
                cookie: nextCookieValue,
                message: claimResult.message,
                error: claimResult.error,
                kugouLastClaimDate: updateData.kugouLastClaimDate || current.kugouLastClaimDate || '',
                kugouLastClaimAt: now,
                kugouLastClaimResult: updateData.kugouLastClaimResult,
                ...(validation ? { validation } : {}),
            }
        } catch (error) {
            console.error('[CookieMonitor] 酷狗概念版领取 VIP 出错:', error.message)
            return { success: false, error: error.message }
        }
    }

    mergeCookieString(originalCookie, newCookie) {
        const original = this.parseCookieString(originalCookie)
        const updated = this.parseCookieString(newCookie)
        const merged = { ...original, ...updated }
        return Object.entries(merged)
            .filter(([, value]) => value)
            .map(([key, value]) => `${key}=${value}`)
            .join('; ')
    }

    parseCookieString(cookieString) {
        if (!cookieString) return {}
        const cookies = {}
        cookieString.split(';').forEach((item) => {
            const idx = item.indexOf('=')
            if (idx === -1) return
            const key = item.slice(0, idx).trim()
            const value = item.slice(idx + 1).trim()
            if (key && value) cookies[key] = value
        })
        return cookies
    }

    async sendWebhookNotification(data, { allowDisabled = false } = {}) {
        const webhookConfig = store.getWebhookConfig()
        
        if ((!allowDisabled && !webhookConfig.enabled) || !webhookConfig.url) {
            console.log('[CookieMonitor] Webhook未配置或未启用，跳过通知')
            return { sent: false, reason: 'webhook_not_configured', error: 'Webhook未配置或未启用' }
        }

        const defaultBody = {
            message: data.message || '',
            title: data.title || 'Cookie监测通知',
            priority: data.priority || 5
        }

        let body
        if (webhookConfig.bodyTemplate) {
            try {
                const template = JSON.parse(webhookConfig.bodyTemplate)
                const replacements = {
                    title: data.title || '',
                    message: data.message || '',
                    priority: String(data.priority || 5),
                    event: data.event || '',
                    time: new Date().toLocaleString('zh-CN')
                }
                body = applyTemplateValues(template, replacements)
            } catch {
                body = defaultBody
            }
        } else {
            body = defaultBody
        }

        const headers = {
            'Content-Type': webhookConfig.contentType || 'application/json',
            ...webhookConfig.headers
        }

        let bodyStr
        if (headers['Content-Type'] === 'application/x-www-form-urlencoded') {
            const params = new URLSearchParams()
            for (const [key, value] of Object.entries(body)) {
                params.append(key, typeof value === 'object' ? JSON.stringify(value) : String(value))
            }
            bodyStr = params.toString()
        } else {
            bodyStr = JSON.stringify(body)
        }

        try {
            await assertSafeWebhookUrl(webhookConfig.url)
            const response = await fetch(webhookConfig.url, {
                method: 'POST',
                headers: headers,
                body: bodyStr,
                redirect: 'manual',
                signal: AbortSignal.timeout(10_000),
            })

            const success = response.ok
            await response.body?.cancel?.().catch(() => {})

            await store.addMonitorLog({
                type: 'webhook_sent',
                success: success,
                url: webhookConfig.url,
                statusCode: response.status,
                eventData: body
            })

            if (success) {
                console.log('[CookieMonitor] Webhook通知发送成功')
            } else {
                console.error(`[CookieMonitor] Webhook通知发送失败: ${response.status}`)
            }

            return { sent: success, statusCode: response.status }
        } catch (error) {
            console.error('[CookieMonitor] Webhook发送错误:', error.message)
            
            await store.addMonitorLog({
                type: 'webhook_error',
                error: error.message,
                url: webhookConfig.url
            })

            return { sent: false, error: error.message }
        }
    }

    async testWebhook() {
        const webhookConfig = store.getWebhookConfig()
        
        if (!webhookConfig.url) {
            return { sent: false, success: false, error: 'Webhook URL未配置' }
        }

        const testData = {
            title: 'Webhook测试通知',
            message: `这是一条测试消息\n发送时间: ${new Date().toLocaleString('zh-CN')}\n\n如果您收到此消息，说明Webhook配置正确`,
            priority: 5
        }

        return await this.sendWebhookNotification(testData, { allowDisabled: true })
    }

    getStatus() {
        const config = store.getMonitorConfig()
        const webhookConfig = store.getWebhookConfig()
        
        return {
            isRunning: this.isRunning,
            enabled: config.enabled,
            interval: config.interval,
            kugouAutoClaimEnabled: config.kugouAutoClaimEnabled !== false,
            lastCheckTime: this.lastCheckTime,
            checkCount: this.checkCount,
            errorCount: this.errorCount,
            webhookEnabled: webhookConfig.enabled,
            webhookConfigured: !!webhookConfig.url
        }
    }

    async checkNow() {
        if (this.isChecking) {
            return { success: false, error: '正在执行检查，请稍后再试' }
        }

        const result = await this.performCheck({ manual: true })
        if (result?.error) {
            return { success: false, error: result.error }
        }
        return { success: true }
    }
}

const cookieMonitor = new CookieMonitor()

export default cookieMonitor
