import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './site.css'
import Site from './Site'
import Legal from './Legal'
import SecurityCodePrompt from '../components/SecurityCodePrompt'
import { installSessionFetch } from '../session'

installSessionFetch()
const page = document.body.dataset.page
createRoot(document.getElementById('root')).render(
  <StrictMode>
    {page ? <Legal page={page} /> : <><Site /><SecurityCodePrompt /></>}
  </StrictMode>,
)
