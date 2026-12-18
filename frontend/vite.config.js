import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  build: {
    rollupOptions: {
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
