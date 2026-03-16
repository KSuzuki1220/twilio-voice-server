/**
 * Twilio Voice トライアル用サーバー
 * - GET /token?identity=xxx でアクセストークン発行
 * - POST /voice/outgoing 発信時 TwiML（TwiML App の Voice URL）
 * - POST /voice/incoming 着信時 TwiML（電話番号の Voice Webhook）
 * - POST /voice/sip-outgoing 車載SIP発信時 TwiML（SIP Domain の Voice URL）
 *
 * 環境変数: TWILIO_ACCOUNT_SID, TWILIO_API_KEY, TWILIO_API_SECRET, TWILIO_TWIML_APP_SID
 * オプション: TWILIO_SIP_DOMAIN, TWILIO_SIP_NAMES, TWILIO_VOICE_IDENTITY
 */
import 'dotenv/config'
import express from 'express'
import twilio from 'twilio'

const app = express()
// 管制UIが別オリジンで動くときのトークン取得用（統合時のみ。本番では Origin を絞る推奨）
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
  if (req.method === 'OPTIONS') return res.sendStatus(200)
  next()
})
app.use(express.urlencoded({ extended: true }))

// Voice サーバーへのリクエストログ（POST/GET の内容をターミナルに表示）
function requestLogger(req, res, next) {
  const ts = new Date().toISOString()
  const method = req.method
  const path = req.path || req.url?.split('?')[0]
  const query = Object.keys(req.query || {}).length ? req.query : undefined
  const body = req.body && Object.keys(req.body).length ? req.body : undefined
  console.log(`[${ts}] ${method} ${path}`)
  if (query) console.log('  query:', JSON.stringify(query))
  if (body) console.log('  body:', JSON.stringify(body))
  next()
}
app.use(requestLogger)

const accountSid = process.env.TWILIO_ACCOUNT_SID
const apiKey = process.env.TWILIO_API_KEY
const apiSecret = process.env.TWILIO_API_SECRET
const twimlAppSid = process.env.TWILIO_TWIML_APP_SID
const sipDomain = process.env.TWILIO_SIP_DOMAIN || ''
// SIP 名は Credential List の表記（大文字小文字）をそのまま Dial に使う。照合用に小文字リストも持つ
const sipNamesOriginal = (process.env.TWILIO_SIP_NAMES || 'vehicle').split(',').map((s) => s.trim()).filter(Boolean)
const sipNamesLower = sipNamesOriginal.map((s) => s.toLowerCase())
const defaultWebIdentity = process.env.TWILIO_VOICE_IDENTITY || 'operator'
const defaultCallTarget = process.env.TWILIO_DEFAULT_CALL_TARGET || (sipNamesOriginal[0] || 'vehicle')
// Dial 結果をサーバーで受け取る用（例: https://xxxx.ngrok-free.app）。未設定なら statusCallback は付けない
const voiceBaseUrl = (process.env.VOICE_BASE_URL || '').trim().replace(/\/$/, '')
// Dial の callerId（13247 Invalid From number 対策）。SIP 向けは英数字で可。未設定時は Web identity または 'web'
const dialCallerId = (process.env.TWILIO_DIAL_CALLER_ID || defaultWebIdentity || 'web').replace(/\s/g, '')

function ensureEnv() {
  const missing = []
  if (!accountSid) missing.push('TWILIO_ACCOUNT_SID')
  if (!apiKey) missing.push('TWILIO_API_KEY')
  if (!apiSecret) missing.push('TWILIO_API_SECRET')
  if (!twimlAppSid) missing.push('TWILIO_TWIML_APP_SID')
  if (missing.length > 0) {
    console.error('次の環境変数が未設定または空です。server/.env を確認してください:')
    missing.forEach((m) => console.error('  -', m))
    console.error('例: server フォルダに .env を作成し、.env.example を参考に値を設定してください。')
    process.exit(1)
  }
}

// 起動時に必須の環境変数をチェック（未設定ならここで終了）
ensureEnv()

// アクセストークン発行（ブラウザがこのトークンで Device を登録）
// identity を省略すると TWILIO_VOICE_IDENTITY（未設定時は operator）でトークン発行。defaultCallTarget は「通話開始」でかける先。
// Twilio Client identity は英数字と _ のみ有効。sip-outgoing の <Client> と一致させるため同じサニタイズ
function sanitizeIdentity(s) {
  return String(s || '').replace(/[^a-zA-Z0-9_]/g, '_') || 'operator'
}

app.get('/token', (req, res) => {
  const identity = sanitizeIdentity(req.query.identity || defaultWebIdentity)
  const AccessToken = twilio.jwt.AccessToken
  const VoiceGrant = AccessToken.VoiceGrant
  const token = new AccessToken(accountSid, apiKey, apiSecret, { identity })
  const voiceGrant = new VoiceGrant({
    outgoingApplicationSid: twimlAppSid,
    incomingAllow: true,
  })
  token.addGrant(voiceGrant)
  res.json({ token: token.toJwt(), identity, defaultCallTarget })
})

