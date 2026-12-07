import { useState } from 'react'
import { adminFetch, AuthError, getAdminToken } from '../api'
import AdminTokenForm from './AdminTokenForm'

const inputStyle = { width: '100%', padding: '8px', borderRadius: '6px', border: '1px solid #cbd5e1' }
const labelStyle = { display: 'block', fontSize: '12px', fontWeight: 600, color: '#475569', marginBottom: '4px' }

const BrokerLoginModal = ({ isOpen, onClose, onConnected, adminRequired }) => {
  const [broker, setBroker] = useState('angelone')
  const [apiKey, setApiKey] = useState('')
  const [clientId, setClientId] = useState('')
  const [password, setPassword] = useState('')
  const [totpSecret, setTotpSecret] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)
  const [success, setSuccess] = useState(false)
  const [tokenSaved, setHasToken] = useState(!!getAdminToken())
  const hasToken = !adminRequired || tokenSaved

  if (!isOpen) return null

  const close = () => {
    setPassword('')
    setTotpSecret('')
    setError(null)
    setSuccess(false)
    onClose()
  }

  const handleSubmit = async (e) => {
    e.preventDefault()
    setLoading(true)
    setError(null)
    try {
      // The backend logs in to Angel One first and only saves credentials that work.
      await adminFetch('/broker/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ broker, api_key: apiKey, client_id: clientId, password, totp_secret: totpSecret }),
      })
      setSuccess(true)
      setPassword('')
      setTotpSecret('')
      onConnected?.()
      setTimeout(close, 1500)
    } catch (err) {
      if (err instanceof AuthError) setHasToken(false)
      setError(err.message || 'Failed to connect to backend.')
    } finally {
      setLoading(false)
    }
  }

  return (
    <div style={{
      position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
      backgroundColor: 'rgba(15, 23, 42, 0.7)',
      display: 'flex', justifyContent: 'center', alignItems: 'center',
      zIndex: 9999, backdropFilter: 'blur(4px)'
    }}>
      <div style={{
        background: 'white', padding: '24px', borderRadius: '12px',
        width: '400px', maxWidth: 'calc(100vw - 24px)', boxShadow: '0 20px 25px -5px rgba(0, 0, 0, 0.1)',
        display: 'flex', flexDirection: 'column', gap: '16px'
      }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid #e2e8f0', paddingBottom: '12px' }}>
          <h2 style={{ margin: 0, fontSize: '18px', color: '#0f172a' }}>Broker Login</h2>
          <button onClick={close} style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: '20px', color: '#64748b' }}>×</button>
        </div>

        {!hasToken ? (
          <AdminTokenForm onUnlocked={() => { setHasToken(true); setError(null) }} />
        ) : success ? (
          <div style={{ padding: '20px', textAlign: 'center', color: '#16a34a', fontWeight: 'bold' }}>
            Connected to Angel One. Live feed starting...
          </div>
        ) : (
          <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div>
              <label style={labelStyle}>Select Broker</label>
              <select value={broker} onChange={(e) => setBroker(e.target.value)} style={{ ...inputStyle, background: '#f8fafc' }}>
                <option value="angelone">Angel One (SmartAPI)</option>
                <option value="zerodha" disabled>Zerodha (Coming Soon)</option>
                <option value="fyers" disabled>Fyers (Coming Soon)</option>
              </select>
            </div>

            <div>
              <label style={labelStyle}>API Key</label>
              <input type="password" required value={apiKey} onChange={(e) => setApiKey(e.target.value)} style={inputStyle} />
            </div>

            <div>
              <label style={labelStyle}>Client ID</label>
              <input type="text" required value={clientId} onChange={(e) => setClientId(e.target.value)} style={inputStyle} />
            </div>

            <div>
              <label style={labelStyle}>PIN / Password</label>
              <input type="password" required value={password} onChange={(e) => setPassword(e.target.value)} style={inputStyle} />
            </div>

            <div>
              <label style={labelStyle}>TOTP Secret</label>
              <input type="password" required value={totpSecret} onChange={(e) => setTotpSecret(e.target.value)} style={inputStyle} />
            </div>

            {error && <div style={{ color: '#dc2626', fontSize: '12px', background: '#fee2e2', padding: '8px', borderRadius: '4px' }}>{error}</div>}

            <button type="submit" disabled={loading} style={{
              width: '100%', padding: '10px', marginTop: '8px',
              background: '#0f172a', color: 'white', fontWeight: 'bold',
              borderRadius: '6px', border: 'none', cursor: loading ? 'not-allowed' : 'pointer'
            }}>
              {loading ? 'Logging in to Angel One...' : 'Login & Connect'}
            </button>
          </form>
        )}
      </div>
    </div>
  )
}

export default BrokerLoginModal
