import { useState } from 'react'
import { verifyAndSaveAdminToken } from '../api'

// Asks for the server's ADMIN_TOKEN once; it is kept in this browser's localStorage.
export default function AdminTokenForm({ onUnlocked }) {
  const [token, setToken] = useState('')
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)

  const submit = async (e) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      await verifyAndSaveAdminToken(token.trim())
      onUnlocked?.()
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: '8px', width: '100%', maxWidth: '320px' }}>
      <div style={{ color: 'var(--text-muted)', fontSize: '12px' }}>
        Enter the admin token (ADMIN_TOKEN from the server's .env) to view positions and manage the broker login.
      </div>
      <input
        type="password"
        required
        autoComplete="current-password"
        placeholder="Admin token"
        value={token}
        onChange={(e) => setToken(e.target.value)}
        style={{ padding: '8px', borderRadius: '6px', border: '1px solid #cbd5e1' }}
      />
      {error && <div style={{ color: '#dc2626', fontSize: '12px' }}>{error}</div>}
      <button
        type="submit"
        disabled={busy}
        style={{ padding: '8px', background: '#0f172a', color: 'white', border: 'none', borderRadius: '6px', fontWeight: 700, cursor: busy ? 'not-allowed' : 'pointer' }}
      >
        {busy ? 'Checking...' : 'Unlock'}
      </button>
    </form>
  )
}
