import 'dotenv/config'
import { createApp } from './app'
import { prisma } from './lib/prisma'
import { startLedgerQueue, stopLedgerQueue } from './lib/etsy/fees/ledgerQueue'

const PORT = process.env.PORT || 3001

const app = createApp()

const server = app.listen(PORT, () => {
  console.log(`API server running on http://localhost:${PORT}`)
})
startLedgerQueue()

// Graceful shutdown - disconnect Prisma so Neon can autosuspend
let shuttingDown = false
const shutdown = async (signal: string) => {
  if (shuttingDown) return
  shuttingDown = true
  console.log(`\n${signal} received, shutting down gracefully...`)
  const closed = new Promise<void>(resolve => server.close(() => resolve()))
  await Promise.all([closed, stopLedgerQueue()])
  console.log('HTTP server closed')
  await prisma.$disconnect()
  console.log('Prisma disconnected')
  process.exit(0)
}

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    shutdown(signal).catch(() => {
      console.error('Server shutdown failed.')
      process.exit(1)
    })
  })
}
