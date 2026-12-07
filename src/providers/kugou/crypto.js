import crypto from 'crypto-browserify'
import { Buffer } from 'buffer'

export const KUGOU_PUBLIC_KEYS = {
  standard: '-----BEGIN PUBLIC KEY-----\nMIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDIAG7QOELSYoIJvTFJhMpe1s/gbjDJX51HBNnEl5HXqTW6lQ7LC8jr9fWZTwusknp+sVGzwd40MwP6U5yDE27M/X1+UR4tvOGOqp94TJtQ1EPnWGWXngpeIW5GxoQGao1rmYWAu6oi1z9XkChrsUdC6DJE5E221wf/4WLFxwAtRQIDAQAB\n-----END PUBLIC KEY-----',
  lite: '-----BEGIN PUBLIC KEY-----\nMIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDECi0Np2UR87scwrvTr72L6oO01rBbbBPriSDFPxr3Z5syug0O24QyQO8bg27+0+4kBzTBTBOZ/WWU0WryL1JSXRTXLgFVxtzIY41Pe7lPOgsfTCn5kZcvKhYKJesKnnJDNr5/abvTGf+rHG3YRwsCHcQ08/q6ifSioBszvb3QiwIDAQAB\n-----END PUBLIC KEY-----',
}

const RANDOM_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz'
const parsedKeyCache = new Map()

export const kugouMd5 = (value) => {
  const input = typeof value === 'object' && !Buffer.isBuffer(value) ? JSON.stringify(value) : String(value ?? '')
  return crypto.createHash('md5').update(input).digest('hex')
}

export const kugouRandomString = (length = 16) => {
  const bytes = crypto.randomBytes(length)
  let out = ''
  for (let i = 0; i < length; i += 1) {
    out += RANDOM_ALPHABET[bytes[i] % RANDOM_ALPHABET.length]
  }
  return out
}

const readAsn1Length = (buf, offset) => {
  const first = buf[offset]
  if (first < 0x80) return { length: first, next: offset + 1 }
  const count = first & 0x7f
  let length = 0
  for (let i = 0; i < count; i += 1) {
    length = (length << 8) | buf[offset + 1 + i]
  }
  return { length, next: offset + 1 + count }
}

const readAsn1Element = (buf, offset) => {
  const tag = buf[offset]
  const { length, next } = readAsn1Length(buf, offset + 1)
  return { tag, start: next, end: next + length, content: buf.subarray(next, next + length) }
}

export const parseSpkiRsaPublicKey = (pem) => {
  if (parsedKeyCache.has(pem)) return parsedKeyCache.get(pem)
  const b64 = String(pem).replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')
  const der = Buffer.from(b64, 'base64')
  // SubjectPublicKeyInfo ::= SEQUENCE { algorithm AlgorithmIdentifier, subjectPublicKey BIT STRING }
  const outer = readAsn1Element(der, 0)
  const algId = readAsn1Element(der, outer.start)
  const bitString = readAsn1Element(der, algId.end)
  // BIT STRING starts with 1 byte of unused-bits count (0x00), followed by RSAPublicKey SEQUENCE
  const rsaSeq = readAsn1Element(bitString.content, 1)
  const modulusEl = readAsn1Element(bitString.content, rsaSeq.start)
  const exponentEl = readAsn1Element(bitString.content, modulusEl.end)
  const modulusBytes = modulusEl.content[0] === 0x00 ? modulusEl.content.subarray(1) : modulusEl.content
  const parsed = {
    modulus: BigInt(`0x${Buffer.from(modulusBytes).toString('hex')}`),
    exponent: BigInt(`0x${Buffer.from(exponentEl.content).toString('hex')}`),
    keyLength: modulusBytes.length,
  }
  parsedKeyCache.set(pem, parsed)
  return parsed
}

const modPow = (base, exponent, modulus) => {
  if (modulus === 1n) return 0n
  let result = 1n
  let b = base % modulus
  let e = exponent
  while (e > 0n) {
    if (e & 1n) result = (result * b) % modulus
    e >>= 1n
    b = (b * b) % modulus
  }
  return result
}

/**
 * 对齐 KuGouMusicApi cryptoRSAEncrypt：
 * 右侧零填充至密钥字节长度后执行无填充 RSA (m^e mod n)，输出定长小写 hex。
 */
export const kugouRsaEncrypt = (data, profileName = 'lite', publicKeyPem = '') => {
  const pem = publicKeyPem || KUGOU_PUBLIC_KEYS[profileName] || KUGOU_PUBLIC_KEYS.lite
  const { modulus, exponent, keyLength } = parseSpkiRsaPublicKey(pem)
  const raw = Buffer.isBuffer(data)
    ? data
    : Buffer.from(typeof data === 'string' ? data : JSON.stringify(data), 'utf8')
  if (raw.length > keyLength) throw new Error('Data length exceeds RSA key size')
  const padded = Buffer.alloc(keyLength)
  raw.copy(padded, 0)
  const message = BigInt(`0x${padded.toString('hex')}`)
  return modPow(message, exponent, modulus).toString(16).padStart(keyLength * 2, '0')
}

/**
 * 对齐 KuGouMusicApi cryptoAesEncrypt：
 * 传 { key, iv } 时返回密文 hex；否则生成 16 位临时 key，返回 { str, key }。
 */
export const kugouAesEncrypt = (data, opt) => {
  const plaintext = Buffer.isBuffer(data)
    ? data
    : Buffer.from(typeof data === 'string' ? data : JSON.stringify(data), 'utf8')
  let key
  let iv
  let tempKey = ''
  if (opt?.key && opt?.iv) {
    key = String(opt.key)
    iv = String(opt.iv)
  } else {
    tempKey = opt?.key ? String(opt.key) : kugouRandomString(16)
    key = kugouMd5(tempKey).slice(0, 32)
    iv = key.slice(key.length - 16)
  }
  const keyBuf = Buffer.from(key, 'utf8')
  const ivBuf = Buffer.from(iv, 'utf8')
  const algorithm = keyBuf.length === 16 ? 'aes-128-cbc' : 'aes-256-cbc'
  const cipher = crypto.createCipheriv(algorithm, keyBuf, ivBuf)
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]).toString('hex')
  if (opt?.key) return encrypted
  return { str: encrypted, key: tempKey }
}

/**
 * 对齐 KuGouMusicApi cryptoAesDecrypt：
 * 解密 hex 密文，若为有效 JSON 自动解析为对象，否则返回字符串。
 */
export const kugouAesDecrypt = (hexData, key, iv) => {
  const resolvedKey = iv ? String(key) : kugouMd5(key).slice(0, 32)
  const resolvedIv = iv ? String(iv) : resolvedKey.slice(resolvedKey.length - 16)
  const keyBuf = Buffer.from(resolvedKey, 'utf8')
  const ivBuf = Buffer.from(resolvedIv, 'utf8')
  const algorithm = keyBuf.length === 16 ? 'aes-128-cbc' : 'aes-256-cbc'
  const decipher = crypto.createDecipheriv(algorithm, keyBuf, ivBuf)
  const text = Buffer.concat([
    decipher.update(Buffer.from(String(hexData || ''), 'hex')),
    decipher.final(),
  ]).toString('utf8')
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}
