// Phone notifications through web push. On iPhone this works only when the app is
// opened from the home screen (Share → Add to Home Screen), iOS 16.4 or later.
import { adminFetch } from './api'

export const PUSH_KINDS = ['pcr', 'straddle', 'level', 'closing', 'pnl', 'doctor']

export const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent)
export const isStandalone = () => window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true

export function pushSupport() {
  if (!('serviceWorker' in navigator)) return 'unsupported'
  if (!('PushManager' in window) || !('Notification' in window)) return isIOS() && !isStandalone() ? 'ios-home' : 'unsupported'
  if (Notification.permission === 'denied') return 'denied'
  return 'ok'
}

export function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return
  navigator.serviceWorker.register('/sw.js').catch(e => console.warn('[ThetaGrid] Service worker:', e))
}

const b64ToBytes = (s) => {
  const pad = '='.repeat((4 - (s.length % 4)) % 4)
  const raw = atob((s + pad).replace(/-/g, '+').replace(/_/g, '/'))
  return Uint8Array.from(raw, c => c.charCodeAt(0))
}

const kindsFrom = (prefs) => Object.fromEntries(PUSH_KINDS.map(k => [k, prefs.enabled !== false && prefs[k] !== false]))

export async function currentSubscription() {
  if (pushSupport() !== 'ok') return null
  const reg = await navigator.serviceWorker.getRegistration()
  return reg ? reg.pushManager.getSubscription() : null
}

export async function enablePush(prefs) {
  const perm = await Notification.requestPermission()
  if (perm !== 'granted') throw new Error(perm === 'denied' ? 'Notifications are blocked. Allow them in settings.' : 'Permission not given')
  const reg = await navigator.serviceWorker.register('/sw.js')
  await navigator.serviceWorker.ready
  const { public_key } = await adminFetch('/push/key')
  let sub = await reg.pushManager.getSubscription()
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(public_key) })
  await syncPush(prefs, sub)
  return sub
}

export async function syncPush(prefs, sub) {
  sub = sub || await currentSubscription()
  if (!sub) return
  await adminFetch('/push/subscribe', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ subscription: sub.toJSON(), prefs: kindsFrom(prefs) }),
  })
}

export async function disablePush() {
  const sub = await currentSubscription()
  if (!sub) return
  try {
    await adminFetch('/push/unsubscribe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ endpoint: sub.endpoint }) })
  } finally {
    await sub.unsubscribe()
  }
}

export async function testPush() {
  const sub = await currentSubscription()
  if (!sub) throw new Error('Not subscribed')
  await adminFetch('/push/test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ endpoint: sub.endpoint }) })
}
