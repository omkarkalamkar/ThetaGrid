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
  const [f, setF] = useState({ name: '', email: '', phone: '', password: '' })
  const [err, setErr] = useState(null)
  const [busy, setBusy] = useState(false)
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value })
  const submit = async (e) => {
    e.preventDefault()
    setErr(null)
    setBusy(true)
    try {
      onDone(signup ? await account.signup(f) : await account.login(f.email, f.password))
    } catch (e2) {
      setErr(e2.message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal title={signup ? 'Create account' : 'Log in'} onClose={onClose}>
      <div className="s-logo center"><span>θ</span>ThetaGrid</div>
      <h3 className="s-m-title">{signup ? 'Create your account' : 'Welcome back'}</h3>
      <p className="s-m-sub">{pending ? `Next: pay for ${pending.label}.` : signup ? 'Takes 30 seconds. Pick a plan right after.' : 'Log in to open your dashboard.'}</p>
      <form onSubmit={submit} className="s-form">
        {signup && <label>Full name<input required autoComplete="name" value={f.name} onChange={set('name')} /></label>}
        <label>Email<input required type="email" autoComplete="email" value={f.email} onChange={set('email')} /></label>
        {signup && <label>Mobile (for payment receipts)<input type="tel" autoComplete="tel" inputMode="tel" value={f.phone} onChange={set('phone')} placeholder="+91" /></label>}
        <label>Password<input required type="password" minLength={signup ? 8 : 1} autoComplete={signup ? 'new-password' : 'current-password'} value={f.password} onChange={set('password')} />
          {signup && <small>At least 8 characters.</small>}
        </label>
        {err && <div className="s-err">{err}</div>}
        <button className="s-btn primary block" disabled={busy}>{busy ? 'Please wait…' : signup ? 'Create account' : 'Log in'}</button>
      </form>
      <div className="s-m-switch">
        {signup ? <>Already have an account? <a href="#login" onClick={(e) => { e.preventDefault(); onMode('login') }}>Log in</a></>
          : <>New here? <a href="#signup" onClick={(e) => { e.preventDefault(); onMode('signup') }}>Create an account</a></>}
      </div>
      {signup && <p className="s-m-fine">By creating an account you agree to the <a href="/terms/">Terms</a> and <a href="/privacy/">Privacy policy</a>.</p>}
    </Modal>
  )
}

export function AccountModal({ onClose, onUser, onLogout, onBuy, plans }) {
  const [me, setMe] = useState(null)
  const [err, setErr] = useState(null)
  const [pw, setPw] = useState(null) // {old, nw, msg}
  const [owner, setOwner] = useState(null) // {code, msg, busy}

  const load = () => account.me().then(d => { setMe(d); onUser(d.user) }).catch(e => setErr(e.message))
  useEffect(() => { load() }, []) // eslint-disable-line react-hooks/exhaustive-deps

  if (err) return <Modal title="Account" onClose={onClose}><p className="s-err">{err}</p><a className="s-btn primary block" href="#login">Log in</a></Modal>
  if (!me) return <Modal title="Account" onClose={onClose}><p className="s-m-sub">Loading…</p></Modal>
  const u = me.user
  const tierName = u.owner ? 'Owner' : u.tier === 'pro' ? 'Pro' : u.tier === 'basic' ? 'Basic' : 'No active plan'
  const renew = plans.filter(p => p.available)

  const changePw = async (e) => {
    e.preventDefault()
    try { await account.password(pw.old, pw.nw); setPw({ old: '', nw: '', msg: 'Password changed.' }) } catch (e2) { setPw({ ...pw, msg: e2.message }) }
  }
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
        {!pw ? <button className="s-link" onClick={() => setPw({ old: '', nw: '' })}>Change password</button> : (
          <form className="s-form tight" onSubmit={changePw}>
            <input type="password" placeholder="Current password" autoComplete="current-password" value={pw.old} onChange={e => setPw({ ...pw, old: e.target.value })} required />
            <input type="password" placeholder="New password (8+ chars)" autoComplete="new-password" minLength={8} value={pw.nw} onChange={e => setPw({ ...pw, nw: e.target.value })} required />
            <button className="s-btn ghost sm">Save</button>
            {pw.msg && <div className="s-m-sub">{pw.msg}</div>}
          </form>
        )}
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
