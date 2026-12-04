import { changeUrlQuery } from "./util.js"

const get_lyric = async (songmid, cookie = '') => {
    const data = {
        songmid,
        pcachetime: new Date().getTime(),
        g_tk: 5381,
        loginUin: 0,
        hostUin: 0,
        inCharset: 'utf8',
        outCharset: 'utf-8',
        notice: 0,
        platform: 'yqq',
        needNewCode: 0,
        format: "json"
    }


    const headers = {
        Referer: 'https://y.qq.com',
    }

    const url = changeUrlQuery(data, 'http://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg')

    let result = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });

    result = await result.json()

    const decodeBase64Utf8 = (value) => {
        try {
            return value ? Buffer.from(String(value), 'base64').toString('utf8') : '';
        } catch {
            return '';
        }
    };
    result.lyric = decodeBase64Utf8(result.lyric);
    result.trans = decodeBase64Utf8(result.trans);

    const res = { lyric: result.lyric, tlyric: result.trans }
    return res;
}


export { get_lyric }
