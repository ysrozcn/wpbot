import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  WASocket,
  proto,
} from '@whiskeysockets/baileys'
import { Boom } from '@hapi/boom'
import pino from 'pino'
import { TRIGGER_WORDS, NOT_TRIGGER_WORDS, RESPONSE_MESSAGE } from './config'

const AUTH_DIR = process.env.AUTH_DIR || './auth_state'
const PHONE_NUMBER = (process.env.PHONE_NUMBER || '').replace(/\D/g, '')
const GROUP_JID = process.env.GROUP_JID || ''

export type BotState = {
  active: boolean
  connected: boolean
  authenticated: boolean
  pairingCode: string | null
  groupJid: string
  groups: Record<string, string>
}

const state: BotState = {
  active: false,
  connected: false,
  authenticated: false,
  pairingCode: null,
  groupJid: GROUP_JID,
  groups: {},
}

let sock: WASocket | null = null
const logger = pino({ level: 'silent' })

export function getState(): BotState {
  return { ...state }
}

export function setActive(active: boolean): void {
  state.active = active
}

function shouldRespond(text: string): boolean {
  const lower = text.toLowerCase()
  return (
    TRIGGER_WORDS.some(w => lower.includes(w)) &&
    !NOT_TRIGGER_WORDS.some(w => lower.includes(w))
  )
}

function getMessageText(msg: proto.IWebMessageInfo): string {
  const m = msg.message
  if (!m) return ''
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    ''
  )
}

export async function connect(): Promise<void> {
  const { state: authState, saveCreds } = await useMultiFileAuthState(AUTH_DIR)

  let version: [number, number, number] = [2, 3000, 1015135162]
  try {
    const res = await fetchLatestBaileysVersion()
    version = res.version
  } catch {}

  sock = makeWASocket({
    version,
    auth: authState,
    printQRInTerminal: false,
    logger,
    generateHighQualityLinkPreview: false,
    browser: ['WP Bot', 'Chrome', '1.0.0'],
  })

  sock.ev.on('creds.update', saveCreds)

  // Request pairing code if not yet registered
  if (!authState.creds.registered) {
    if (!PHONE_NUMBER) {
      console.log('PHONE_NUMBER env var not set — pairing code unavailable')
    } else {
      // Give the socket a moment to initialize
      await new Promise(r => setTimeout(r, 3000))
      try {
        const code = await sock.requestPairingCode(PHONE_NUMBER)
        state.pairingCode = code
        console.log(`Pairing code: ${code}`)
      } catch (e) {
        console.error('Failed to get pairing code:', e)
      }
    }
  }

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect } = update

    if (connection === 'open') {
      state.connected = true
      state.authenticated = true
      state.pairingCode = null
      console.log('WhatsApp connected')

      // Fetch groups list so user can pick the right JID from the UI
      try {
        await new Promise(r => setTimeout(r, 2000))
        const groups = await sock!.groupFetchAllParticipating()
        state.groups = Object.fromEntries(
          Object.entries(groups).map(([jid, g]) => [jid, g.subject])
        )
        console.log(`Found ${Object.keys(state.groups).length} groups`)
      } catch {}
    }

    if (connection === 'close') {
      state.connected = false
      const code = (lastDisconnect?.error as Boom)?.output?.statusCode
      const shouldReconnect = code !== DisconnectReason.loggedOut
      console.log(`Connection closed (code ${code}), reconnect: ${shouldReconnect}`)
      if (shouldReconnect) {
        setTimeout(connect, 3000)
      } else {
        state.authenticated = false
        state.pairingCode = null
      }
    }
  })

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify' || !state.active) return

    for (const msg of messages) {
      if (!msg.message || msg.key.fromMe) continue

      const jid = msg.key.remoteJid
      if (!jid || !jid.endsWith('@g.us')) continue
      if (GROUP_JID && jid !== GROUP_JID) continue

      const text = getMessageText(msg)
      if (!text || !shouldRespond(text)) continue

      try {
        await sock!.sendMessage(jid, { text: RESPONSE_MESSAGE })
      } catch (e) {
        console.error('Failed to send message:', e)
      }
    }
  })
}
