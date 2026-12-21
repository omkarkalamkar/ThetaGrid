import { useCallback, useEffect, useRef, useState } from 'react'
import { account, buyPlan, getSession, APP } from '../session'
import { BUSINESS } from './business'
import { AccountModal, AdminModal, AuthModal } from './Modals'

const FALLBACK_PLANS = [
  { id: 'basic_m', tier: 'basic', days: 30, amount: 999, label: 'Basic · 1 month', available: true },
  { id: 'pro_m', tier: 'pro', days: 30, amount: 2499, label: 'Pro · 1 month', available: false },
  { id: 'pro_y', tier: 'pro', days: 365, amount: 19999, label: 'Pro · 1 year', available: false },
]
const inr = (v) => `₹${Number(v).toLocaleString('en-IN')}`

const I = {
  oi: <path d="M4 20V10M10 20V4M16 20v-7M22 20H2" />,
  levels: <><path d="M3 6h18M3 12h18M3 18h18" /><circle cx="8" cy="6" r="2" /><circle cx="15" cy="12" r="2" /><circle cx="10" cy="18" r="2" /></>,
  decay: <path d="M3 4c4 0 5 9 9 9s5 7 9 7M3 20h18" />,
  build: <><rect x="3" y="3" width="18" height="18" rx="3" /><path d="M12 8v8M8 12h8" /></>,
  trend: <path d="M3 17l6-6 4 4 8-8M15 7h6v6" />,
  bell: <><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" /><path d="M13.7 21a2 2 0 0 1-3.4 0" /></>,
  shield: <path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z" />,
  phone: <><rect x="7" y="2" width="10" height="20" rx="2" /><path d="M11 18h2" /></>,
  pos: <><path d="M3 3v18h18" /><path d="M7 15l4-4 3 3 5-6" /></>,
  check: <path d="M5 12l5 5L20 7" />,
  play: <path d="M8 5v14l11-7z" fill="currentColor" stroke="none" />,
}
const Icon = ({ d, size = 22 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">{d}</svg>
)

const FEATURES = [
  [I.oi, 'OI buildup & writers', 'Call writers vs put writers strike by strike, with a clear bullish / bearish verdict and the walls they defend.'],
  [I.levels, 'Key levels at a glance', 'ATM, IV, expected move and 1σ range, PCR, max pain, OI support and resistance for NIFTY and SENSEX.'],
  [I.decay, 'Straddle decay, live', 'ATM straddle premium with VWAP through the day: see theta working (or not) before you add.'],
  [I.build, 'Smart position builder', 'Credit spreads placed behind OI walls and outside the expected move, with max profit, max loss, margin, ROI and POP.'],
  [I.trend, 'Trend: Supertrend, EMA, RSI', '5-min and 15-min candles from the broker feed with Supertrend, EMA 20/50 and RSI, updating every second.'],
  [I.bell, 'Seller alerts', 'GIFT Nifty gap alarm before the open, event countdown (RBI, FOMC, CPI), writers fleeing a wall, trend flips, 3:20 review.'],
  [I.pos, 'Your positions (Pro)', 'Connect your own Angel One: live P&L and MTM curve, profit target / stop-loss with auto exit, one-tap exit all.'],
  [I.phone, 'Phone-first app', 'Install it on your home screen like an app. Every screen is built for one-hand use during market hours.'],
]

const FAQ = [
  ['Is this investment advice or a tips service?', 'No. ThetaGrid is an analytics tool. It shows market data and calculations (OI, levels, Greeks, spreads) so you can make your own decisions. We do not give buy/sell recommendations or manage money, and we are not registered with SEBI as an investment adviser or research analyst.'],
  ['Do I need an Angel One account?', 'Not for Basic: the market data comes from our feed. Pro lets you connect your own Angel One account to see your positions, P&L and use auto exit.'],
  ['How do I log in after paying?', 'Enter your email and type the 6-digit code we send you (no password needed), pay with UPI, card or net banking through Razorpay, and the dashboard opens right away. Log in from any phone or computer with the same email.'],
  ['Which devices does it work on?', 'Any modern browser on Android, iPhone, Mac or Windows. On the phone, use "Add to Home Screen" to open it like an app.'],
  ['Can I cancel?', 'Plans are prepaid for 1 month or 1 year and do not renew on their own, so there is nothing to cancel. See the refund policy for details.'],
  ['Is the data real-time?', 'Prices and OI stream live from the exchange feed through the broker API during market hours (09:15 to 15:30 IST).'],
]

function useReveal() {
  useEffect(() => {
    const els = document.querySelectorAll('.rv')
    const io = new IntersectionObserver((entries) => {
      entries.forEach(e => { if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target) } })
    }, { threshold: 0.15 })
    els.forEach(el => io.observe(el))
    return () => io.disconnect()
  }, [])
}

