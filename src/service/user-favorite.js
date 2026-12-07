import Providers from '../providers/index.js'
import store from '../admin/store.js'
import { resolveQishuiSignerUrl } from './qishui-signer-config.js'
import { musicFailure } from './music-errors.js'

const SUPPORTED_PLATFORMS = new Set(['netease', 'tencent', 'kugou', 'qishui'])
const VALID_SONG_ID = /^[A-Za-z0-9_,-]{1,128}$/

const cleanText = (value, maxLen = 120) => String(value ?? '').trim().slice(0, maxLen)

/**
 * 个人账号喜欢同步写接口（仅支持 POST + 显式 X-OpenMusic-Cookie，绝不回退全站共享池）。
 */
export const handleUserFavorite = async (c) => {
    const cookie = String(c.req.header('X-OpenMusic-Cookie') || '').trim()
    if (!cookie) {
        return c.json({
            success: false,
            error: '收藏同步接口必须提供 X-OpenMusic-Cookie',
            code: 'MUSIC_COOKIE_REQUIRED',
        }, 400)
    }

    let body
    try {
        body = await c.req.json()
    } catch {
        return c.json({
            success: false,
            error: '请求体 JSON 格式无效',
            code: 'INVALID_REQUEST',
        }, 400)
    }

    const server = String(body?.server || body?.platform || '').trim().toLowerCase()
    const id = String(body?.id || '').trim()
    const like = body?.like

    if (!SUPPORTED_PLATFORMS.has(server)) {
        return c.json({
            success: false,
            error: '不支持的音乐平台',
            code: 'INVALID_MUSIC_REQUEST',
        }, 400)
    }
    if (!VALID_SONG_ID.test(id)) {
        return c.json({
            success: false,
            error: '歌曲 ID 无效',
            code: 'INVALID_SONG_ID',
        }, 400)
    }
    if (typeof like !== 'boolean') {
        return c.json({
            success: false,
            error: 'like 参数必须为布尔值',
            code: 'INVALID_LIKE_FLAG',
        }, 400)
    }

    const provider = new Providers().get(server)
    if (typeof provider?.setFavorite !== 'function') {
        return c.json({
            success: false,
            error: '该平台暂不支持收藏同步',
            code: 'FAVORITE_SYNC_UNSUPPORTED',
        }, 400)
    }

    c.set?.('apiLogContext', {
        platform: server,
        requestType: like ? 'user_favorite_add' : 'user_favorite_del',
        songId: id,
    })

    const signerUrl = server === 'qishui' ? resolveQishuiSignerUrl(store.getQishuiSignerUrl()) : ''
    const options = {
        name: cleanText(body?.name, 120),
        artist: cleanText(body?.artist, 120),
        albumId: cleanText(body?.albumId, 64),
        mixsongId: cleanText(body?.mixsongId, 64),
        ...(signerUrl ? { signerUrl } : {}),
    }

    try {
        const result = await provider.setFavorite(id, like, cookie, options)
        return c.json({
            success: true,
            ...result,
        })
    } catch (error) {
        if (error?.code === 'INVALID_SONG_ID') {
            return c.json({ success: false, error: error.message || '歌曲 ID 无效', code: 'INVALID_SONG_ID' }, 400)
        }
        if (error?.code === 'SONG_NOT_FOUND') {
            return c.json({ success: false, error: error.message || '未找到对应歌曲', code: 'SONG_NOT_FOUND' }, 404)
        }
        if (error?.code === 'FAVORITE_SYNC_REJECTED') {
            return c.json({ success: false, error: error.message || '平台拒绝了本次收藏操作', code: 'FAVORITE_SYNC_REJECTED' }, 422)
        }
        const { status, ...failure } = musicFailure(error, server)
        return c.json(failure, status)
    }
}

export default handleUserFavorite
