import config from '../config.js'

const finite = (value) => (
    value !== null
    && value !== undefined
    && value !== ''
    && typeof value !== 'boolean'
    && Number.isFinite(Number(value))
) ? Number(value) : undefined

export const needsStandardLoudnessUrl = (requestedQuality) => {
    const quality = String(requestedQuality || '').trim().toLowerCase()
    return Boolean(quality && !['standard', '128'].includes(quality))
}

export const shouldFetchAuxiliaryLoudness = (serviceUrl, redirect) => Boolean(serviceUrl && !redirect)

export const fetchAuxiliaryLoudness = async ({ serviceUrl, audioUrl, songId, apiToken = config.LOUDNESS_API_TOKEN, fetchImpl = fetch, timeoutMs = 10_000 }) => {
    if (!serviceUrl || !audioUrl) return undefined
    try {
        const endpoint = new URL(serviceUrl)
        if (songId) endpoint.searchParams.set('id', songId)
        endpoint.searchParams.set('url', audioUrl)
        const controller = new AbortController()
        const timeout = setTimeout(() => controller.abort(), timeoutMs)
        const headers = {}
        const token = String(apiToken || '').trim()
        if (token) {
            headers.Authorization = `Bearer ${token}`
        }
        try {
            const response = await fetchImpl(endpoint, { signal: controller.signal, headers })
            if (!response.ok) {
                if (response.status === 401 || response.status === 403) {
                    console.warn('[Loudness] 辅助响度服务鉴权失败:', response.status)
                }
                return undefined
            }
            const body = await response.json()
            const gain = finite(body?.loudness?.gain)
            const peak = finite(body?.loudness?.peak)
            return gain === undefined && peak === undefined ? undefined : {
                ...(gain === undefined ? {} : { gain }),
                ...(peak === undefined ? {} : { peak }),
            }
        } finally {
            clearTimeout(timeout)
        }
    } catch (error) {
        console.warn('[Meting] auxiliary loudness skipped:', error?.message || error)
        return undefined
    }
}
