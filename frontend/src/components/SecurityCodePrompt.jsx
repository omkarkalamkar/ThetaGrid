import { useEffect, useRef, useState } from 'react'
import { setSecurityPrompt, trustDevice, CodeCancelled } from '../api'

// Asks for the security code the first time this device tries an action that changes the account
export default function SecurityCodePrompt() {
  const [open, setOpen] = useState(false)
  const [code, setCode] = useState('')
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const pending = useRef(null) // { promise, resolve, reject } shared by every action waiting on the code

  useEffect(() => {
    setSecurityPrompt(() => {
      if (!pending.current) {
        let resolve, reject
        const promise = new Promise((res, rej) => { resolve = res; reject = rej })
        pending.current = { promise, resolve, reject }
        setCode('')
        setError(null)
        setOpen(true)
      }
      return pending.current.promise
    })
    return () => setSecurityPrompt(null)
  }, [])

  const finish = (ok) => {
    const p = pending.current
    pending.current = null
    setOpen(false)
    setCode('')
    if (ok) p?.resolve()
    else p?.reject(new CodeCancelled('Cancelled: security code not entered'))
  }

  const submit = async (e) => {
    e.preventDefault()
    if (!code.trim()) return
    setBusy(true)
    setError(null)
    try {
      await trustDevice(code.trim())
      finish(true)
    } catch (err) {
      setError(err.message)
      setCode('')
    } finally {
      setBusy(false)
    }
  }

  if (!open) return null
  return (
    <div className="sc-backdrop" onClick={() => !busy && finish(false)}>
      <form className="sc-card" onClick={e => e.stopPropagation()} onSubmit={submit}>
        <div className="sc-icon">🔒</div>
        <div className="sc-title">Security code</div>
        <div className="sc-sub">This action changes your account. Enter your code once; this device will be remembered.</div>
        <input
          className="sc-input"
          type="password"
          autoFocus
          autoComplete="off"
          value={code}
          onChange={e => setCode(e.target.value)}
          placeholder="Code"
        />
        {error && <div className="sc-err">{error}</div>}
        <div className="sc-row">
          <button type="button" className="pb-secondary" disabled={busy} onClick={() => finish(false)}>Cancel</button>
          <button type="submit" className="pb-primary" disabled={busy || !code.trim()}>{busy ? 'Checking…' : 'Unlock'}</button>
        </div>
      </form>
    </div>
  )
}
