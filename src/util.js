export function format(lyric, tlyric) {
  const lyricArray = trimLyric(lyric)
  const tlyricArray = trimLyric(tlyric)
  if (tlyricArray.length === 0) {
    return lyric
  }
  const result = []
  for (let i = 0, j = 0; i < lyricArray.length && j < tlyricArray.length; i += 1) {
    const time = lyricArray[i].time
    let text = lyricArray[i].text
    while (time > tlyricArray[j].time && j + 1 < tlyricArray.length) {
      j += 1
    }
    if (time === tlyricArray[j].time && tlyricArray[j].text.length) {
      text = `${text} (${tlyricArray[j].text})`
    }
    result.push({
      time,
      text
    })
  }
  return result
    .map(x => {
      const minus = Math.floor(x.time / 60000).toString().padStart(2, '0')
      const second = Math.floor((x.time % 60000) / 1000).toString().padStart(2, '0')
      const millisecond = Math.floor((x.time % 1000)).toString().padStart(3, '0')
      return `[${minus}:${second}.${millisecond}]${x.text}`
    })
    .join('\n')
}

const trimLyric = (lyric) => {
  const result = []
  const lines = lyric.split('\n')
  for (const line of lines) {
    const match = line.match(/^\[(\d{2}):(\d{2}\.\d*)\](.*)$/)
    if (match) {
      result.push({
        time: parseInt(parseInt(match[1], 10) * 60 * 1000 + parseFloat(match[2]) * 1000),
        text: match[3]
      })
    }
  }
  return result.sort((a, b) => a.time - b.time)
}

const getPathFromURL = (url, strict = true) => {
  const queryIndex = url.indexOf("?");
  const result = url.substring(url.indexOf("/", 8), queryIndex === -1 ? url.length : queryIndex);
  if (strict === false && result.endsWith("/")) {
    return result.slice(0, -1);
  }
  return result;
};

export const get_runtime = () => {

  if (globalThis?.process?.env?.RUNTIME) {
    return globalThis?.process?.env?.RUNTIME
  }

  if (globalThis?.Deno !== undefined) {
    return 'deno'
  }

  if (globalThis?.Bun !== undefined) {
    return 'bun'
  }

  if (typeof globalThis?.WebSocketPair === 'function') {
    return 'cloudflare'
  }

  if (globalThis?.fastly !== undefined) {
    return 'fastly'
  }

  if (typeof globalThis?.EdgeRuntime === 'string') {
    return 'vercel'
  }

  if (globalThis?.process?.release?.name === 'node') {
    return 'node'
  }

  if (globalThis?.__lagon__ !== undefined) {
    return 'lagon'
  }

  return 'other'
}

const isValidHostHeader = (value) => {
  if (!value || /[\s@/?#]/.test(value)) return false
  try {
    const parsed = new URL(`http://${value}`)
    if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) return false
    if (parsed.port) {
      const portNum = Number(parsed.port)
      if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return false
    }
    return Boolean(parsed.hostname)
  } catch {
    return false
  }
}

export const get_url = (ctx) => {
  const runtime = get_runtime()
  const rawPath = getPathFromURL(ctx.req.url.split('?')[0])

  const rawForwardedHost = String(ctx.req.header('X-Forwarded-Host') || '').split(',')[0].trim().replace(/\/+$/, '')
  const rawForwardedUrl = String(ctx.req.header('X-Forwarded-Url') || '').split(',')[0].trim().replace(/\/+$/, '')
  const forwardedProto = String(ctx.req.header('X-Forwarded-Proto') || '').split(',')[0].trim().toLowerCase()
  const scheme = forwardedProto === 'https' ? 'https' : 'http'
  const rawHost = String(ctx.req.header('Host') || '').split(',')[0].trim()
  const safeForwardedHost = isValidHostHeader(rawForwardedHost) ? rawForwardedHost : ''
  const safeHost = isValidHostHeader(rawHost) ? rawHost : ''

  let forwardedOrigin = ''
  if (rawForwardedUrl && /^https?:\/\//i.test(rawForwardedUrl)) {
    try {
      const parsed = new URL(rawForwardedUrl)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        forwardedOrigin = parsed.origin + parsed.pathname.replace(/\/+$/, '')
      }
    } catch {
      forwardedOrigin = ''
    }
  } else if (rawForwardedHost && /^https?:\/\//i.test(rawForwardedHost)) {
    try {
      const parsed = new URL(rawForwardedHost)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        forwardedOrigin = parsed.origin + parsed.pathname.replace(/\/+$/, '')
      }
    } catch {
      forwardedOrigin = ''
    }
  }

  let req_url = ''
  if (safeForwardedHost) {
    const rawPrefix = String(ctx.req.header('X-Forwarded-Prefix') || '').split(',')[0].trim().replace(/\/+$/, '')
    const prefix = /^\/[a-z0-9._~/-]*$/i.test(rawPrefix) && !rawPrefix.startsWith('//') ? rawPrefix : ''
    const origin = `${scheme}://${safeForwardedHost}${prefix}`
    req_url = `${origin}${rawPath}`
  } else if (forwardedOrigin) {
    req_url = forwardedOrigin + rawPath
  } else if (safeHost) {
    const rawPrefix = String(ctx.req.header('X-Forwarded-Prefix') || '').split(',')[0].trim().replace(/\/+$/, '')
    const prefix = /^\/[a-z0-9._~/-]*$/i.test(rawPrefix) && !rawPrefix.startsWith('//') ? rawPrefix : ''
    const origin = `${scheme}://${safeHost}${prefix}`
    req_url = `${origin}${rawPath}`
  } else {
    req_url = ctx.req.url.split('?')[0]
  }

  if (!req_url.startsWith('http')) {
    req_url = `${scheme}://${req_url}`
  }
  if (runtime === 'vercel') req_url = req_url.replace('http://', 'https://')
  return req_url
}

/** 对外基址（scheme + host + 子路径前缀），用于拼 /audio/qishui 等绝对链接 */
export const get_public_base = (ctx) => {
  const full = get_url(ctx)
  try {
    const endpoint = new URL(full)
    const dir = endpoint.pathname.replace(/(?:\/admin\/openmusic|\/api|\/audio\/qishui|\/test)\/?$/, '')
    endpoint.pathname = dir || '/'
    endpoint.search = ''
    endpoint.hash = ''
    return endpoint.toString().replace(/\/$/, '')
  } catch {
    return ''
  }
}
