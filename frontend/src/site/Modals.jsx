import { useEffect, useState } from 'react'
import { account, APP } from '../session'
import { adminFetch, CodeCancelled, getDeviceToken } from '../api'

const inr = (v) => `₹${Number(v || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`
const dt = (s) => (s ? new Date(s).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '—')

function Modal({ title, onClose, children, wide }) {
  useEffect(() => {
    const k = (e) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', k)
    document.body.style.overflow = 'hidden'
    return () => { window.removeEventListener('keydown', k); document.body.style.overflow = '' }
  }, [onClose])
  return (
    <div className="s-modal-bg" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div className={`s-modal${wide ? ' wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
        <button className="s-x" onClick={onClose} aria-label="Close">×</button>
        {children}
      </div>
    </div>
  )
}

export function AuthModal({ mode, pending, onMode, onClose, onDone }) {
  const signup = mode === 'signup'
  const [usePw, setUsePw] = useState(false) // older accounts made with a password
  const [step, setStep] = useState('email') // email → code
  const [isNew, setIsNew] = useState(false)
  const [f, setF] = useState({ name: '', email: '', phone: '', code: '', password: '' })
  const [err, setErr] = useState(null)
  const [busy, setBusy] = useState(false)
  const [wait, setWait] = useState(0)
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value })
  useEffect(() => {
    if (wait <= 0) return
    const t = setTimeout(() => setWait(wait - 1), 1000)
    return () => clearTimeout(t)
  }, [wait])

  const run = async (fn) => {
    setErr(null)
    setBusy(true)
    try { await fn() } catch (e2) { setErr(e2.message) } finally { setBusy(false) }
  }
  const send = (e) => {
    e?.preventDefault()
    run(async () => {
      const d = await account.otpSend(f.email)
      setIsNew(d.new)
      setStep('code')
      setF((x) => ({ ...x, code: '' }))
      setWait(60)
    })
  }
  const verify = (e) => {
    e.preventDefault()
    run(async () => onDone(await account.otpVerify({ email: f.email, code: f.code, name: f.name, phone: f.phone })))
  }
  const pwLogin = (e) => {
    e.preventDefault()
    run(async () => onDone(await account.login(f.email, f.password)))
  }

  const title = step === 'code' ? 'Check your email' : signup ? 'Create your account' : 'Log in or sign up'
  const sub = step === 'code' ? <>We sent a 6-digit code to <b>{f.email}</b>.</>
    : pending ? `Next: pay for ${pending.label}.` : 'Enter your email. We will send you a login code, no password needed.'

  return (
    <Modal title="Log in" onClose={onClose}>
      <div className="s-logo center"><span>θ</span>ThetaGrid</div>
      <h3 className="s-m-title">{usePw ? 'Log in with password' : title}</h3>
      <p className="s-m-sub">{usePw ? 'For accounts made with a password.' : sub}</p>

      {usePw ? (
        <form onSubmit={pwLogin} className="s-form">
          <label>Email<input required type="email" autoComplete="email" value={f.email} onChange={set('email')} /></label>
          <label>Password<input required type="password" autoComplete="current-password" value={f.password} onChange={set('password')} /></label>
          {err && <div className="s-err">{err}</div>}
          <button className="s-btn primary block" disabled={busy}>{busy ? 'Please wait…' : 'Log in'}</button>
        </form>
      ) : step === 'email' ? (
        <form onSubmit={send} className="s-form">
          <label>Email<input required type="email" autoComplete="email" inputMode="email" autoFocus value={f.email} onChange={set('email')} placeholder="you@example.com" /></label>
          {err && <div className="s-err">{err}</div>}
          <button className="s-btn primary block" disabled={busy}>{busy ? 'Sending…' : 'Send login code'}</button>
        </form>
      ) : (
        <form onSubmit={verify} className="s-form">
          <label>Login code<input className="s-otp" required autoFocus inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6}
            value={f.code} onChange={(e) => setF({ ...f, code: e.target.value.replace(/\D/g, '').slice(0, 6) })} placeholder="••••••" /></label>
          {isNew && <>
            <label>Full name<input required autoComplete="name" value={f.name} onChange={set('name')} /></label>
            <label>Mobile (for payment receipts)<input type="tel" autoComplete="tel" inputMode="tel" value={f.phone} onChange={set('phone')} placeholder="+91" /></label>
          </>}
          {err && <div className="s-err">{err}</div>}
          <button className="s-btn primary block" disabled={busy || f.code.length !== 6}>{busy ? 'Checking…' : isNew ? 'Create account' : 'Log in'}</button>
          <div className="s-otp-row">
            <a href="#login" onClick={(e) => { e.preventDefault(); setStep('email'); setErr(null) }}>Change email</a>
            {wait > 0 ? <span>Resend in {wait}s</span> : <a href="#login" onClick={(e) => { e.preventDefault(); send() }}>Resend code</a>}
          </div>
          <small className="s-m-fine">Not in your inbox? Check Spam or Promotions.</small>
        </form>
      )}

      <div className="s-m-switch">
        {usePw ? <a href="#login" onClick={(e) => { e.preventDefault(); setUsePw(false); setErr(null) }}>Log in with an email code instead</a>
          : step === 'email' && <a href="#login" className="muted" onClick={(e) => { e.preventDefault(); setUsePw(true); setErr(null); onMode('login') }}>Have a password? Log in with it</a>}
      </div>
      {!usePw && <p className="s-m-fine">By continuing you agree to the <a href="/terms/">Terms</a> and <a href="/privacy/">Privacy policy</a>.</p>}
    </Modal>
  )
}

export function AccountModal({ onClose, onUser, onLogout, onBuy, plans }) {
  const [me, setMe] = useState(null)
  const [err, setErr] = useState(null)
  const [owner, setOwner] = useState(null) // {code, msg, busy}

  const load = () => account.me().then(d => { setMe(d); onUser(d.user) }).catch(e => setErr(e.message))
  useEffect(() => { load() }, []) // eslint-disable-line react-hooks/exhaustive-deps

  if (err) return <Modal title="Account" onClose={onClose}><p className="s-err">{err}</p><a className="s-btn primary block" href="#login">Log in</a></Modal>
  if (!me) return <Modal title="Account" onClose={onClose}><p className="s-m-sub">Loading…</p></Modal>
  const u = me.user
  const tierName = u.owner ? 'Owner' : u.tier === 'pro' ? 'Pro' : u.tier === 'basic' ? 'Basic' : 'No active plan'
  const renew = plans.filter(p => p.available)

  const claim = async (e) => {
    e.preventDefault()
    setOwner({ ...owner, busy: true, msg: null })
    try {
      const d = await account.claimOwner(owner.code)
      if (d.device_token) localStorage.setItem('thetagrid_device_token', d.device_token)
      setOwner(null)
      load()
    } catch (e2) { setOwner({ ...owner, busy: false, msg: e2.message }) }
  }

  return (
    <Modal title="Account" onClose={onClose}>
      <div className="s-acct-head">
        <div className="s-av">{(u.name || u.email)[0].toUpperCase()}</div>
        <div><b>{u.name}</b><span>{u.email}</span></div>
      </div>
      <div className={`s-plan-box ${u.active ? 'on' : 'off'}`}>
        <div><small>Plan</small><b>{tierName}</b></div>
        {!u.owner && <div><small>{u.active ? 'Valid till' : 'Expired'}</small><b>{dt(u.plan_until)}</b></div>}
        {!u.owner && u.active && <div><small>Days left</small><b>{u.days_left}</b></div>}
      </div>
      {u.active && <a className="s-btn primary block" href={APP}>Open dashboard</a>}
      {!u.owner && renew.length > 0 && (
        <div className="s-renew">
          <small>{u.active ? 'Extend or upgrade' : 'Choose a plan'}</small>
          <div>{renew.map(p => <button key={p.id} className="s-btn ghost sm" onClick={() => onBuy(p)}>{p.label} · {inr(p.amount)}</button>)}</div>
        </div>
      )}
      {u.owner && <a className="s-btn ghost block" href="#admin">Users & revenue</a>}

      {me.payments.length > 0 && (
        <div className="s-pay-list">
          <small>Payments</small>
          {me.payments.map(p => <div key={p.order_id}><span>{p.plan}</span><span>{dt(p.paid_at)}</span><b>{inr(p.amount)}</b></div>)}
        </div>
      )}

      <div className="s-acct-actions">
        <button className="s-link" onClick={() => account.logout().then(onLogout)}>Log out</button>
        <button className="s-link" onClick={() => account.logout(true).then(onLogout)}>Log out on all devices</button>
        {!u.owner && (!owner ? <button className="s-link muted" onClick={() => setOwner({ code: '' })}>I own this ThetaGrid</button> : (
          <form className="s-form tight" onSubmit={claim}>
            <input type="password" placeholder="Security code" value={owner.code} onChange={e => setOwner({ ...owner, code: e.target.value })} required autoComplete="off" />
            <button className="s-btn ghost sm" disabled={owner.busy}>Make this the owner account</button>
            {owner.msg && <div className="s-err">{owner.msg}</div>}
          </form>
        ))}
      </div>
    </Modal>
  )
}

export function AdminModal({ onClose }) {
  const [d, setD] = useState(null)
  const [err, setErr] = useState(null)
  const [q, setQ] = useState('')
  const load = () => account.users().then(setD).catch(e => setErr(e.message))
  useEffect(() => { load() }, [])
  const grant = async (u, tier, days) => {
    if (tier === 'none' && !window.confirm(`Remove the plan of ${u.email}?`)) return
    try {
      await adminFetch('/admin/grant', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ user_id: u.id, tier, days }) })
      load()
    } catch (e) { if (!(e instanceof CodeCancelled)) alert(e.message) }
  }
  const users = (d?.users || []).filter(u => !q || `${u.email} ${u.name} ${u.phone}`.toLowerCase().includes(q.toLowerCase()))
  return (
    <Modal title="Users" onClose={onClose} wide>
      <h3 className="s-m-title left">Users & revenue</h3>
      {err && <div className="s-err">{err}</div>}
      {d && (
        <>
          <div className="s-plan-box on">
            <div><small>Accounts</small><b>{d.count}</b></div>
            <div><small>Active paid</small><b>{d.active}</b></div>
            <div><small>Revenue</small><b>{inr(d.revenue)}</b></div>
          </div>
          <input className="s-search" placeholder="Search email, name, phone" value={q} onChange={e => setQ(e.target.value)} />
          {!getDeviceToken() && <p className="s-m-fine">Changing a plan asks for your security code once on this device.</p>}
          <div className="s-table">
            <div className="s-tr th"><span>User</span><span>Plan</span><span>Paid</span><span>Set plan</span></div>
            {users.map(u => (
              <div className="s-tr" key={u.id}>
                <span><b>{u.name || '—'}</b><small>{u.email}{u.phone ? ` · ${u.phone}` : ''}</small></span>
                <span>{u.owner ? 'Owner' : u.active ? `${u.tier} · ${u.days_left}d` : <i>none</i>}</span>
                <span>{inr(u.paid_total)}</span>
                <span className="s-grant">
                  {!u.owner && <>
                    <button onClick={() => grant(u, 'basic', 30)}>+30d Basic</button>
                    <button onClick={() => grant(u, 'pro', 30)}>+30d Pro</button>
                    {u.active && <button className="rm" onClick={() => grant(u, 'none', 0)}>Remove</button>}
                  </>}
                </span>
              </div>
            ))}
          </div>
        </>
      )}
    </Modal>
  )
}
