import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  build: {
    rollupOptions: {
      // Sales site at /, dashboard at /app/, legal pages for payment-gateway review
      input: {
        site: resolve(import.meta.dirname, 'index.html'),
        app: resolve(import.meta.dirname, 'app/index.html'),
        terms: resolve(import.meta.dirname, 'terms/index.html'),
        privacy: resolve(import.meta.dirname, 'privacy/index.html'),
        refund: resolve(import.meta.dirname, 'refund/index.html'),
        contact: resolve(import.meta.dirname, 'contact/index.html'),
      },
      output: {
        // Libraries change rarely: separate files stay cached between deploys
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined
          if (/[\\/](chart\.js|react-chartjs-2|@kurkle)[\\/]/.test(id)) return 'charts'
          if (/[\\/](react|react-dom|scheduler)[\\/]/.test(id)) return 'react'
          return 'vendor'
        },
      },
    },
  },
  preview: {
    host: true,
    port: 5173,
    allowedHosts: ['thetagrid.peerpays.in'],
  },
})
