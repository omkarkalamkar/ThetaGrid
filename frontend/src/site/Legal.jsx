import { BUSINESS as B } from './business'

const contactLine = [B.email && `Email: ${B.email}`, B.phone && `Phone: ${B.phone}`, B.address && `Address: ${B.address}`].filter(Boolean)

const PAGES = {
  terms: {
    title: 'Terms of Service',
    body: (
      <>
        <p>These terms apply to the ThetaGrid website and dashboard at {B.website} ("the Service"), run by {B.legalName}. By creating an account or paying for a plan you agree to them.</p>
        <h2>1. What ThetaGrid is</h2>
        <p>ThetaGrid is a software tool that shows market data and calculations for NIFTY and SENSEX options: open interest, key levels, implied volatility, Greeks, straddle prices, trend indicators, spread calculators and alerts. It is provided for information and education.</p>
        <h2>2. Not investment advice</h2>
        <p>Nothing in the Service is investment advice, a research report or a recommendation to buy, sell or hold any security or derivative. {B.brand} is not registered with SEBI as an investment adviser or research analyst. You alone decide your trades and are responsible for their results. Trading in equity derivatives involves substantial risk of loss; as per a SEBI study, 9 out of 10 individual traders in equity F&O incurred net losses.</p>
        <h2>3. Accounts</h2>
        <p>One account is for one person. Keep access to your email and devices private; you are responsible for activity on your account. Sharing an account, reselling access or copying data out of the Service in bulk is not allowed and may lead to suspension without refund.</p>
        <h2>4. Plans and payment</h2>
        <p>Plans are prepaid for the period shown (1 month or 1 year) and start when the payment is confirmed. They do not renew automatically. Payments are processed by Razorpay; we do not see or store your card or bank details.</p>
        <h2>5. Broker connection (Pro)</h2>
        <p>If you connect your own broker account, orders and exits are placed only when you ask for them or when you turn on a rule (such as auto exit at a profit target or stop-loss). Broker, exchange and network delays or outages can stop an order or exit from going through; always keep a way to manage your positions directly with your broker.</p>
        <h2>6. Data and availability</h2>
        <p>Data comes from third-party feeds and can be delayed, missing or wrong. We aim for the Service to be available during market hours but do not guarantee uninterrupted service. We may change, add or remove features.</p>
        <h2>7. Liability</h2>
        <p>To the extent allowed by law, {B.legalName} is not liable for any trading loss, lost profit or indirect loss arising from use of the Service. Our total liability for any claim is limited to the amount you paid for the plan period in which the claim arose.</p>
        <h2>8. Changes and law</h2>
        <p>We may update these terms; the date below shows the latest version. These terms are governed by the laws of India.</p>
      </>
    ),
  },
  privacy: {
    title: 'Privacy Policy',
    body: (
      <>
        <p>This policy explains what {B.legalName} collects when you use {B.website} and why.</p>
        <h2>What we collect</h2>
        <ul>
          <li><b>Account:</b> your name, email and mobile number. Login codes are stored only as a hash and expire in 10 minutes.</li>
          <li><b>Payments:</b> plan, amount, date and the Razorpay order and payment IDs. Card, UPI and bank details are handled by Razorpay and never reach us.</li>
          <li><b>Usage:</b> login times, IP address and device type, used for security and to stop account sharing.</li>
          <li><b>Broker (Pro, if you connect it):</b> what is needed to show your positions and place the orders you ask for.</li>
        </ul>
        <h2>How we use it</h2>
        <p>To run your account and plan, send payment receipts, keep the Service secure and answer support requests. We do not sell your data or share it for advertising.</p>
        <h2>Who we share it with</h2>
        <p>Razorpay (payments), our hosting provider, and your broker if you connect it. We may disclose data if the law requires it.</p>
        <h2>Storage and your choices</h2>
        <p>Data is stored on our cloud server with access limited to the operator. You can ask us to correct or delete your account at any time by writing to us; payment records may be kept as required by law.</p>
        <h2>Cookies</h2>
        <p>We use your browser's local storage to keep you logged in. We do not use advertising trackers.</p>
      </>
    ),
  },
  refund: {
    title: 'Refund & Cancellation Policy',
    body: (
      <>
        <h2>No automatic renewal</h2>
        <p>Plans are prepaid and do not renew on their own, so there is no subscription to cancel. When a plan ends, access stops until you buy again.</p>
        <h2>Refunds</h2>
        <ul>
          <li>If you are not happy, write to us within <b>3 days</b> of your first payment and we will refund it in full.</li>
          <li>If a payment was taken twice or the plan did not activate, we refund the extra or failed payment in full.</li>
          <li>After 3 days, payments for the current period are not refundable, but your plan stays active until its end date.</li>
        </ul>
        <h2>How long it takes</h2>
        <p>Approved refunds go back to the original payment method through Razorpay within 5 to 7 working days.</p>
        <h2>How to ask</h2>
        <p>Send your registered email and the payment date using the details on the contact page.</p>
      </>
    ),
  },
  contact: {
    title: 'Contact us',
    body: (
      <>
        <p>Questions about your account, a payment or the dashboard? Reach us here, Monday to Friday, 9 AM to 6 PM IST.</p>
        <div className="l-contact">
          <div><small>Business</small><b>{B.legalName}</b></div>
          {B.email && <div><small>Email</small><b><a href={`mailto:${B.email}`}>{B.email}</a></b></div>}
          {B.phone && <div><small>Phone</small><b><a href={`tel:${B.phone.replace(/\s/g, '')}`}>{B.phone}</a></b></div>}
          {B.address && <div><small>Address</small><b>{B.address}</b></div>}
          {!contactLine.length && <div><small>Support</small><b>Log in and use the account page, or reply to your payment receipt email.</b></div>}
        </div>
      </>
    ),
  },
}

export default function Legal({ page }) {
  const p = PAGES[page] || PAGES.terms
  return (
    <div className="l">
      <nav className="l-nav"><a className="s-logo" href="/"><span>θ</span>ThetaGrid</a><a className="s-btn ghost sm" href="/#pricing">Pricing</a></nav>
      <main className="l-main">
        <h1>{p.title}</h1>
        {p.body}
        <p className="l-upd">Last updated: {B.updated}</p>
        {contactLine.length > 0 && page !== 'contact' && <p className="l-upd">{contactLine.join(' · ')}</p>}
      </main>
      <footer className="l-foot"><a href="/terms/">Terms</a><a href="/privacy/">Privacy</a><a href="/refund/">Refunds</a><a href="/contact/">Contact</a></footer>
    </div>
  )
}
