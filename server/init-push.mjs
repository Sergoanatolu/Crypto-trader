import { randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import * as webpush from 'web-push'

const [origin = 'http://localhost:8080', subject] = process.argv.slice(2)
if (new URL(origin).origin !== origin || !(origin.startsWith('https://') || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin))
  || !(subject && (/^mailto:[^\s=]+@[^\s=]+$/.test(subject) || /^https:\/\/[^\s]+$/.test(subject)))) {
  throw Error('Usage: node server/init-push.mjs <site-origin> <mailto:operator@example.org or https://operator-site>')
}
const { publicKey, privateKey } = webpush.generateVAPIDKeys()
writeFileSync('.push.env', [
  'PUSH_ORIGINS=' + origin, 'PUSH_OWNER_KEY=' + randomBytes(32).toString('base64url'),
  'VAPID_PUBLIC_KEY=' + publicKey, 'VAPID_PRIVATE_KEY=' + privateKey, 'VAPID_SUBJECT=' + subject, '',
].join('\n'), { mode: 0o600, flag: 'wx' })
console.log('.push.env created. Keep it private. Only PUSH_OWNER_KEY belongs in the PC settings, never the VAPID private key.')
