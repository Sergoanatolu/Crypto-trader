import { DurableObject } from 'cloudflare:workers'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import * as webpush from 'web-push'
import { armLevelAlert, decodeLevelAlerts, quoteIsFresh, updateLevelAlert, validTarget } from '../src/levelAlerts.ts'
import { binanceLevelQuotes, validSubscription } from '../server/push-common.mjs'

const api = '/alert-api/'
const stateKey = 'monitor-v1'
const blank = () => ({ alerts: [], devices: [], pairs: [], tasks: [], lastQuote: 0, marketError: false, marketIssue: null })
const hash = value => createHash('sha256').update(value).digest()
const token = value => typeof value === 'string' && /^[\w-]{43}$/.test(value)
const response = (status, data) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } })
const deviceInfo = ({ id, label, createdAt }) => ({ id, label, createdAt })

async function body(request) {
  if (!/^application\/json(?:;|$)/i.test(request.headers.get('Content-Type') ?? '')) return null
  const stream = request.body?.getReader()
  if (!stream) return null
  const decoder = new TextDecoder()
  let text = '', size = 0
  for (;;) {
    const chunk = await stream.read()
    if (chunk.done) break
    size += chunk.value.byteLength
    if (size > 8192) { await stream.cancel(); return null }
    text += decoder.decode(chunk.value, { stream: true })
  }
  try { return JSON.parse(text + decoder.decode()) } catch { return null }
}
const route = env => env.PRICE_ALERTS.getByName('personal-monitor-v1')

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    if (!url.pathname.startsWith(api)) return env.ASSETS.fetch(request)
    const origin = request.headers.get('Origin')
    const configured = (env.PUSH_ORIGINS ?? '').split(',').map(value => value.trim()).filter(Boolean)
    if (origin && origin !== url.origin && !configured.includes(origin)) return response(403, { error: 'origin' })
    let upstream = request.method === 'OPTIONS'
      ? new Response(null, { status: 204 })
      : await route(env).fetch(request)
    if (origin && origin !== url.origin) {
      upstream = new Response(upstream.body, upstream)
      upstream.headers.set('Access-Control-Allow-Origin', origin)
      upstream.headers.set('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
      upstream.headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type')
      upstream.headers.set('Vary', 'Origin')
    }
    return upstream
  },
  scheduled(_event, env, context) {
    // The internal tick URL is not forwarded by the public router.
    context.waitUntil(route(env).fetch('https://internal.invalid/tick', { method: 'POST' }).then(result => {
      if (!result.ok) throw Error('Price alert poll failed')
    }))
  },
}

