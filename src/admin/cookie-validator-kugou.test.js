import { afterEach, describe, expect, it, vi } from 'vitest'
import { isKugouMembershipRequestParamError, mapKugouMembership, parseKugouCookie } from '../providers/kugou/index.js'
import { validateKugouCookie } from './cookie-validator.js'


describe('酷狗 Cookie 解析', () => {
  it('接受浏览器复制后带末尾分号的 Cookie', () => {
    expect(parseKugouCookie('token=abc; userid=10001;')).toEqual({ token: 'abc', userid: '10001' })
  })
})

describe('酷狗会员接口错误识别', () => {
  it('将 20010 识别为设备参数拒绝，而不是 Cookie 失效', () => {
    expect(isKugouMembershipRequestParamError({ code: 20010 })).toBe(true)
    expect(isKugouMembershipRequestParamError({ code: 20017 })).toBe(true)
    expect(isKugouMembershipRequestParamError({ code: 401 })).toBe(false)
  })
})
describe('酷狗在线验证', () => {
  afterEach(() => vi.unstubAllGlobals())

  const mockResponses = (...payloads) => {
    const fetchMock = vi.fn()
    for (const payload of payloads) {
      fetchMock.mockResolvedValueOnce({ ok: true, json: async () => payload })
    }
    vi.stubGlobal('fetch', fetchMock)
    return fetchMock
  }

  it('token 无效时要求重新扫码，不再查询会员', async () => {
    const fetchMock = mockResponses({ status: 0, error_code: 35005, data: 'token invalid' })
    expect(await validateKugouCookie('token=expired; userid=10001; vip_type=3')).toEqual({
      valid: false,
      error: '酷狗 token 已失效，请重新扫码登录后再验证',
      userInfo: null,
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][0].pathname).toBe('/v1/user_verify')
  })

  it('只有登录校验通过后，会员参数拒绝才进入待确认状态', async () => {
    for (const code of [20010, 20017]) {
      const fetchMock = mockResponses(
        { status: 1, error_code: 0, data: { auth: 'verified' } },
        { status: 0, error_code: code, data: { errmsg: 'params invalid' } },
      )
      expect(await validateKugouCookie('token=valid; userid=10001; vip_type=3')).toMatchObject({
        valid: true,
        userInfo: { membershipPending: true, isVip: false, isSvip: false, canPlayVip: false, canPlaySvip: false },
      })
      expect(fetchMock.mock.calls[1][0].searchParams.has('product_type')).toBe(false)
    }
  })

  it('缺少认证结果时不能仅凭成功状态判定有效', async () => {
    const fetchMock = mockResponses({ status: 1, error_code: 0, data: {} })
    expect(await validateKugouCookie('token=unknown; userid=10001')).toMatchObject({ valid: false, userInfo: null })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('登录和会员查询均成功时返回在线会员权益', async () => {
    mockResponses(
      { status: 1, error_code: 0, data: { auth: 'verified' } },
      { status: 1, error_code: 0, data: { vip_type: 1, super_vip: 1 } },
    )
    expect(await validateKugouCookie('token=valid; userid=10001')).toMatchObject({
      valid: true,
      userInfo: { userId: '10001', isVip: true, isSvip: true, canPlaySvip: true, kugouPlatform: 'lite' },
    })
  })

  it('正确识别酷狗概念版 busi_vip（概念VIP/畅听VIP）为 VIP 且不误判为正版 SVIP，并拉取昵称', async () => {
    const fetchMock = mockResponses(
      { status: 1, error_code: 0, data: { auth: 'verified' } },
      {
        status: 1,
        error_code: 0,
        data: {
          is_vip: 0,
          vip_type: 0,
          busi_vip: [
            { busi_type: 'concept', product_type: 'svip', is_vip: 1, vip_end_time: '2099-12-31 23:59:59' },
            { busi_type: 'concept', product_type: 'tvip', is_vip: 1, vip_end_time: '2099-12-20 23:59:59' },
          ],
        },
      },
      { status: 1, error_code: 0, data: { nickname: '概念测试号', pic: 'http://img.example/avatar.jpg' } },
    )

    const result = await validateKugouCookie('KUGOU_API_PLATFORM=lite; token=valid; userid=10001; dfid=dfid-1')
    expect(result).toMatchObject({
      valid: true,
      userInfo: {
        userId: '10001',
        nickname: '概念测试号',
        avatarUrl: 'https://img.example/avatar.jpg',
        kugouPlatform: 'lite',
        isVip: true,
        canPlayVip: true,
        isSvip: false,
        canPlaySvip: false,
        conceptVip: true,
        conceptTier: 'svip',
        vipExpireTime: '2099-12-31 23:59:59',
      },
    })
    expect(fetchMock.mock.calls[0][0].searchParams.get('appid')).toBe('3116')
    expect(fetchMock.mock.calls[1][0].searchParams.get('appid')).toBe('3116')
    expect(fetchMock.mock.calls[2][0].pathname).toBe('/v3/get_my_info')
  })

  it('正版 Cookie 按 standard appid=1005 校验并识别超级 VIP 到期时间', async () => {
    const fetchMock = mockResponses(
      { status: 1, error_code: 0, data: { auth: 'verified' } },
      { status: 1, error_code: 0, data: { is_vip: 1, vip_type: 6, su_vip_end_time: '2099-06-01 00:00:00' } },
    )

    const result = await validateKugouCookie('KUGOU_API_PLATFORM=standard; token=std-valid; userid=20002; dfid=dfid-2')
    expect(result).toMatchObject({
      valid: true,
      userInfo: {
        userId: '20002',
        kugouPlatform: 'standard',
        isVip: true,
        canPlayVip: true,
        isSvip: true,
        canPlaySvip: true,
        vipExpireTime: '2099-06-01 00:00:00',
      },
    })
    expect(fetchMock.mock.calls[0][0].searchParams.get('appid')).toBe('1005')
    expect(fetchMock.mock.calls[0][0].searchParams.get('clientver')).toBe('20489')
  })

  it('将 20018 识别为酷狗登录失效', async () => {
    mockResponses({ status: 0, error_code: 20018, data: 'login expired' })
    expect(await validateKugouCookie('token=expired; userid=10001')).toEqual({
      valid: false,
      error: '酷狗 token 已失效，请重新扫码登录后再验证',
      userInfo: null,
    })
  })
})

describe('酷狗会员权益映射', () => {
  it('将普通豪华 VIP 映射为 VIP，不能播放 SVIP 音质', () => {
    expect(mapKugouMembership({ vip_type: 1 })).toMatchObject({
      vipType: 1,
      isVip: true,
      isSvip: false,
      canPlayVip: true,
      canPlaySvip: false,
    })
  })

  it('不会只因 vip_type 数值把普通 VIP 误判为 SVIP', () => {
    expect(mapKugouMembership({ vip_type: 3 })).toMatchObject({
      isVip: true,
      isSvip: false,
      canPlayVip: true,
      canPlaySvip: false,
    })
  })
  it('将豪华 VIP 或超级会员字段映射为 SVIP 权益', () => {
    expect(mapKugouMembership({ vip_type: 3, super_vip: 1 })).toMatchObject({
      isVip: true,
      isSvip: true,
      canPlayVip: true,
      canPlaySvip: true,
    })
  })

  it('已过期的概念版 busi_vip 不会误判为有效 VIP', () => {
    const now = Date.parse('2026-12-07T16:00:00+08:00')
    expect(mapKugouMembership({
      is_vip: 0,
      vip_type: 0,
      busi_vip: [
        { busi_type: 'concept', product_type: 'svip', is_vip: 1, vip_end_time: '2026-12-01 00:00:00' },
        { busi_type: 'concept', product_type: 'tvip', is_vip: 0, vip_end_time: '2026-12-02 00:00:00' },
      ],
    }, {}, now)).toMatchObject({
      isVip: false,
      isSvip: false,
      canPlayVip: false,
      canPlaySvip: false,
      conceptVip: false,
    })
  })
})

