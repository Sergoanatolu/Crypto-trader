import { readFileSync } from 'node:fs'
import { strict as assert } from 'node:assert'
import { createECDH, randomBytes } from 'node:crypto'
import { Miniflare } from 'miniflare'
import * as webpush from 'web-push'

const keys = webpush.generateVAPIDKeys()
const owner = randomBytes(32).toString('base64url')
let price = 98, deliveries = 0, quoteCalls = 0, marketStatus = 200
const settings = { PUSH_OWNER_KEY: owner, VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey, VAPID_SUBJECT: 'mailto:test@example.org' }
const child = 'crypto-smoke'
const mf = new Miniflare({ telemetry: { enabled: false }, workers: [{
  config: {
    name: child, compatibilityDate: '2026-12-01', compatibilityFlags: ['nodejs_compat'],
    manifest: { mainModule: 'worker.js', modules: { 'worker.js': { type: 'esm',
      contents: readFileSync(process.argv[2] ?? '.wrangler/cloudflare-smoke/worker.js', 'utf8') } } },
    exports: { PriceAlerts: { type: 'durable-object', storage: 'sqlite' } },
    env: {
      ...Object.fromEntries(Object.entries(settings).map(([name, value]) => [name, { type: 'text', value }])),
      PRICE_ALERTS: { type: 'durable-object', worker: child, exportName: 'PriceAlerts' },
      ASSETS: { type: 'fetcher', handler: () => new Response('asset mock', { status: 404 }) },
    },
  },
  dev: { outboundService: { type: 'fetcher', handler: request => {
    const url = new URL(request.url)
    if (url.origin === 'https://fapi.binance.com' && url.pathname === '/fapi/v2/ticker/price') {
      quoteCalls++
      if (marketStatus !== 200) return Response.json({ message: 'upstream failure, not relayed' }, { status: marketStatus })
      const quote = { symbol: 'BTCUSDT', price: String(price), time: Date.now() }
      return Response.json(url.searchParams.has('symbol') ? quote : [quote])
    }
    if (url.origin === 'https://fcm.googleapis.com' && url.pathname === '/fcm/send/test-device'
      && request.method === 'POST' && request.headers.get('content-encoding') === 'aes128gcm') {
      deliveries++
      return new Response(null, { status: 201 })
    }
    return new Response(null, { status: 403 })
  } } },
}] })
const base = (await mf.ready).origin + '/'
const request = (path, options = {}) => mf.dispatchFetch(new URL(path, base), options)
const bearer = { Authorization: 'Bearer ' + owner }
const post = (path, payload, signed = false) => request(path, {
  method: 'POST', headers: { 'Content-Type': 'application/json', ...(signed ? bearer : {}) }, body: JSON.stringify(payload),
})
try {
  assert.equal((await request('alert-api/status')).status, 200)
  assert.equal((await request('alert-api/owner')).status, 401)
  assert.equal((await request('tick', { method: 'POST' })).status, 404)
  const { code } = await (await post('alert-api/pairs', {}, true)).json()
  assert.match(code, /^[\w-]{43}$/)
  const ecdh = createECDH('prime256v1'); ecdh.generateKeys()
  const subscription = { endpoint: 'https://fcm.googleapis.com/fcm/send/test-device', keys: {
    p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url'),
  } }
  const paired = await post('alert-api/phone', { code, subscription })
  assert.equal(paired.status, 201, await paired.clone().text())
  assert.equal((await post('alert-api/phone', { code, subscription })).status, 401)
  const worker = await mf.getWorker()
  const poll = () => worker.scheduled({ cron: '*/2 * * * *' })
  assert.equal((await poll()).outcome, 'ok')
  for (let i = 0; !deliveries && i < 30; i++) await new Promise(r => setTimeout(r, 100))
  assert.equal(deliveries, 1, 'pairing test pushes an encrypted notification')
  const created = await post('alert-api/rules', { symbol: 'BTCUSDT', target: 100, withinPct: .3 }, true)
  assert.equal(created.status, 201, await created.clone().text())
  price = 99.5; assert.equal((await poll()).outcome, 'ok'); assert.equal(deliveries, 1)
  price = 99.8; assert.equal((await poll()).outcome, 'ok'); assert.equal(deliveries, 2)
  price = 100.2; assert.equal((await poll()).outcome, 'ok'); assert.equal(deliveries, 2)
  const data = await (await request('alert-api/owner', { headers: bearer })).json()
  assert.equal(data.alerts[0].status, 'fired')
  assert.equal('subscription' in data.devices[0], false)
  assert.ok(quoteCalls >= 3)
  assert.equal((await request('alert-api/market-probe')).status, 401)
  assert.deepEqual(await (await request('alert-api/market-probe', { headers: bearer })).json(),
    { bulk: { status: 200, fresh: true }, single: { status: 200, fresh: true } })
  assert.equal(deliveries, 2, 'probe should never send a notification')
  marketStatus = 451
  const upstreamError = await post('alert-api/market-test', {}, true)
  assert.equal(upstreamError.status, 502)
  assert.equal((await upstreamError.json()).marketIssue, 'binance-http-451')
  assert.equal((await post('alert-api/market-test', {})).status, 401)
  console.log('Cloudflare runtime: SQLite + cron + pairing + one encrypted approach notification verified with a simulated provider')
} finally { await mf.dispose() }
