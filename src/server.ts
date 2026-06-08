import 'dotenv/config'
import express from 'express'
import path from 'path'
import { connect, getState, setActive } from './bot'

const app = express()
const PORT = parseInt(process.env.PORT || '3000', 10)

app.use(express.json())
app.use(express.static(path.join(__dirname, '../public')))

app.get('/api/status', (_req, res) => {
  res.json(getState())
})

app.post('/api/activate', (_req, res) => {
  setActive(true)
  res.json({ ok: true, active: true })
})

app.post('/api/deactivate', (_req, res) => {
  setActive(false)
  res.json({ ok: true, active: false })
})

app.listen(PORT, () => {
  console.log(`Server on port ${PORT}`)
  connect().catch(console.error)
})