// 発信時の TwiML（GET と POST の両方に対応）。必ず 200 と有効な TwiML を返し Application error を防ぐ
function handleVoiceOutgoing(req, res) {
  const sendXml = (xml) => {
    res.setHeader('Content-Type', 'text/xml; charset=utf-8')
    res.status(200).send(xml)
  }
  const errTwiml = '<?xml version="1.0" encoding="UTF-8"?><Response><Say>発信先が指定されていません</Say></Response>'
  try {
    const to = String(req.body?.To ?? req.query?.To ?? '').trim()
    if (!to) {
      console.log('  -> outgoing: To が空 body=', req.body, 'query=', req.query)
      return sendXml(errTwiml)
    }
    const toLower = to.toLowerCase()
    const isPstn = /^\+?[0-9]+$/.test(to)
    const sipIndex = sipNamesLower.findIndex((n) => n === toLower)
    const isSip = sipDomain && sipNamesOriginal.length > 0 && sipIndex >= 0

    const baseDialAttrs = `timeout="30" callerId="${escapeXml(dialCallerId)}"`
    const dialAttrs = voiceBaseUrl
      ? `${baseDialAttrs} statusCallback="${escapeXml(voiceBaseUrl + '/voice/dial-status')}" statusCallbackMethod="POST"`
      : baseDialAttrs

    let twiml
    if (isSip) {
      // 登録 SIP 向け: Credential List の表記（大文字小文字）をそのまま使う。callerId は SIP では英数字で可（13247 対策）
      const sipUser = sipNamesOriginal[sipIndex]
      const sipUri = `sip:${escapeXml(sipUser)}@${escapeXml(sipDomain)}`
      twiml = `<?xml version="1.0" encoding="UTF-8"?><Response><Dial ${dialAttrs}><Sip>${sipUri}</Sip></Dial></Response>`
    } else if (isPstn) {
      // PSTN の場合は TWILIO_DIAL_CALLER_ID に Twilio 番号または検証済み Caller ID（E.164）を設定すること
      twiml = `<?xml version="1.0" encoding="UTF-8"?><Response><Dial ${dialAttrs}>${escapeXml(to)}</Dial></Response>`
    } else {
      twiml = `<?xml version="1.0" encoding="UTF-8"?><Response><Dial ${dialAttrs}><Client>${escapeXml(to)}</Client></Dial></Response>`
    }
    console.log('  -> TwiML (outgoing) To=', to, 'isSip=', isSip, 'raw=', twiml.replace(/\s+/g, ' ').slice(0, 150))
    return sendXml(twiml)
  } catch (e) {
    console.error('  -> outgoing error', e)
    return sendXml('<?xml version="1.0" encoding="UTF-8"?><Response><Say>エラーが発生しました</Say></Response>')
  }
}
app.get('/voice/outgoing', handleVoiceOutgoing)
app.post('/voice/outgoing', handleVoiceOutgoing)

// Dial 終了時の statusCallback（VOICE_BASE_URL 設定時のみ Twilio が呼ぶ）。結果の切り分け用
app.post('/voice/dial-status', (req, res) => {
  res.status(200).end()
  console.log('  -> [dial-status] DialCallStatus=', req.body?.DialCallStatus, 'DialCallSid=', req.body?.DialCallSid, 'CallSid=', req.body?.CallSid)
})

// 着信時の TwiML（GET/POST 両対応）
function handleVoiceIncoming(req, res) {
  let identity = (req.body?.identity ?? req.query?.identity ?? defaultWebIdentity).toString().trim()
  identity = identity.replace(/[^a-zA-Z0-9_]/g, '_') || defaultWebIdentity
  const twiml = `<?xml version="1.0" encoding="UTF-8"?><Response><Dial><Client>${escapeXml(identity)}</Client></Dial></Response>`
  res.type('text/xml').send(twiml)
}
app.get('/voice/incoming', handleVoiceIncoming)
app.post('/voice/incoming', handleVoiceIncoming)

// 車載（SIP）発信時の TwiML（GET と POST の両方に対応）。必ず 200 と有効な TwiML を返す
function handleVoiceSipOutgoing(req, res) {
  const sendXml = (xml) => { res.setHeader('Content-Type', 'text/xml; charset=utf-8'); res.status(200).send(xml) }
  try {
    const toUri = String(req.body?.To ?? req.query?.To ?? '').trim()
    let clientIdentity = defaultWebIdentity
    const match = toUri.match(/sip:([^@]+)@/i) || toUri.match(/^([a-zA-Z0-9_]+)$/)
    if (match && match[1]) {
      const user = match[1].toLowerCase()
      if (user === 'web' || user === 'operator' || user === '') {
        clientIdentity = defaultWebIdentity
      } else {
        clientIdentity = match[1]
      }
    }
    clientIdentity = sanitizeIdentity(clientIdentity)
    const twiml = `<?xml version="1.0" encoding="UTF-8"?><Response><Dial timeout="30"><Client>${escapeXml(clientIdentity)}</Client></Dial></Response>`
    console.log('  -> TwiML (sip-outgoing) Dial Client:', clientIdentity)
    return sendXml(twiml)
  } catch (e) {
    console.error('  -> sip-outgoing error', e)
    return sendXml('<?xml version="1.0" encoding="UTF-8"?><Response><Say>エラーが発生しました</Say></Response>')
  }
}
app.get('/voice/sip-outgoing', handleVoiceSipOutgoing)
app.post('/voice/sip-outgoing', handleVoiceSipOutgoing)

function escapeXml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

const PORT = process.env.PORT || 3001
app.listen(PORT, () => {
  console.log(`Twilio Voice トライアル サーバー: http://localhost:${PORT}`)
  console.log('  GET  /token?identity=xxx   - トークン取得')
  console.log('  POST /voice/outgoing       - 発信 TwiML (TwiML App Voice URL)')
  console.log('  POST /voice/incoming       - 着信 TwiML (電話番号 Webhook)')
  console.log('  POST /voice/sip-outgoing    - 車載SIP発信 TwiML (SIP Domain Voice URL)')
  if (sipDomain) console.log(`  SIP 発信先: ${sipNamesOriginal.join(', ')} → ${sipDomain}`)
})
