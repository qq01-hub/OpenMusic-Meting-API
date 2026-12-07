import { constants, publicEncrypt } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { KUGOU_PUBLIC_KEYS, kugouAesDecrypt, kugouAesEncrypt, kugouRsaEncrypt } from './crypto.js'

describe('kugou crypto parity with KuGouMusicApi', () => {
  it.each(['standard', 'lite'])('matches raw trailing-zero-padded RSA encryption for %s public key', (edition) => {
    const payload = { clienttime_ms: 1700000000000, key: '0123456789abcdef' }
    const actual = kugouRsaEncrypt(payload, edition)
    const raw = Buffer.from(JSON.stringify(payload), 'utf8')
    const padded = Buffer.alloc(128)
    raw.copy(padded, 0)
    const expected = publicEncrypt({
      key: KUGOU_PUBLIC_KEYS[edition],
      padding: constants.RSA_NO_PADDING,
    }, padded).toString('hex')
    expect(actual).toBe(expected)
    expect(actual).toHaveLength(256)
  })

  it('roundtrips AES-256-CBC with auto-generated temp key and explicit key/iv', () => {
    const auto = kugouAesEncrypt({ token: 'abc123', userid: 42 })
    expect(auto.key).toHaveLength(16)
    expect(kugouAesDecrypt(auto.str, auto.key)).toEqual({ token: 'abc123', userid: 42 })

    const explicitKey = 'c24f74ca2820225badc01946dba4fdf7'
    const explicitIv = 'adc01946dba4fdf7'
    const hex = kugouAesEncrypt({ clienttime: 1700000000, token: 'lite-token' }, { key: explicitKey, iv: explicitIv })
    expect(typeof hex).toBe('string')
    expect(kugouAesDecrypt(hex, explicitKey, explicitIv)).toEqual({ clienttime: 1700000000, token: 'lite-token' })
  })
})
