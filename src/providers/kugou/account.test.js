import { describe, expect, it, vi } from 'vitest'
import { kugouAesDecrypt, kugouAesEncrypt } from './crypto.js'
import { claimKugouLiteVip, refreshKugouToken } from './account.js'

describe('kugou account lifecycle (token refresh & lite daily VIP claim)', () => {
  it('refreshes a lite token using lite encryption keys, t1/t2/dev, and decrypts secu_params', async () => {
    const request = vi.fn(async (path, options) => {
      expect(path).toBe('/v5/login_by_token')
      expect(options.profile.name).toBe('lite')
      expect(options.profile.appid).toBe(3116)
      expect(options.headers['x-router']).toBe('login.user.kugou.com')
      expect(options.body.dev).toBe('DEV1234567')
      expect(typeof options.body.t1).toBe('string')
      expect(typeof options.body.t2).toBe('string')
      expect(kugouAesDecrypt(options.body.p3, 'c24f74ca2820225badc01946dba4fdf7', 'adc01946dba4fdf7')).toEqual({
        clienttime: 1700000000,
        token: 'old-lite-token',
      })
      return {
        status: 1,
        data: {
          userid: 10001,
          token: 'refreshed-lite-token',
          t1: 'new-t1',
          vip_type: 6,
          vip_token: 'new-vip-token',
        },
      }
    })

    const result = await refreshKugouToken(
      'KUGOU_API_PLATFORM=lite; token=old-lite-token; userid=10001; t1=old-t1; auth=stale-auth; dfid=dfid-1; KUGOU_API_DEV=DEV1234567; KUGOU_API_GUID=guid-1; KUGOU_API_MID=mid-1',
      { request, now: 1700000000000 },
    )

    expect(result.success).toBe(true)
    expect(result.kugouPlatform).toBe('lite')
    expect(result.cookie).toContain('token=refreshed-lite-token')
    expect(result.cookie).toContain('t1=new-t1')
    expect(result.cookie).toContain('vip_token=new-vip-token')
    expect(result.cookie).toContain('KUGOU_API_PLATFORM=lite')
    expect(result.cookie).not.toContain('auth=stale-auth')
  })

  it('refreshes a standard token using standard keys and zeroed t1/t2', async () => {
    const request = vi.fn(async (path, options) => {
      expect(path).toBe('/v5/login_by_token')
      expect(options.profile.name).toBe('standard')
      expect(options.profile.appid).toBe(1005)
      expect(options.body.t1).toBe(0)
      expect(options.body.t2).toBe(0)
      expect(options.body.dev).toBeUndefined()
      expect(kugouAesDecrypt(options.body.p3, '90b8382a1bb4ccdcf063102053fd75b8', 'f063102053fd75b8')).toEqual({
        clienttime: 1700000000,
        token: 'old-std-token',
      })
      return {
        status: 1,
        data: {
          userid: 20002,
          token: 'refreshed-std-token',
          vip_type: 1,
        },
      }
    })

    const result = await refreshKugouToken(
      'KUGOU_API_PLATFORM=standard; token=old-std-token; userid=20002; dfid=dfid-2',
      { request, now: 1700000000000 },
    )

    expect(result.success).toBe(true)
    expect(result.kugouPlatform).toBe('standard')
    expect(result.cookie).toContain('token=refreshed-std-token')
    expect(result.cookie).toContain('KUGOU_API_PLATFORM=standard')
  })

  it('marks authExpired on 20018/35005 token errors', async () => {
    const request = vi.fn(async () => {
      const error = new Error('token expired')
      error.code = 20018
      throw error
    })
    const result = await refreshKugouToken('token=expired; userid=10001; dfid=dfid-1', { request })
    expect(result).toMatchObject({ success: false, authExpired: true })
  })

  it('rejects daily VIP claim for standard edition accounts', async () => {
    const request = vi.fn()
    const result = await claimKugouLiteVip('KUGOU_API_PLATFORM=standard; token=std-token; userid=10001', { request })
    expect(result.success).toBe(false)
    expect(result.error).toContain('概念版')
    expect(request).not.toHaveBeenCalled()
  })

  it('claims daily listening VIP and upgrades concept VIP for lite accounts', async () => {
    const request = vi.fn(async (path, options) => {
      expect(options.profile.appid).toBe(3116)
      if (path === '/youth/v1/recharge/receive_vip_listen_song') {
        expect(options.params).toEqual({ source_id: 90139, receive_day: '2026-12-07' })
        return { status: 1, error_code: 0, data: {} }
      }
      if (path === '/youth/v1/listen_song/upgrade_vip_reward') {
        expect(options.params).toEqual({ kugouid: '10001', ad_type: 1 })
        return { status: 1, error_code: 0, data: {} }
      }
      throw new Error(`Unexpected path ${path}`)
    })

    const result = await claimKugouLiteVip('KUGOU_API_PLATFORM=lite; token=lite-token; userid=10001; dfid=dfid-1', {
      receiveDay: '2026-12-07',
      request,
    })

    expect(result).toMatchObject({
      success: true,
      alreadyClaimed: false,
      dayVip: { ok: true },
      upgradeVip: { ok: true },
    })
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('treats 131001 and 297002 as already claimed today', async () => {
    const request = vi.fn(async (path) => {
      const error = new Error(path.includes('upgrade') ? '今天已经领取过升级' : '今天已经领过')
      error.code = path.includes('upgrade') ? 297002 : 131001
      throw error
    })

    const result = await claimKugouLiteVip('KUGOU_API_PLATFORM=lite; token=lite-token; userid=10001; dfid=dfid-1', {
      receiveDay: '2026-12-07',
      request,
    })

    expect(result).toMatchObject({
      success: true,
      alreadyClaimed: true,
      dayVip: { ok: true, alreadyClaimed: true },
      upgradeVip: { ok: true, alreadyUpgraded: true },
    })
  })

  it('reports listen_song and retries day VIP claim when upstream requires listening first', async () => {
    let dayCalls = 0
    const request = vi.fn(async (path) => {
      if (path === '/youth/v1/recharge/receive_vip_listen_song') {
        dayCalls += 1
        if (dayCalls === 1) {
          const error = new Error('今日尚未满足听歌条件')
          error.code = 131002
          throw error
        }
        return { status: 1, error_code: 0, data: {} }
      }
      if (path === '/youth/v2/report/listen_song') {
        return { status: 1, error_code: 0, data: {} }
      }
      if (path === '/youth/v1/listen_song/upgrade_vip_reward') {
        return { status: 1, error_code: 0, data: {} }
      }
      throw new Error(`Unexpected path ${path}`)
    })

    const result = await claimKugouLiteVip('KUGOU_API_PLATFORM=lite; token=lite-token; userid=10001; dfid=dfid-1', {
      receiveDay: '2026-12-07',
      request,
    })

    expect(result.success).toBe(true)
    expect(request.mock.calls.map(([p]) => p)).toEqual([
      '/youth/v1/recharge/receive_vip_listen_song',
      '/youth/v2/report/listen_song',
      '/youth/v1/recharge/receive_vip_listen_song',
      '/youth/v1/listen_song/upgrade_vip_reward',
    ])
  })
})
