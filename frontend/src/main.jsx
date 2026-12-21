import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.jsx'
import { registerServiceWorker } from './push'
import { account, getSession, goLogin, installSessionFetch } from './session'

registerServiceWorker()
installSessionFetch({ redirect: true })

const root = createRoot(document.getElementById('root'))

async function start() {
  if (!getSession()) return goLogin('login')
  let me
  try {
    me = await account.me()
  } catch (e) {
    if (e.status === 401) return goLogin('login')
    root.render(<div className="boot-msg">Could not reach ThetaGrid. <button onClick={() => location.reload()}>Retry</button></div>)
    return
  }
  if (!me.user.active) return goLogin('plan')
  root.render(
    <StrictMode>
      <App user={me.user} />
    </StrictMode>,
  )
}
start()
