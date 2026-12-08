const NETEASE_PAGINATED_TYPES = new Set(['search', 'dj', 'user_cloud'])

export const parseNeteasePagination = (query, server, type) => {
    if (server !== 'netease' || !NETEASE_PAGINATED_TYPES.has(type)
        || !['limit', 'offset', 'page'].some(key => query[key] !== undefined)) return {}

    const maxLimit = type === 'user_cloud' ? 5000 : 100
    const defaultLimit = type === 'user_cloud' ? 5000 : (type === 'dj' ? 100 : 30)
    const limit = Number(query.limit ?? defaultLimit)
    const page = Number(query.page ?? 1)
    const offset = Number(query.offset ?? ((page - 1) * limit))
    const validParams = ['limit', 'offset', 'page'].every(key => query[key] === undefined || /^\d+$/.test(query[key]))
    if (!validParams || !Number.isSafeInteger(limit) || limit < 1 || limit > maxLimit
        || !Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(offset) || offset < 0
        || !Number.isSafeInteger(offset + limit)) return null

    return { limit, offset }
}