function useHash() {
  const [hash, setHash] = useState(() => window.location.hash.slice(1))
  useEffect(() => {
    const on = () => setHash(window.location.hash.slice(1))
    window.addEventListener('hashchange', on)
    return () => window.removeEventListener('hashchange', on)
  }, [])
  const go = useCallback((h) => {
    if (!h) history.replaceState(null, '', window.location.pathname)
    else window.location.hash = h
    setHash(h || '')
  }, [])
  return [hash, go]
}

function DemoVideo() {
  const ref = useRef(null)
  const wrap = useRef(null)
  const [playing, setPlaying] = useState(false)
  useEffect(() => {
    const el = wrap.current
    const onScroll = () => {
      const r = el.getBoundingClientRect()
      const vh = window.innerHeight
      const k = Math.max(0, Math.min(1, (vh - r.top) / (vh * 0.8)))
      el.style.setProperty('--z', String(0.86 + 0.14 * k))
    }
    onScroll()
    window.addEventListener('scroll', onScroll, { passive: true })
    const io = new IntersectionObserver(([e]) => {
      const v = ref.current
      if (!v) return
      if (e.isIntersecting) v.play().catch(() => {})
      else v.pause()
    }, { threshold: 0.35 })
    io.observe(el)
    return () => { window.removeEventListener('scroll', onScroll); io.disconnect() }
  }, [])
  const withSound = () => {
    const v = ref.current
    v.currentTime = 0
    v.muted = false
    v.controls = true
    v.play()
    setPlaying(true)
  }
  return (
    <div className="s-video" ref={wrap}>
      <video ref={ref} src="/media/demo.mp4" poster="/media/poster.jpg" muted loop playsInline preload="metadata" />
      {!playing && (
        <button className="s-play" onClick={withSound} aria-label="Play the demo from the start">
          <Icon d={I.play} size={30} />
          <span>Watch from the start</span>
        </button>
      )}
    </div>
  )
}

const CHAPTERS = [
  { t: 0, title: 'Live P&L', text: 'Day P&L, MTM curve and profit captured, refreshing every few seconds.' },
  { t: 5.8, title: 'Position Doctor', text: 'Hold, book or act on every leg, with target and stop-loss auto exit.' },
  { t: 8.7, title: 'Trend & key levels', text: 'Supertrend, EMA and RSI, then ATM, straddle, IV, expected move and range.' },
  { t: 13.4, title: 'Straddle decay & PCR', text: 'ATM straddle against its VWAP, and the PCR line through the day.' },
  { t: 15.6, title: 'OI buildup', text: 'Call writers vs put writers, strike by strike, and where the walls are.' },
  { t: 17.6, title: 'Smart spreads', text: 'Credit spreads at OI walls with max profit, max loss, margin and POP.' },
  { t: 22.5, title: 'Event calendar', text: 'High-impact events and market holidays for the next 7 days.' },
]

