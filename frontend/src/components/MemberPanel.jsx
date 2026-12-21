import OptionChain from './OptionChain'

/**
 * Customers see this where the owner sees positions: their plan, the live option chain,
 * and what Pro adds (own broker).
 */
export default function MemberPanel({ user, chain, atmStrike, index, onSelectIndex }) {
  const pro = user?.tier === 'pro'
  const until = user?.plan_until ? new Date(user.plan_until).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : null
  return (
    <div className="mp">
      <div className="card mp-plan">
        <div className="mp-row">
          <div>
            <div className="mp-hello">Hi {user?.name?.split(' ')[0] || 'there'} 👋</div>
            <div className="mp-sub">{pro ? 'Pro' : 'Basic'} plan · {user?.days_left ?? 0} days left{until ? ` (till ${until})` : ''}</div>
          </div>
          <a className="mp-btn" href="/#account">{user?.days_left <= 5 ? 'Renew' : 'Account'}</a>
        </div>
        {!pro && (
          <a className="mp-pro" href="/#pricing">
            <b>Pro: connect your own Angel One</b>
            <span>Live positions & P&L, profit target / stop-loss with auto exit, Position Doctor, one-tap exit all.</span>
          </a>
        )}
        {pro && (
          <div className="mp-pro soon">
            <b>Broker connect is being rolled out</b>
            <span>Your own Angel One positions and P&amp;L will show here as soon as it is switched on for your account.</span>
          </div>
        )}
      </div>
      <div className="card mp-chain">
        <div className="card-header" style={{ marginBottom: 4 }}>
          <span className="card-title">Option Chain</span>
          <div className="tab-switcher">
            {['NIFTY', 'SENSEX'].map(i => (
              <button key={i} className={`tab-btn ${index === i ? 'active' : ''}`} onClick={() => onSelectIndex(i)}>{i}</button>
            ))}
          </div>
        </div>
        <div className="mp-chain-body">
          <OptionChain chain={chain} atmStrike={atmStrike} />
        </div>
      </div>
    </div>
  )
}
