import { afterEach, describe, expect, it, vi } from 'vitest'
import qishui, { mapQishuiLoudness } from './index.js'

const provider = {}
qishui.register({ register: (_, value) => Object.assign(provider, value) })

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('qishui loudness metadata', () => {
  it('converts native VolumeInfo LUFS loudness to unified -18 LUFS gain while keeping linear peak', () => {
    expect(mapQishuiLoudness({ track: { volume_info: { loudness: -8.4, peak: 0.97 } } }))
      .toEqual({ gain: -9.6, peak: 0.97 })
  })

  it('extracts and converts loudness from stringified track_player.video_model and volume_info_json', () => {
    const videoModel = JSON.stringify({
      volume: {
        loudness: -11.1,
        peak: 0.90157,
        volume_info_json: JSON.stringify({ Loudness: -11.1, Peak: 0.90157 }),
      },
    })
    expect(mapQishuiLoudness({ track_player: { video_model: videoModel } }))
      .toEqual({ gain: -6.9, peak: 0.90157 })

    // 安静歌曲（-17.1 LUFS）正确得到 -0.9 dB 而非 -17.1 dB
    const quietModel = JSON.stringify({
      volume: { volume_info_json: JSON.stringify({ Loudness: -17.1, Peak: 0.56885 }) },
    })
    expect(mapQishuiLoudness({ track_player: { video_model: quietModel } }))
      .toEqual({ gain: -0.9, peak: 0.56885 })
  })

  it('preserves explicit relative gain when upstream provides gain instead of LUFS loudness', () => {
    expect(mapQishuiLoudness({ volume_info: { gain: -6.5, peak: 0.95 } }))
      .toEqual({ gain: -6.5, peak: 0.95 })
  })

  it('does not treat effect-chain gain_db as song loudness', () => {
    expect(mapQishuiLoudness({ chains: [{ nodes: [{ type: 'gain', gain_db: -3.5 }] }] }))
      .toBeUndefined()
  })

  it('falls back to seo_track volume metadata and caches it when track_v2 omits volume', async () => {
    let seoCalls = 0
    const fetchMock = vi.fn(async (url) => {
      const href = String(url)
      if (href.startsWith('http://signer.test/sign')) {
        return { ok: true, json: async () => ({ ok: true, 'X-Helios': 'h1', 'X-Medusa': 'm1' }) }
      }
      if (href.includes('/luna/pc/track_v2')) {
        return {
          ok: true,
          text: async () => JSON.stringify({
            status_code: 0,
            track_player: {
              url_player_info: { main_play_url: 'https://v3.douyinvod.com/track.m4a', format: 'aac', bitrate: 320000 },
            },
          }),
        }
      }
      if (href.includes('/luna/h5/seo_track')) {
        seoCalls += 1
        return {
          ok: true,
          text: async () => JSON.stringify({
            status_info: { status_code: 0 },
            track_player: {
              video_model: JSON.stringify({ volume: { loudness: -11.4, peak: 0.89125 } }),
            },
          }),
        }
      }
      throw new Error(`Unexpected url: ${href}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    const first = await provider.handle('url', 'track-seo-fallback-1', 'sessionid=ok', { quality: '320', signerUrl: 'http://signer.test/sign' })
    expect(first.loudness).toEqual({ gain: -6.6, peak: 0.89125 })
    expect(seoCalls).toBe(1)

    // 第二次同曲取链命中内存缓存，不再请求 seo_track
    const second = await provider.handle('url', 'track-seo-fallback-1', 'sessionid=ok', { quality: '320', signerUrl: 'http://signer.test/sign' })
    expect(second.loudness).toEqual({ gain: -6.6, peak: 0.89125 })
    expect(seoCalls).toBe(1)
  })
})