function PhoneDemo() {
  const ref = useRef(null)
  const wrap = useRef(null)
  const [at, setAt] = useState(0)
  const [view, setView] = useState('phone')
  useEffect(() => {
    if (view !== 'phone') return
    const el = wrap.current
    const onScroll = () => {
      const r = el.getBoundingClientRect()
      const vh = window.innerHeight
      const k = Math.max(0, Math.min(1, (vh - r.top) / (vh * 0.9)))
      el.style.setProperty('--k', String(k))
    }
    onScroll()
    window.addEventListener('scroll', onScroll, { passive: true })
    const io = new IntersectionObserver(([e]) => {
      const v = ref.current
      if (!v) return
      if (e.isIntersecting) v.play().catch(() => {})
      else v.pause()
    }, { threshold: 0.3 })
    io.observe(el)
    let raf
    const tick = () => { if (ref.current) setAt(ref.current.currentTime); raf = requestAnimationFrame(tick) }
    raf = requestAnimationFrame(tick)
    return () => { window.removeEventListener('scroll', onScroll); io.disconnect(); cancelAnimationFrame(raf) }
  }, [view])
  const dur = 26.9 // demo-mobile.mp4 length
  let idx = 0
  CHAPTERS.forEach((c, i) => { if (at >= c.t) idx = i })
  const end = CHAPTERS[idx + 1]?.t ?? dur
  const prog = Math.max(0, Math.min(1, (at - CHAPTERS[idx].t) / (end - CHAPTERS[idx].t)))
  const list = useRef(null)
  useEffect(() => {
    const ol = list.current
    const li = ol?.children[idx]
    if (!ol || !li || ol.scrollWidth <= ol.clientWidth) return
    ol.scrollTo({ left: li.offsetLeft - (ol.clientWidth - li.offsetWidth) / 2, behavior: 'smooth' })
  }, [idx])
  const seek = (c) => { const v = ref.current; if (!v) return; v.currentTime = c.t + 0.05; v.play().catch(() => {}) }
  return (
    <>
      <div className="s-seg" role="tablist" aria-label="Demo view">
        <button role="tab" aria-selected={view === 'phone'} className={view === 'phone' ? 'on' : ''} onClick={() => setView('phone')}>Phone</button>
        <button role="tab" aria-selected={view === 'desktop'} className={view === 'desktop' ? 'on' : ''} onClick={() => setView('desktop')}>Desktop</button>
      </div>
      {view === 'desktop' ? <DemoVideo /> : (
        <div className="s-pdemo" ref={wrap}>
          <ol className="s-chap" ref={list}>
            {CHAPTERS.map((c, i) => (
              <li key={c.title} className={i === idx ? 'on' : i < idx ? 'done' : ''}>
                <button onClick={() => seek(c)}>
                  <span className="s-chap-n">{String(i + 1).padStart(2, '0')}</span>
                  <span className="s-chap-b"><b>{c.title}</b><span>{c.text}</span></span>
                </button>
                <i style={{ transform: `scaleX(${i === idx ? prog : i < idx ? 1 : 0})` }} />
              </li>
            ))}
          </ol>
          <div className="s-phone-stage">
            <div className="s-phone-glow" />
            <div className="s-phone">
              <div className="s-screen">
                <div className="s-status"><b>9:41</b><span className="s-island" /><span className="s-sig"><i /><i /><i /><i /><em /></span></div>
                <video ref={ref} src="/media/demo-mobile.mp4" poster="/media/poster-mobile.jpg" muted loop playsInline preload="metadata" />
              </div>
            </div>
            <div className="s-phone-tag">Sample positions · real app</div>
          </div>
        </div>
      )}
    </>
  )
}

function PriceCard({ plan, featured, busy, onBuy, perMonth, save, items, cta }) {
  return (
    <div className={`s-price rv${featured ? ' featured' : ''}`}>
      {featured && <div className="s-ribbon">Most popular</div>}
      {save && <div className="s-save">{save}</div>}
      <div className="s-price-name">{plan.tier === 'pro' ? 'Pro' : 'Basic'}{plan.days > 300 ? ' · Yearly' : ''}</div>
      <div className="s-price-amt">{inr(plan.amount)}<span>/{plan.days > 300 ? 'year' : 'month'}</span></div>
      <div className="s-price-pm">{perMonth}</div>
      <ul>{items.map(t => <li key={t}><Icon d={I.check} size={16} />{t}</li>)}</ul>
      <button className={`s-btn ${featured ? 'primary' : 'ghost'} block`} disabled={!plan.available || busy} onClick={() => onBuy(plan)}>
        {!plan.available ? 'Coming soon' : busy ? 'Opening payment…' : cta}
      </button>
    </div>
  )
}

