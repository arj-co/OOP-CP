import fs from 'node:fs'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig(({ command }) => {
  const certPath = process.env.VITE_TLS_CERT || process.env.BRIDGE_TLS_CERT
  const keyPath = process.env.VITE_TLS_KEY || process.env.BRIDGE_TLS_KEY
  if (command === 'serve' && (!certPath || !keyPath)) {
    throw new Error('HTTPS is required. Set VITE_TLS_CERT and VITE_TLS_KEY (or BRIDGE_TLS_CERT and BRIDGE_TLS_KEY).')
  }

  return {
    plugins: [react()],
    server: {
      host: true,
      port: 5173,
      strictPort: true,
      https: certPath && keyPath
        ? { cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath), minVersion: 'TLSv1.2' }
        : undefined,
    },
  }
})
