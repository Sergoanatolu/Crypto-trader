const digit = (v, length) => typeof v === 'string' && v.length === length && /^[A-Za-z0-9_-]+$/.test(v)
export function validSubscription(value) {
  if (!value || typeof value.endpoint !== 'string' || value.endpoint.length > 2048
    || !digit(value.keys?.p256dh, 87) || !digit(value.keys?.auth, 22)) return false
  try {
    const u = new URL(value.endpoint)
    return u.protocol === 'https:' && !u.username && !u.password && !u.port && !u.hash && !u.search
      && (u.hostname === 'fcm.googleapis.com' && /^\/fcm\/send\/.+/.test(u.pathname)
        || u.hostname === 'updates.push.services.mozilla.com' && /^\/wpush\/v2\/.+/.test(u.pathname)
        || u.hostname === 'web.push.apple.com' && u.pathname !== '/'
        || u.hostname.endsWith('.notify.windows.com') && u.pathname !== '/')
  } catch { return false }
}
export async function binanceLevelQuotes(symbol) {
  if (symbol !== undefined && !/^[A-Z0-9]{2,24}USDT$/.test(symbol)) throw Error('Invalid market symbol')
  const endpoint = 'https://fapi.binance.com/fapi/v2/ticker/price'
  const response = await fetch(symbol ? endpoint + '?symbol=' + symbol : endpoint, {
    signal: AbortSignal.timeout(4500), redirect: 'manual', headers: { Accept: 'application/json' },
  })
  if (!response.ok) throw Object.assign(Error('Market data HTTP ' + response.status), { marketStatus: response.status })
  const data = await response.json()
  const body = symbol && data?.symbol === symbol ? [data] : data
  if (!Array.isArray(body)) throw Object.assign(Error('Market data does not contain prices'), { marketReason: 'invalid-response' })
  return new Map(body.map(row => [row.symbol, { price: Number(row.price), at: Number(row.time) }]))
}
