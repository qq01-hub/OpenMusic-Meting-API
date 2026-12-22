import { afterEach, describe, expect, it, vi } from 'vitest'
import api from './api.js'
import store from '../admin/store.js'
import Providers from '../providers/index.js'

describe('Netease trial fallback', () => {
    afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

    it('switches to another shared VIP account when first account returns trialOnly without penalizing account health', async () => {
        const expired = { id: 'expired', platform: 'netease', cookie: 'EXPIRED', isActive: true, isValid: true, userInfo: { canPlayVip: true } }
        const healthy = { id: 'healthy', platform: 'netease', cookie: 'HEALTHY', isActive: true, isValid: true, userInfo: { canPlayVip: true } }
        vi.spyOn(store, 'getActiveCookieForQuality').mockReturnValue(expired)
        vi.spyOn(store, 'getFallbackCookieForQuality').mockReturnValue(healthy)
        vi.spyOn(store, 'getLoudnessServiceUrl').mockReturnValue('')
        const failSpy = vi.spyOn(store, 'recordCookieUrlFailure').mockResolvedValue()
        const okSpy = vi.spyOn(store, 'recordCookieRequestSuccess').mockResolvedValue()
        const handle = vi.fn(async (_type, _id, cookie) => (
            cookie === 'EXPIRED'
                ? { trialOnly: true }
                : { url: 'https://example.com/full.mp3', level: 'exhigh' }
        ))
        vi.spyOn(Providers.prototype, 'get').mockReturnValue({ support_type: ['url'], handle })

        const ctx = {
            req: { query: () => ({ server: 'netease', type: 'url', id: 'song-1', quality: 'exhigh' }), header: () => '' },
            status: vi.fn(),
            json: vi.fn(v => v),
        }

        const result = await api(ctx)
        expect(result).toMatchObject({ url: 'https://example.com/full.mp3' })
        expect(handle.mock.calls.map(call => call[2])).toEqual(['EXPIRED', 'HEALTHY'])
        expect(failSpy).not.toHaveBeenCalled()
        expect(okSpy).toHaveBeenCalledWith('healthy')
    })

    it('returns 403 with trialOnly=true when all eligible accounts only get trial fragments', async () => {
        const only = { id: 'only', platform: 'netease', cookie: 'ONLY', isActive: true, isValid: true, userInfo: { canPlayVip: true } }
        vi.spyOn(store, 'getActiveCookieForQuality').mockReturnValue(only)
        vi.spyOn(store, 'getFallbackCookieForQuality').mockReturnValue(null)
        vi.spyOn(store, 'addApiLog').mockResolvedValue()
        vi.spyOn(Providers.prototype, 'get').mockReturnValue({
            support_type: ['url'],
            handle: vi.fn().mockResolvedValue({ trialOnly: true }),
        })

        const ctx = {
            req: { query: () => ({ server: 'netease', type: 'url', id: 'song-2', quality: 'standard' }), header: () => '' },
            status: vi.fn(),
            json: vi.fn(v => v),
        }

        const result = await api(ctx)
        expect(ctx.status).toHaveBeenCalledWith(403)
        expect(result).toMatchObject({
            success: false,
            code: 'MUSIC_URL_UNAVAILABLE',
            trialOnly: true,
        })
    })
})
