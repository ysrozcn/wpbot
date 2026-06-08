import makeWASocket, {
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  Browsers,
  WASocket,
  proto,
} from '@whiskeysockets/baileys'
import { Boom } from '@hapi/boom'
import pino from 'pino'
import fs from 'fs'
import QRCode from 'qrcode'
import { TRIGGER_WORDS, NOT_TRIGGER_WORDS, RESPONSE_MESSAGE } from './config'

const AUTH_DIR = process.env.AUTH_DIR || './auth_state'
const GROUP_JID = process.env.GROUP_JID || ''

export type BotState = {
  active: boolean
  connected: boolean
  authenticated: boolean
  qrDataUrl: string | null
  groupJid: string
  groups: Record<string, string>
}

const state: BotState = {
  active: false,
  connected: false,
  authenticated: false,
  qrDataUrl: null,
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
    printQRInTerminal: true,
    logger,
    generateHighQualityLinkPreview: false,
    defaultQueryTimeoutMs: undefined,
    browser: Browsers.macOS('Google Chrome'),
  })

  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('connection.update', async (update) => {
    const { qr, connection, lastDisconnect } = update

    if (qr) {
      try {
        state.qrDataUrl = await QRCode.toDataURL(qr)
        console.log('QR code ready — scan with WhatsApp')
      } catch {}
    }

    if (connection === 'open') {
      state.connected = true
      state.authenticated = true
      state.qrDataUrl = null
      console.log('WhatsApp connected')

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
      state.authenticated = false
      const errorCode = (lastDisconnect?.error as Boom)?.output?.statusCode
      console.log(`Connection closed (code ${errorCode})`)

      if (errorCode === DisconnectReason.loggedOut) {
        // Explicit logout — clear everything and get a fresh QR
        try { fs.rmSync(AUTH_DIR, { recursive: true, force: true }) } catch {}
      }
      // All other cases (network drop, timeout, etc.) keep creds.json and reconnect

      setTimeout(connect, 3000)
    }
  })

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    console.log(`[msg] type=${type} count=${messages.length} active=${state.active}`)
    if (type !== 'notify' || !state.active) return

    for (const msg of messages) {
      const jid = msg.key.remoteJid ?? '?'
      const text = getMessageText(msg)
      console.log(`[msg] jid=${jid} fromMe=${msg.key.fromMe} text="${text}"`)

      if (!msg.message) { console.log('[skip] no message content'); continue }
      if (!jid.endsWith('@g.us')) { console.log(`[skip] not a group: ${jid}`); continue }
      if (GROUP_JID && jid !== GROUP_JID) { console.log(`[skip] wrong group. got=${jid} want=${GROUP_JID}`); continue }
      if (!text) { console.log('[skip] empty text'); continue }
      if (!shouldRespond(text)) { console.log(`[skip] no trigger match: "${text}"`); continue }

      console.log(`[send] responding to: "${text}"`)
      try {
        await sock!.sendMessage(jid, { text: RESPONSE_MESSAGE })
        console.log('[send] sent ok')
      } catch (e) {
        console.error('[send] failed:', e)
      }
    }
  })
}
