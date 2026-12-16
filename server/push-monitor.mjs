import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, extname, resolve, sep } from 'node:path'
import * as webpush from 'web-push'
import { armLevelAlert, decodeLevelAlerts, quoteIsFresh, updateLevelAlert, validTarget } from '../src/levelAlerts.ts'

const hash = (v) => createHash('sha256').update(v).digest()
const digit = (v, length) => typeof v === 'string' && v.length === length && /^[A-Za-z0-9_-]+$/.test(v)
const randomCode = () => randomBytes(32).toString('base64url')
const MAX_AGE = 300000

import { binanceLevelQuotes, validSubscription } from './push-common.mjs'
export { binanceLevelQuotes, validSubscription }
async function json(req) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) throw Object.assign(Error('Expected JSON'), { code: 415 })
  let size = 0
  const chunks = []
  for await (const part of req) {
    size += part.length
    if (size > 8192) return null
    chunks.push(part)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString()) } catch { return null }
}
const publicDevice = ({ id, label, createdAt }) => ({ id, label, createdAt })

export function createPushMonitor({ file, origins, ownerKey, vapid, getQuotes = binanceLevelQuotes, send, now = Date.now, dist }) {
  if (!digit(ownerKey, 43)) throw Error('Set a random 32-byte base64url PUSH_OWNER_KEY')
  if (!digit(vapid?.publicKey, 87) || !digit(vapid?.privateKey, 43) || !/^(mailto:|https:\/\/)/.test(vapid.subject ?? '')) throw Error('Set VAPID keys and contact')
  const ownerHash = hash(ownerKey)
  const allowed = new Set(origins)
  const deliver = send ?? ((subscription, payload) => webpush.sendNotification(subscription, JSON.stringify(payload), {
    vapidDetails: vapid, TTL: 300, urgency: 'high', timeout: 5000,
  }))
  const activeCodes = new Map()
  let data = { alerts: [], devices: [], outbox: [] }
  try {
    const loaded = JSON.parse(readFileSync(file, 'utf8'))
    if (!Array.isArray(loaded.alerts) || !Array.isArray(loaded.devices) || !Array.isArray(loaded.outbox)) throw Error('Invalid monitor state')
    data = { alerts: decodeLevelAlerts(loaded.alerts), devices: loaded.devices.filter(row => validSubscription(row.subscription)), outbox: loaded.outbox }
  } catch (error) { if (error.code !== 'ENOENT') throw error }
  let lastQuote = 0, marketError = false, ticking = false
  const store = () => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file + '.tmp', JSON.stringify(data), { mode: 0o600 })
    renameSync(file + '.tmp', file)
  }
  const status = () => ({ available: true, lastQuote, marketError })
  const queue = (device, payload, time = now()) => {
    if (data.outbox.length >= 500) return
    data.outbox.push({ id: randomUUID(), device: device.id, payload, at: time, next: time, attempts: 0 })
  }
  const format = n => n.toLocaleString('uk-UA', { maximumSignificantDigits: 10 })
  async function tick() {
    if (ticking) return
    ticking = true
    try {
      const active = data.alerts.some(row => row.status === 'armed') && data.devices.length > 0
      if (active) {
        let quotes
        try {
          quotes = await getQuotes()
          const moment = now()
          if (![...quotes.values()].some(q => quoteIsFresh(q, moment))) throw Error('No fresh quote')
          lastQuote = moment
          marketError = false
        } catch { marketError = true }
        if (quotes && !marketError) {
          let changed = false
          data.alerts = data.alerts.map(row => {
            const next = updateLevelAlert(row, quotes.get(row.symbol), now())
            if (next !== row) changed = true
            if (next !== row && next.status === 'fired') for (const device of data.devices) queue(device, {
              title: row.symbol + ' наближається до рівня',
              body: 'Ціна ' + format(next.result.price) + ' · рівень ' + format(row.target),
              symbol: row.symbol, level: row.target, tag: 'level-' + row.id,
            })
            return next
          })
          if (changed) store()
        }
      }
      const at = now()
      const remove = new Set(data.outbox.filter(item => at - item.at >= MAX_AGE || !data.devices.some(device => device.id === item.device)).map(item => item.id))
      const batch = data.outbox.filter(item => !remove.has(item.id) && item.next <= at).slice(0, 8)
      await Promise.all(batch.map(async item => {
        const device = data.devices.find(row => row.id === item.device)
        if (!device) return
        try { await deliver(device.subscription, item.payload); remove.add(item.id) }
        catch (error) {
          if (error.statusCode === 404 || error.statusCode === 410) {
            data.devices = data.devices.filter(row => row.id !== device.id)
            remove.add(item.id)
          } else if (++item.attempts >= 3 || (error.statusCode >= 400 && error.statusCode < 500 && error.statusCode !== 429)) remove.add(item.id)
          else item.next = now() + 10000 * 2 ** (item.attempts - 1)
        }
      }))
      if (batch.length || remove.size) { data.outbox = data.outbox.filter(item => !remove.has(item.id)); store() }
    } finally { ticking = false }
  }
  const root = dist ? resolve(dist) : null
  const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.ico': 'image/x-icon' }
  const server = createServer(async (req, res) => {
    const method = req.method
    let path
    try { path = new URL(req.url ?? '/', 'http://localhost').pathname } catch { res.writeHead(400).end(); return }
    res.setHeader('X-Content-Type-Options', 'nosniff')
    const origin = req.headers.origin
    if (origin && allowed.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin)
      res.setHeader('Vary', 'Origin')
    }
    const reply = (code, result) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(result))
    }
    if (!path.startsWith('/alert-api/')) {
      if (root && method === 'GET' && path === '/') { res.writeHead(302, { Location: '/Crypto-trader/' }).end(); return }
      if (root && method === 'GET' && path.startsWith('/Crypto-trader/')) {
        const relative = path.slice(15) || 'index.html'
        if (/^[A-Za-z0-9._/-]+$/.test(relative) && !relative.split('/').some(x => x === '..' || x === '.')) {
          const target = resolve(root, relative)
          const type = mime[extname(target)]
          if (target.startsWith(root + sep) && type) try {
            const body = readFileSync(target)
            res.writeHead(200, { 'Content-Type': type, 'Cache-Control': relative.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache' })
            res.end(body); return
          } catch { /* non-existing static file */ }
        }
      }
      return reply(404, { error: 'not-found' })
    }
    if (origin && !allowed.has(origin)) return reply(403, { error: 'origin' })
    if (method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS', 'Access-Control-Allow-Headers': 'Authorization, Content-Type' }).end()
      return
    }
    try {
      if (path === '/alert-api/status' && method === 'GET') return reply(200, status())
      if (path === '/alert-api/vapid' && method === 'GET') return reply(200, { key: vapid.publicKey })
      if (path === '/alert-api/phone' && method === 'POST') {
        const input = await json(req)
        if (!digit(input?.code, 43) || !validSubscription(input?.subscription)) return reply(400, { error: 'invalid-phone' })
        const key = hash(input.code).toString('hex')
        if ((activeCodes.get(key) ?? 0) <= now()) return reply(401, { error: 'pair-expired' })
        const old = data.devices.find(row => row.subscription.endpoint === input.subscription.endpoint)
        if (!old && data.devices.length >= 5) return reply(409, { error: 'phone-limit' })
        activeCodes.delete(key)
        const device = { id: old?.id ?? randomUUID(), label: String(input.label ?? 'Телефон').trim().slice(0, 36) || 'Телефон',
          createdAt: now(), subscription: { endpoint: input.subscription.endpoint, keys: input.subscription.keys } }
        data.devices = [...data.devices.filter(row => row.id !== device.id), device]
        queue(device, { title: 'CryptoTrader: телефон підключено', body: 'Це фонове тестове сповіщення.', tag: 'level-test' })
        store()
        return reply(201, { device: publicDevice(device) })
      }
      const authorization = req.headers.authorization
      if (typeof authorization !== 'string' || authorization.length !== 50 || !authorization.startsWith('Bearer ')
        || !timingSafeEqual(ownerHash, hash(authorization.slice(7)))) return reply(401, { error: 'owner-key' })
      if (path === '/alert-api/owner' && method === 'GET') return reply(200, { ...status(), alerts: data.alerts, devices: data.devices.map(publicDevice) })
      if (path === '/alert-api/pairs' && method === 'POST') {
        for (const [key, until] of activeCodes) if (until <= now()) activeCodes.delete(key)
        if (activeCodes.size >= 10) return reply(429, { error: 'pair-limit' })
        const code = randomCode(), expiresAt = now() + 600000
        activeCodes.set(hash(code).toString('hex'), expiresAt)
        return reply(201, { code, expiresAt })
      }
      if (path === '/alert-api/rules' && method === 'POST') {
        const input = await json(req)
        if (!input || !validTarget(input.symbol, input.target, input.withinPct)) return reply(400, { error: 'invalid-level' })
        if (!data.devices.length) return reply(409, { error: 'pair-phone-first' })
        const duplicate = data.alerts.find(row => row.status === 'armed' && row.symbol === input.symbol && row.target === input.target && row.withinPct === input.withinPct)
        if (duplicate) return reply(200, { alert: duplicate })
        if (data.alerts.length >= 100) return reply(409, { error: 'rule-limit' })
        let reference
        try { reference = (await getQuotes()).get(input.symbol) } catch { /* return a usable error on invalid or stale quotes */ }
        if (!quoteIsFresh(reference, now())) return reply(503, { error: 'market-unavailable' })
        if (reference.price === input.target) return reply(409, { error: 'already-at-level' })
        if (!data.devices.length) return reply(409, { error: 'pair-phone-first' })
        if (data.alerts.length >= 100) return reply(409, { error: 'rule-limit' })
        const concurrent = data.alerts.find(row => row.status === 'armed' && row.symbol === input.symbol && row.target === input.target && row.withinPct === input.withinPct)
        if (concurrent) return reply(200, { alert: concurrent })
        const alert = armLevelAlert(randomUUID(), input.symbol, input.target, input.withinPct, now(), reference)
        data.alerts = [alert, ...data.alerts]
        store()
        return reply(201, { alert })
      }
      if (method === 'DELETE') {
        const match = path.match(/^\/alert-api\/(rules|phones)\/([a-f0-9-]{36})$/)
        if (match) {
          if (match[1] === 'rules') {
            data.alerts = data.alerts.filter(row => row.id !== match[2])
            data.outbox = data.outbox.filter(item => item.payload.tag !== 'level-' + match[2])
          } else {
            data.devices = data.devices.filter(row => row.id !== match[2])
            data.outbox = data.outbox.filter(item => item.device !== match[2])
          }
          store()
          return reply(200, { ok: true })
        }
      }
      return reply(404, { error: 'not-found' })
    } catch (error) { return reply(error.code === 415 ? 415 : 500, { error: 'request-failed' }) }
  })
  return { server, tick }
}
