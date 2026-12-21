// Single place for backend URLs and authenticated requests.

export const API_URL = import.meta.env.VITE_API_URL
  ? `${import.meta.env.VITE_API_URL}/api`
  : 'http://localhost:8000/api'

export const WS_URL = import.meta.env.VITE_WS_URL || 'ws://localhost:8000/ws'

const TOKEN_KEY = 'thetagrid_admin_token'

export const getAdminToken = () => localStorage.getItem(TOKEN_KEY) || ''
export const setAdminToken = (token) => localStorage.setItem(TOKEN_KEY, token)
export const clearAdminToken = () => localStorage.removeItem(TOKEN_KEY)

export class AuthError extends Error {}

// ── Security code: actions that change the account need a trusted device ──
const DEVICE_KEY = 'thetagrid_device_token'
export const getDeviceToken = () => localStorage.getItem(DEVICE_KEY) || ''
export const forgetDevice = () => localStorage.removeItem(DEVICE_KEY)
export class CodeCancelled extends Error {}

let askCode = null // set by <SecurityCodePrompt />: returns a promise that resolves once this device is trusted
export const setSecurityPrompt = (fn) => { askCode = fn }

function deviceLabel() {
  const ua = navigator.userAgent
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android'
    : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : 'Device'
  const app = window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone ? 'app' : 'browser'
  return `${os} ${app}`
}

/** Sends the security code; on success this device is trusted from now on. */
export async function trustDevice(code) {
  const res = await fetch(`${API_URL}/auth/device`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, label: deviceLabel() }),
  })
  const data = await res.json().catch(() => null)
  if (!res.ok) {
    throw new Error(data?.detail === 'security_code_not_set'
      ? 'No security code is set on the server yet.'
      : data?.detail || `Server error (${res.status})`)
  }
  localStorage.setItem(DEVICE_KEY, data.token)
  return data
}

export async function deviceStatus() {
  const res = await fetch(`${API_URL}/auth/device`, { headers: { 'X-Device-Token': getDeviceToken() } })
  return res.json()
}

/**
 * fetch() for endpoints that need the admin token (broker login/logout, positions).
 * A 401 clears the stored token and throws AuthError so the UI can ask again.
 */
export async function adminFetch(path, options = {}, retried = false) {
  const res = await fetch(`${API_URL}${path}`, {
    ...options,
    headers: {
      ...(options.headers || {}),
      'X-Admin-Token': getAdminToken(),
      'X-Device-Token': getDeviceToken(),
    },
  })
  if (res.status === 401) {
    clearAdminToken()
    throw new AuthError('Admin token is missing or wrong')
  }
  let data = null
  try {
    data = await res.json()
  } catch {
    data = null
  }
  if (res.status === 403 && data?.detail === 'owner_only') {
    throw new Error('Placing orders needs Pro with your own Angel One connected.')
  }
  if (res.status === 403 && data?.detail === 'security_code_not_set') {
    throw new Error('Locked: no security code is set on the server yet (ACTION_CODE).')
  }
  if (res.status === 403 && data?.detail === 'security_code_required') {
    forgetDevice()
    if (!retried && askCode) {
      await askCode() // throws CodeCancelled if closed
      return adminFetch(path, options, true)
    }
    throw new Error('Security code needed for this action')
  }
  if (!res.ok) {
    throw new Error(data?.detail || `Request failed (${res.status})`)
  }
  return data
}

/** Checks a token against the backend; stores it only if it is accepted. */
export async function verifyAndSaveAdminToken(token) {
  const res = await fetch(`${API_URL}/auth/check`, { headers: { 'X-Admin-Token': token } })
  if (res.ok) {
    setAdminToken(token)
    return true
  }
  const data = await res.json().catch(() => null)
  throw new Error(res.status === 401 ? 'Wrong admin token' : data?.detail || `Server error (${res.status})`)
}