export default function Site() {
  useReveal()
  const [hash, go] = useHash()
  const [user, setUser] = useState(null)
  const [plans, setPlans] = useState(FALLBACK_PLANS)
  const [payReady, setPayReady] = useState(true)
  const [pending, setPending] = useState(null) // plan to buy right after login/signup
  const [busy, setBusy] = useState(null)
  const [notice, setNotice] = useState(null)
  const [scrolled, setScrolled] = useState(false)

  useEffect(() => {
    account.plans().then(d => { setPlans(d.plans); setPayReady(d.razorpay) }).catch(() => {})
    if (window.location.pathname === '/app') { window.location.replace(APP); return }
    const standalone = window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone
    if (getSession()) account.me().then(d => {
      // the installed app (old home-screen icon opened at /) goes straight to the dashboard
      if (standalone && d.user.active && !window.location.hash) { window.location.replace(APP); return }
      setUser(d.user)
    }).catch(() => {})
    const on = () => setScrolled(window.scrollY > 20)
    window.addEventListener('scroll', on, { passive: true })
    return () => window.removeEventListener('scroll', on)
  }, [])

  // #pricing from the dashboard (plan expired) scrolls there with a note
  useEffect(() => {
    if (hash === 'pricing' || hash === 'features' || hash === 'demo' || hash === 'faq') {
      document.getElementById(hash)?.scrollIntoView({ behavior: 'smooth' })
      if (hash === 'pricing' && user && !user.active) setNotice('Your plan is not active. Pick a plan to open the dashboard.')
    }
  }, [hash, user])

  const buy = useCallback(async (plan, who = user) => {
    if (!who) { setPending(plan); go('signup'); return }
    if (!payReady) { setNotice('Online payment is being set up. Please check back soon.'); return }
    setBusy(plan.id)
    setNotice(null)
    try {
      const u = await buyPlan(plan.id)
      setUser(u)
      setNotice(`Payment received. ${plan.tier === 'pro' ? 'Pro' : 'Basic'} is active, opening your dashboard…`)
      setTimeout(() => { window.location.href = APP }, 1400)
    } catch (e) {
      if (!e.cancelled) setNotice(e.message)
    } finally {
      setBusy(null)
    }
  }, [user, payReady, go])

  const onAuthed = useCallback((u) => {
    setUser(u)
    go('')
    if (pending) { const p = pending; setPending(null); setTimeout(() => buy(p, u), 50); return }
    if (u.active) window.location.href = APP
    else { setNotice('Account ready. Pick a plan to open the dashboard.'); document.getElementById('pricing')?.scrollIntoView({ behavior: 'smooth' }) }
  }, [pending, buy, go])

  const p = Object.fromEntries(plans.map(x => [x.id, x]))
  const basicItems = ['Live NIFTY & SENSEX dashboard', 'OI buildup, heatmap & option chain', 'Key levels, PCR, max pain, expected move', 'Straddle decay & trend (ST / EMA / RSI)', 'Smart position builder (spreads, POP, ROI)', 'In-app seller alerts', 'Phone + desktop']
  const proItems = ['Everything in Basic', 'Connect your own Angel One', 'Live positions, P&L and MTM curve', 'Target / stop-loss with auto exit', 'Position Doctor: hold, book or act', 'Phone push alerts incl. GIFT gap alarm', 'Priority support']

  return (
    <div className="s">
      <nav className={`s-nav${scrolled ? ' solid' : ''}`}>
        <a className="s-logo" href="/"><span>θ</span>ThetaGrid</a>
        <div className="s-links">
          <a href="#features">Features</a>
          <a href="#demo">Demo</a>
          <a href="#pricing">Pricing</a>
          <a href="#faq">FAQ</a>
        </div>
        <div className="s-nav-cta">
          {user ? (
            <>
              <a className="s-btn ghost sm" href="#account">{user.name?.split(' ')[0] || 'Account'}</a>
              {user.active && <a className="s-btn primary sm" href={APP}>Open dashboard</a>}
            </>
          ) : (
            <>
              <a className="s-btn ghost sm" href="#login">Log in</a>
              <a className="s-btn primary sm" href="#pricing">Get started</a>
            </>
          )}
        </div>
      </nav>

      <header className="s-hero">
        <div className="s-hero-bg" />
        <div className="s-hero-in">
          <div className="s-hero-copy">
            <div className="s-eyebrow">For NIFTY & SENSEX option sellers</div>
            <h1>Sell options with an edge, <em>not a hunch.</em></h1>
            <p>Live OI buildup, key levels, straddle decay, smart credit spreads and seller alerts in one fast dashboard. Built by an option seller, for option sellers.</p>
            <div className="s-hero-cta">
              <a className="s-btn primary lg" href="#pricing">Start at {inr(p.basic_m?.amount || 999)}/month</a>
              <a className="s-btn glass lg" href="#demo"><Icon d={I.play} size={16} /> Watch 30-sec demo</a>
            </div>
            <div className="s-hero-points">
              <span><Icon d={I.check} size={15} /> Live exchange feed</span>
              <span><Icon d={I.check} size={15} /> Phone & desktop</span>
              <span><Icon d={I.check} size={15} /> No auto-renew</span>
            </div>
          </div>
          <div className="s-hero-shot">
            <div className="s-browser">
              <div className="s-browser-bar"><i /><i /><i /><span>thetagrid.peerpays.in/app</span></div>
              <div className="s-browser-img"><img src="/media/dashboard.jpg" alt="ThetaGrid dashboard with OI buildup, straddle charts and positions" /></div>
            </div>
            <div className="s-float a"><small>Day P&L · sample</small><b className="up">+₹23,965</b></div>
            <div className="s-float b"><small>Call wall</small><b>26,000 CE · 229L</b></div>
            <img className="s-hero-phone" src="/media/phone-home.jpg" alt="ThetaGrid on a phone" />
          </div>
        </div>
      </header>

      <section className="s-strip">
        <div><b>2</b><span>indices: NIFTY & SENSEX</span></div>
        <div><b>1 sec</b><span>live candle updates</span></div>
        <div><b>8+</b><span>seller alerts</span></div>
        <div><b>₹0</b><span>setup, works in browser</span></div>
      </section>

      <section className="s-sec" id="demo">
        <div className="s-head rv">
          <div className="s-eyebrow dark">See it in action</div>
          <h2>Your whole trading day, in your pocket.</h2>
          <p>A 30-second recording of the real phone app: P&amp;L climbing live, then levels, trend, straddle decay, OI walls and smart spreads. Tap any step to jump to it.</p>
        </div>
        <PhoneDemo />
      </section>

      <section className="s-sec alt" id="features">
        <div className="s-head rv">
          <div className="s-eyebrow dark">Features</div>
          <h2>Built for the way option sellers actually trade</h2>
          <p>Every panel answers one question you ask during market hours: where are the walls, is premium decaying, what should I sell, and when do I get out.</p>
        </div>
        <div className="s-grid">
          {FEATURES.map(([icon, t, d], i) => (
            <div className="s-feat rv" key={t} style={{ transitionDelay: `${(i % 4) * 60}ms` }}>
              <div className="s-feat-ic"><Icon d={icon} /></div>
              <h3>{t}</h3>
              <p>{d}</p>
            </div>
          ))}
        </div>
      </section>

      <section className="s-sec">
        <div className="s-row rv">
          <div className="s-row-copy">
            <div className="s-eyebrow dark">OI intelligence</div>
            <h2>See who is writing, and where they will defend</h2>
            <p>ThetaGrid splits the day's OI change into call writers and put writers, ranks the strikes and shows the walls on a heatmap. Sell behind the wall, not in front of it.</p>
            <ul className="s-ticks">
              <li><Icon d={I.check} size={16} />Bullish / bearish verdict from the day's OI change</li>
              <li><Icon d={I.check} size={16} />Top writing strikes for CE and PE</li>
              <li><Icon d={I.check} size={16} />Alert when writers start fleeing a wall</li>
            </ul>
          </div>
          <div className="s-crop" style={{ '--x': '50%', '--y': '46%', '--s': 2.1 }}><img src="/media/dashboard.jpg" alt="OI buildup panel" /></div>
        </div>
        <div className="s-row rev rv">
          <div className="s-row-copy">
            <div className="s-eyebrow dark">Position builder</div>
            <h2>Spreads picked at the walls, with the numbers that matter</h2>
            <p>Pick a bias or let ThetaGrid read it from PCR, OI and trend. It lists credit spreads with max profit, max loss, margin, ROI and probability of profit, and flags the ones inside the expected move.</p>
            <ul className="s-ticks">
              <li><Icon d={I.check} size={16} />Behind call / put wall and outside 1σ checks</li>
              <li><Icon d={I.check} size={16} />Real broker margin with hedge benefit</li>
              <li><Icon d={I.check} size={16} />Lots, hedge width and strikes editable</li>
            </ul>
          </div>
          <div className="s-card-shot"><img src="/media/builder.jpg" alt="Position builder with recommended credit spreads" /></div>
        </div>
        <div className="s-row rv">
          <div className="s-row-copy">
            <div className="s-eyebrow dark">On your phone</div>
            <h2>Wake up to the gap, not to the loss</h2>
            <p>The GIFT Nifty gap alarm checks the overnight move from 08:45. Event countdowns warn you 30 minutes before RBI, FOMC and CPI. A 3:20 reminder asks you to review before the close.</p>
            <ul className="s-ticks">
              <li><Icon d={I.check} size={16} />Installs on the home screen like an app</li>
              <li><Icon d={I.check} size={16} />Trend flips on 15-min Supertrend and EMA</li>
              <li><Icon d={I.check} size={16} />Works on Android and iPhone</li>
            </ul>
          </div>
          <div className="s-phones">
            <img src="/media/phone-levels.jpg" alt="Trend and key levels on a phone" />
            <img src="/media/phone-home.jpg" alt="Positions on a phone" />
          </div>
        </div>
      </section>

      <section className="s-sec dark" id="pricing">
        <div className="s-head rv">
          <div className="s-eyebrow">Pricing</div>
          <h2>Simple plans. No auto-renew.</h2>
          <p>Pay once for a month or a year with UPI, card or net banking. Your dashboard opens right after payment.</p>
        </div>
        {notice && <div className="s-notice">{notice}</div>}
        <div className="s-prices">
          <PriceCard plan={p.basic_m || FALLBACK_PLANS[0]} busy={busy === 'basic_m'} onBuy={buy} perMonth="Market analytics for one trader" items={basicItems} cta="Start Basic" />
          <PriceCard plan={p.pro_m || FALLBACK_PLANS[1]} featured busy={busy === 'pro_m'} onBuy={buy} perMonth="Analytics + your own broker" items={proItems} cta="Go Pro" />
          <PriceCard plan={p.pro_y || FALLBACK_PLANS[2]} busy={busy === 'pro_y'} onBuy={buy} perMonth={`${inr(Math.round((p.pro_y?.amount || 19999) / 12))}/month, billed yearly`} save="Save 33%" items={['Everything in Pro', '12 months for the price of 8', 'Locks today\'s price for a year']} cta="Go Pro yearly" />
        </div>
        <p className="s-fine">Prices include all taxes, if any. Secure payments by Razorpay.</p>
      </section>

      <section className="s-sec" id="faq">
        <div className="s-head rv">
          <div className="s-eyebrow dark">FAQ</div>
          <h2>Questions, answered</h2>
        </div>
        <div className="s-faq">
          {FAQ.map(([q, a]) => (
            <details key={q} className="rv"><summary>{q}</summary><p>{a}</p></details>
          ))}
        </div>
      </section>

      <section className="s-final">
        <h2>Your next expiry, with the full picture.</h2>
        <a className="s-btn primary lg" href="#pricing">Get ThetaGrid</a>
      </section>

      <footer className="s-foot">
        <div className="s-foot-top">
          <div>
            <a className="s-logo" href="/"><span>θ</span>ThetaGrid</a>
            <p>Options analytics for NIFTY & SENSEX sellers.</p>
          </div>
          <div className="s-foot-links">
            <a href="/terms/">Terms</a>
            <a href="/privacy/">Privacy</a>
            <a href="/refund/">Refunds</a>
            <a href="/contact/">Contact</a>
            <a href="#login">Log in</a>
          </div>
        </div>
        <p className="s-disc">
          <b>Risk disclosure:</b> trading in equity derivatives (F&O) involves substantial risk. As per a SEBI study, 9 out of 10 individual traders in equity F&O incurred net losses.
          ThetaGrid is a data and analytics tool for education and information only. It is not investment advice or a recommendation to buy or sell any security, and {BUSINESS.brand} is not registered with SEBI as an investment adviser or research analyst.
          Sample figures in screenshots and the demo video are for illustration only and are not a promise of returns. Past performance does not guarantee future results.
        </p>
        <p className="s-copy">© {new Date().getFullYear()} {BUSINESS.legalName}. All rights reserved.</p>
      </footer>

      {(hash === 'login' || hash === 'signup') && (
        <AuthModal mode={hash} pending={pending} onMode={go} onClose={() => { setPending(null); go('') }} onDone={onAuthed} />
      )}
      {hash === 'account' && (
        <AccountModal onClose={() => go('')} onUser={setUser} onLogout={() => { setUser(null); go('') }} onBuy={(pl) => { go(''); buy(pl) }} plans={plans} />
      )}
      {hash === 'admin' && <AdminModal onClose={() => go('account')} />}
    </div>
  )
}
