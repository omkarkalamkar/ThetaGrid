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

/**
 * fetch() for endpoints that need the admin token (broker login/logout, positions).
 * A 401 clears the stored token and throws AuthError so the UI can ask again.
 */
export async function adminFetch(path, options = {}) {
  const res = await fetch(`${API_URL}${path}`, {
    ...options,
    headers: {
      ...(options.headers || {}),
      'X-Admin-Token': getAdminToken(),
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