export class PriceAlerts extends DurableObject {
  constructor(context, env) { super(context, env); this.storage = context.storage; this.config = env }
  async load() { return (await this.storage.get(stateKey)) ?? blank() }
  async change(operation) {
    return this.storage.transaction(async tx => {
      const state = (await tx.get(stateKey)) ?? blank()
      const result = operation(state)
      if (result.write) await tx.put(stateKey, state)
      return result.value
    })
  }
  get configured() {
    return token(this.config.PUSH_OWNER_KEY) && token(this.config.VAPID_PRIVATE_KEY)
      && /^[\w-]{87}$/.test(this.config.VAPID_PUBLIC_KEY ?? '') && /^(mailto:|https:\/\/)/.test(this.config.VAPID_SUBJECT ?? '')
  }
  authorized(request) {
    const text = request.headers.get('Authorization')
    return this.configured && text?.startsWith('Bearer ') && token(text.slice(7))
      && timingSafeEqual(hash(text.slice(7)), hash(this.config.PUSH_OWNER_KEY))
  }
  queue(state, device, payload) {
    if (state.tasks.length < 50) state.tasks.push({ id: randomUUID(), device, payload, created: Date.now(), next: 0, attempts: 0 })
  }
  async flush() {
    const now = Date.now()
    const jobs = await this.change(state => {
      const before = state.tasks.length
      state.tasks = state.tasks.filter(job => now - job.created < 600000 && state.devices.some(d => d.id === job.device))
      const batch = state.tasks.filter(job => job.next <= now && job.attempts < 3).slice(0, 8)
      for (const job of batch) { job.attempts++; job.next = now + 120000 }
      return { write: before !== state.tasks.length || !!batch.length, value: batch.map(job => ({
        ...job, subscription: state.devices.find(row => row.id === job.device).subscription,
      })) }
    })
    if (!jobs.length) return
    const results = await Promise.all(jobs.map(async job => {
      let status = 0
      try {
        const details = webpush.generateRequestDetails(job.subscription, JSON.stringify(job.payload), {
          vapidDetails: { subject: this.config.VAPID_SUBJECT, publicKey: this.config.VAPID_PUBLIC_KEY, privateKey: this.config.VAPID_PRIVATE_KEY },
          TTL: 300, urgency: 'high',
        })
        status = (await fetch(details.endpoint, { method: details.method, headers: details.headers, body: details.body,
          redirect: 'manual', signal: AbortSignal.timeout(6000) })).status
      } catch (error) { console.warn('Web Push attempt failed', error?.name, error?.code ?? 'no-code') }
      return { job, status }
    }))
    await this.change(state => {
      const gone = new Set(results.filter(({status}) => status === 404 || status === 410).map(({job}) => job.device))
      const done = new Set(results.filter(({job, status}) =>
        job.attempts >= 3 || status >= 200 && status < 300 || status >= 400 && status < 500 && status !== 429).map(({job}) => job.id))
      state.devices = state.devices.filter(device => !gone.has(device.id))
      state.tasks = state.tasks.filter(job => !done.has(job.id) && !gone.has(job.device))
      return { write: Boolean(done.size || gone.size) }
    })
  }
  async poll(force = false) {
    const state = await this.load()
    if (force || state.devices.length && state.alerts.some(row => row.status === 'armed')) {
      try {
        const quotes = await binanceLevelQuotes()
        if (!quoteIsFresh(quotes.get('BTCUSDT'), Date.now()) && ![...quotes.values()].some(q => quoteIsFresh(q, Date.now()))) throw Object.assign(Error('stale-market'), { marketReason: 'stale-quotes' })
        await this.change(current => {
          const now = Date.now()
          current.lastQuote = now
          current.marketError = false
          current.marketIssue = null
          current.alerts = current.alerts.map(row => {
            const updated = updateLevelAlert(row, quotes.get(row.symbol), now)
            if (updated !== row && updated.status === 'fired') for (const device of current.devices) this.queue(current, device.id, {
              title: row.symbol + ' наближається до рівня',
              body: 'Ціна ' + updated.result.price + ' · рівень ' + row.target,
              tag: 'level-' + row.id, symbol: row.symbol, level: row.target,
            })
            return updated
          })
          return { write: true }
        })
      } catch (error) {
        const issue = Number.isInteger(error?.marketStatus) ? 'binance-http-' + error.marketStatus
          : error?.name === 'TimeoutError' ? 'timeout' : error?.marketReason === 'stale-quotes' ? 'stale-quotes'
          : error?.marketReason === 'invalid-response' || error?.name === 'SyntaxError' ? 'invalid-response' : 'network-error'
        await this.change(current => { current.marketError = true; current.marketIssue = issue; return { write: true } })
      }
    }
    await this.flush()
  }
  async fetch(request) {
    const path = new URL(request.url).pathname, method = request.method
    try {
      if (!this.configured) return response(503, { error: 'configure-server' })
      if (path === '/tick' && method === 'POST') { await this.poll(); return response(200, { ok: true }) }
      if (path === api + 'status' && method === 'GET') return response(200, { available: true })
      if (path === api + 'vapid' && method === 'GET') return response(200, { key: this.config.VAPID_PUBLIC_KEY })
      if (path === api + 'phone' && method === 'POST') {
        const input = await body(request)
        if (!token(input?.code) || !validSubscription(input.subscription)) return response(400, { error: 'invalid-phone' })
        const key = hash(input.code).toString('hex'), label = String(input.label ?? 'Телефон').trim().slice(0, 36) || 'Телефон'
        const result = await this.change(state => {
          const index = state.pairs.findIndex(pair => pair.key === key && pair.expires > Date.now())
          if (index < 0) return { value: { status: 401, error: 'pair-expired' } }
          const old = state.devices.find(d => d.subscription.endpoint === input.subscription.endpoint)
          if (!old && state.devices.length >= 5) return { value: { status: 409, error: 'phone-limit' } }
          state.pairs.splice(index, 1)
          const device = { id: old?.id ?? randomUUID(), label, createdAt: Date.now(),
            subscription: { endpoint: input.subscription.endpoint, keys: input.subscription.keys } }
          state.devices = [device, ...state.devices.filter(d => d.id !== device.id)]
          this.queue(state, device.id, { title: 'CryptoTrader: телефон підключено', body: 'Це тестове фонове сповіщення.', tag: 'level-test' })
          return { write: true, value: { status: 201, device: deviceInfo(device) } }
        })
        if (result.status === 201) this.ctx.waitUntil(this.flush())
        return response(result.status, result)
      }
      if (!this.authorized(request)) return response(401, { error: 'owner-key' })
      if (path === api + 'owner' && method === 'GET') {
        const state = await this.load()
        return response(200, { available: true, alerts: decodeLevelAlerts(state.alerts), devices: state.devices.map(deviceInfo), marketError: state.marketError, marketIssue: state.marketIssue ?? null, lastQuote: state.lastQuote })
      }
      if (path === api + 'market-probe' && method === 'GET') {
        const probe = async single => {
          try {
            const sample = (await binanceLevelQuotes(single ? 'BTCUSDT' : undefined)).get('BTCUSDT')
            return { status: 200, fresh: quoteIsFresh(sample, Date.now()) }
          } catch (error) {
            return { status: Number.isInteger(error?.marketStatus) ? error.marketStatus : null, fresh: false }
          }
        }
        const [bulk, single] = await Promise.all([probe(false), probe(true)])
        return response(200, { bulk, single })
      }
      if (path === api + 'market-test' && method === 'POST') {
        await this.poll(true)
        const state = await this.load()
        return response(state.marketError ? 502 : 200, { lastQuote: state.lastQuote, marketError: state.marketError, marketIssue: state.marketIssue ?? null })
      }
      if (path === api + 'pairs' && method === 'POST') {
        const code = randomBytes(32).toString('base64url'), expiresAt = Date.now() + 600000
        const ok = await this.change(state => {
          state.pairs = state.pairs.filter(pair => pair.expires > Date.now())
          if (state.pairs.length >= 10) return { value: false }
          state.pairs.push({ key: hash(code).toString('hex'), expires: expiresAt })
          return { write: true, value: true }
        })
        return ok ? response(201, { code, expiresAt }) : response(429, { error: 'pair-limit' })
      }
      if (path === api + 'rules' && method === 'POST') {
        const input = await body(request)
        if (!input || !validTarget(input.symbol, input.target, input.withinPct)) return response(400, { error: 'invalid-level' })
        if (!(await this.load()).devices.length) return response(409, { error: 'pair-phone-first' })
        let quote
        try { quote = (await binanceLevelQuotes()).get(input.symbol) } catch { /* no stale or missing spot prices */ }
        if (!quoteIsFresh(quote, Date.now())) return response(503, { error: 'market-unavailable' })
        if (quote.price === input.target) return response(409, { error: 'already-at-level' })
        const result = await this.change(state => {
          if (!state.devices.length) return { value: { status: 409, error: 'pair-phone-first' } }
          const existing = state.alerts.find(row => row.status === 'armed' && row.symbol === input.symbol && row.target === input.target && row.withinPct === input.withinPct)
          if (existing) return { value: { status: 200, alert: existing } }
          if (state.alerts.length >= 100) return { value: { status: 409, error: 'rule-limit' } }
          const alert = armLevelAlert(randomUUID(), input.symbol, input.target, input.withinPct, Date.now(), quote)
          state.alerts.unshift(alert)
          return { write: true, value: { status: 201, alert } }
        })
        return response(result.status, result)
      }
      const removal = path.match(/^\/alert-api\/(rules|phones)\/([a-f0-9-]{36})$/)
      if (method === 'DELETE' && removal) {
        await this.change(state => {
          if (removal[1] === 'rules') {
            state.alerts = state.alerts.filter(row => row.id !== removal[2])
            state.tasks = state.tasks.filter(job => job.payload.tag !== 'level-' + removal[2])
          } else {
            state.devices = state.devices.filter(d => d.id !== removal[2])
            state.tasks = state.tasks.filter(job => job.device !== removal[2])
          }
          return { write: true }
        })
        return response(200, { ok: true })
      }
      return response(404, { error: 'not-found' })
    } catch {
      return response(500, { error: 'request-failed' })
    }
  }
}
