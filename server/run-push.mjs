import { resolve } from 'node:path'
import { createPushMonitor } from './push-monitor.mjs'

const {
  PUSH_OWNER_KEY, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT,
  PUSH_ORIGINS = '', PUSH_STATE = 'data/push-monitor.json', PORT = '8080', HOST = '127.0.0.1',
} = process.env
const origins = PUSH_ORIGINS.split(',').map(origin => origin.trim()).filter(Boolean)
if (!origins.length || origins.some(origin => {
  try { const url = new URL(origin); return url.origin !== origin || !(url.protocol === 'https:' || url.hostname === 'localhost' || url.hostname === '127.0.0.1') }
  catch { return true }
})) throw Error('Set PUSH_ORIGINS to the exact HTTPS site origin (HTTP only on localhost)')
const { server, tick } = createPushMonitor({
  file: resolve(PUSH_STATE), dist: resolve('dist'), origins, ownerKey: PUSH_OWNER_KEY,
  vapid: { publicKey: VAPID_PUBLIC_KEY, privateKey: VAPID_PRIVATE_KEY, subject: VAPID_SUBJECT },
})
server.listen(Number(PORT), HOST, () => console.log('Price alert monitor listening on port ' + PORT))
const timer = setInterval(() => void tick().catch(() => console.error('Price alert monitor tick failed')), 5000)
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
  clearInterval(timer)
  server.close()
})
