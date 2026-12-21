// Customer login: session token in localStorage, sent as X-Session on every API call.
import { API_URL, WS_URL } from './api'

const KEY = 'thetagrid_session'

export const getSession = () => localStorage.getItem(KEY) || ''
export const setSession = (t) => localStorage.setItem(KEY, t)
export const clearSession = () => localStorage.removeItem(KEY)

export const wsUrl = () => `${WS_URL}${WS_URL.includes('?') ? '&' : '?'}session=${encodeURIComponent(getSession())}`

/** Where the sales site lives: '/' in production, the dev server root locally. */
export const SITE = '/'
export const APP = '/app/'

export function goLogin(reason = 'login') {
  window.location.href = `${SITE}#${reason === 'plan' ? 'pricing' : 'login'}`
}

let installed = false
/**
 * Adds X-Session to every request to our API (fetch calls stay unchanged in the components).
 * In the dashboard, a 401 login_required or 402 plan_required sends the user to the site.
 */
export function installSessionFetch({ redirect = false } = {}) {
  if (installed) return
  installed = true
  const orig = window.fetch.bind(window)
  window.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input?.url || ''
    if (!url.startsWith(API_URL) || !getSession()) return orig(input, init)
    const headers = new Headers(init.headers || (typeof input !== 'string' ? input.headers : undefined) || {})
    headers.set('X-Session', getSession())
    const res = await orig(input, { ...init, headers })
    if (redirect && (res.status === 401 || res.status === 402)) {
      const body = await res.clone().json().catch(() => null)
      if (body?.detail === 'login_required') { clearSession(); goLogin('login') }
      if (body?.detail === 'plan_required') goLogin('plan')
    }
    return res
  }
}

async function call(path, { method = 'GET', body } = {}) {
  const res = await fetch(`${API_URL}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(getSession() ? { 'X-Session': getSession() } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const data = await res.json().catch(() => null)
  if (!res.ok) {
    const err = new Error(typeof data?.detail === 'string' ? friendly(data.detail) : `Request failed (${res.status})`)
    err.status = res.status
    throw err
  }
  return data
}

function friendly(d) {
  return {
    login_required: 'Please log in again.',
    plan_required: 'Your plan is not active.',
    owner_only: 'Only the owner account can do this.',
    security_code_not_set: 'No security code is set on the server.',
  }[d] || d
}

export const account = {
  me: () => call('/account/me'),
  plans: () => call('/billing/plans'),
  async signup(form) { const d = await call('/account/signup', { method: 'POST', body: form }); setSession(d.token); return d.user },
  async login(email, password) { const d = await call('/account/login', { method: 'POST', body: { email, password } }); setSession(d.token); return d.user },
  otpSend: (email) => call('/account/otp/send', { method: 'POST', body: { email } }),
  async otpVerify(f) { const d = await call('/account/otp/verify', { method: 'POST', body: f }); setSession(d.token); return d.user },
  async logout(everywhere = false) { try { await call('/account/logout', { method: 'POST', body: { everywhere } }) } finally { clearSession() } },
  password: (old, nw) => call('/account/password', { method: 'POST', body: { old, new: nw } }),
  claimOwner: (code) => call('/account/claim-owner', { method: 'POST', body: { code } }),
  order: (plan) => call('/billing/order', { method: 'POST', body: { plan } }),
  verify: (resp) => call('/billing/verify', { method: 'POST', body: resp }),
  users: () => call('/admin/users'),
}

let rzpLoading = null
function loadRazorpay() {
  if (window.Razorpay) return Promise.resolve()
  rzpLoading = rzpLoading || new Promise((resolve, reject) => {
    const s = document.createElement('script')
    s.src = 'https://checkout.razorpay.com/v1/checkout.js'
    s.onload = resolve
    s.onerror = () => { rzpLoading = null; reject(new Error('Could not load Razorpay. Check your internet.')) }
    document.head.appendChild(s)
  })
  return rzpLoading
}

/** Opens Razorpay Checkout for a plan; resolves with the updated user once the payment is verified. */
export async function buyPlan(planId) {
  const [o] = await Promise.all([account.order(planId), loadRazorpay()])
  return new Promise((resolve, reject) => {
    const rzp = new window.Razorpay({
      key: o.key_id,
      order_id: o.order_id,
      amount: o.amount,
      currency: o.currency,
      name: 'ThetaGrid',
      description: o.label,
      prefill: { name: o.name, email: o.email, contact: o.phone },
      theme: { color: '#2563eb' },
      handler: async (resp) => {
        try { resolve((await account.verify(resp)).user) } catch (e) { reject(e) }
      },
      modal: { ondismiss: () => reject(Object.assign(new Error('Payment cancelled'), { cancelled: true })) },
    })
    rzp.on('payment.failed', (r) => reject(new Error(r?.error?.description || 'Payment failed')))
    rzp.open()
  })
}
