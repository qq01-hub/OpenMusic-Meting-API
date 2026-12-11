const text = value => String(value ?? '').trim()

const formatDateOrEmpty = value => {
    if (!text(value) || Number(value) === 0) return ''
    const timestamp = value instanceof Date ? NaN : Number(value)
    const date = Number.isFinite(timestamp)
        ? new Date(Math.abs(timestamp) < 1e11 ? timestamp * 1000 : timestamp)
        : new Date(value)
    return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : ''
}

export const mapAlbumResult = ({ id, title, author, pic, trackCount, publishTime, company, source }) => {
    const albumId = text(id)
    if (!albumId) return null

    const count = Number(trackCount)
    return {
        id: albumId,
        title: text(title),
        name: text(title),
        author: text(author),
        artist: text(author),
        pic: text(pic),
        cover: text(pic),
        url: albumId,
        trackCount: Number.isFinite(count) && count > 0 ? count : 0,
        publishTime: formatDateOrEmpty(publishTime),
        company: text(company),
        source,
    }
}
