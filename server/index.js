import 'dotenv/config'
import { randomUUID, createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { readFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import cors from 'cors'
import multer from 'multer'
import QRCode from 'qrcode'
import nodemailer from 'nodemailer'
import { GoogleGenAI } from '@google/genai'
import { database } from './database.js'
import { getPublicMatches, refreshMatches } from './matching.js'
import { runDetectiveAgent } from './detective.js'
import { logAgentEvent } from './agentEvents.js'

const app = express()
const port = Number(process.env.PORT ?? 3001)
const distDirectory = path.join(path.dirname(fileURLToPath(import.meta.url)), '../dist')
const jwtSecret = process.env.JWT_SECRET || randomBytes(32).toString('hex')
const jwtLifetimeSeconds = 7 * 24 * 60 * 60
const smtpConfigured = Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS && process.env.SMTP_FROM)
const mailTransport = smtpConfigured ? nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: Number(process.env.SMTP_PORT ?? 587),
  secure: Number(process.env.SMTP_PORT ?? 587) === 465,
  auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
}) : null
const uploadDirectory = path.resolve('uploads')
mkdirSync(uploadDirectory, { recursive: true })
const geocodeCache = new Map()
let nextGeocodeSlot = 0

const upload = multer({
  storage: multer.diskStorage({
    destination: uploadDirectory,
    filename: (_request, file, callback) => {
      const extension = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' }[file.mimetype]
      callback(null, `${randomUUID()}${extension}`)
    },
  }),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_request, file, callback) => {
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) {
      callback(new Error('Upload a JPG, PNG, or WebP image.'))
      return
    }
    callback(null, true)
  },
})
const suggestionUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_request, file, callback) => {
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) {
      callback(new Error('Upload a JPG, PNG, or WebP image.'))
      return
    }
    callback(null, true)
  },
})

app.use(cors({ origin: process.env.CLIENT_ORIGIN ?? 'http://localhost:5173' }))
app.use(express.json({ limit: '1mb' }))
app.use('/uploads', express.static(uploadDirectory))

function normalizedEmail(value) {
  return String(value ?? '').trim().toLowerCase()
}

function validEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
}

function signSession(email) {
  const now = Math.floor(Date.now() / 1000)
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify({ sub: email, email, iat: now, exp: now + jwtLifetimeSeconds })).toString('base64url')
  const unsigned = `${header}.${payload}`
  const signature = createHmac('sha256', jwtSecret).update(unsigned).digest('base64url')
  return { token: `${unsigned}.${signature}`, expiresAt: new Date((now + jwtLifetimeSeconds) * 1000).toISOString() }
}

function sessionFromRequest(request) {
  const authorization = request.headers.authorization ?? ''
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : ''
  const parts = token.split('.')
  if (parts.length !== 3) return null
  const unsigned = `${parts[0]}.${parts[1]}`
  const expected = createHmac('sha256', jwtSecret).update(unsigned).digest()
  let actual
  try {
    actual = Buffer.from(parts[2], 'base64url')
  } catch {
    return null
  }
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    if (!payload.email || !Number.isFinite(payload.exp) || payload.exp <= Date.now() / 1000) return null
    return { email: normalizedEmail(payload.email) }
  } catch {
    return null
  }
}

function requireAuth(request, response, next) {
  const session = sessionFromRequest(request)
  if (!session) return response.status(401).json({ error: 'Sign in with your email to continue.' })
  request.user = session
  next()
}

function otpHash(email, purpose, matchId, code) {
  return createHmac('sha256', jwtSecret).update(`${email}:${purpose}:${matchId ?? ''}:${code}`).digest('hex')
}

function findClaimMatch(matchId, email) {
  return database.prepare(`
    SELECT matches.*, lost.reporter_email AS owner_email
    FROM matches
    JOIN items AS lost ON lost.id = matches.lost_id
    WHERE matches.id = ? AND lower(lost.reporter_email) = ?
  `).get(matchId, email)
}

function publicItem(row) {
  return {
    id: row.id,
    type: row.type,
    title: row.title,
    description: row.description,
    happenedAt: row.happened_at,
    latitude: row.latitude,
    longitude: row.longitude,
    imagePath: row.image_path,
    publicSummary: row.public_summary,
    status: row.status,
    emailAlerts: Boolean(row.email_alerts),
    createdAt: row.created_at,
  }
}

const GUIDE_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    suggestedTitle: { type: 'string' },
    suggestedDescription: { type: 'string' },
    clarifyingTip: { type: 'string' },
    visualSummary: { type: 'string' },
    publicSummary: { type: 'string' },
    hiddenDetails: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          detail: { type: 'string' },
          question: { type: 'string' },
          acceptedAnswers: { type: 'array', items: { type: 'string' } },
        },
        required: ['detail', 'question', 'acceptedAnswers'],
        additionalProperties: false,
      },
    },
  },
  required: ['suggestedTitle', 'suggestedDescription', 'clarifyingTip', 'visualSummary', 'publicSummary', 'hiddenDetails'],
  additionalProperties: false,
}

async function analyzeImage(imageBuffer, mimeType, title, description, includeDetails) {
  if (!process.env.GEMINI_API_KEY) {
    return { summary: `${title}. ${description}`, details: [], status: 'needs_api_key' }
  }

  const client = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY })
  const imageBase64 = imageBuffer.toString('base64')
  const detailInstruction = includeDetails
    ? 'Also return exactly three details. Each detail must have: detail (a concrete, clearly visible micro-detail such as a scratch, sticker, or mark), question (a natural question that does not reveal the answer), and acceptedAnswers (2-4 short answer phrases).'
    : 'Do not return details.'
  const prompt = `Inspect this ${includeDetails ? 'found' : 'lost'} item photo. Return JSON with suggestedTitle (a short item name), suggestedDescription (a short description of visible general attributes), visualSummary (one sentence describing visible general attributes such as item type, color, shape, and material), and publicSummary (one sentence describing only the general item). ${detailInstruction} Do not infer identity, ownership, or facts not clearly visible. Item title: ${title || 'unspecified item'}. Report description: ${description || 'not provided yet'}.`
  const response = await client.models.generateContent({
    model: 'gemini-2.5-flash',
    contents: [
      { inlineData: { mimeType, data: imageBase64 } },
      { text: prompt },
    ],
    config: { responseMimeType: 'application/json' },
  })
  const parsed = JSON.parse(response.text ?? '{}')
  const details = includeDetails && Array.isArray(parsed.details) ? parsed.details.slice(0, 3) : []
  if ((includeDetails && details.length !== 3) || details.some((detail) => !detail.detail || !detail.question)) {
    return { summary: parsed.publicSummary || `${title}. ${description}`, visualSummary: parsed.visualSummary || '', details: [], status: 'analysis_failed' }
  }
  return {
    summary: String(parsed.publicSummary || title).slice(0, 500),
    visualSummary: String(parsed.visualSummary || parsed.publicSummary || title).slice(0, 500),
    suggestedTitle: String(parsed.suggestedTitle || title || '').slice(0, 100),
    suggestedDescription: String(parsed.suggestedDescription || parsed.publicSummary || description || '').slice(0, 1200),
    details: details.map((detail) => ({
      detail: String(detail.detail).slice(0, 300),
      question: String(detail.question).slice(0, 300),
      acceptedAnswers: Array.isArray(detail.acceptedAnswers)
        ? detail.acceptedAnswers.map((answer) => String(answer).slice(0, 120)).slice(0, 4)
        : [String(detail.detail).slice(0, 120)],
    })),
    status: 'analyzed',
  }
}

app.get('/api/health', (_request, response) => response.json({ ok: true }))

app.get('/api/auth/me', requireAuth, (request, response) => {
  response.json({ user: { email: request.user.email } })
})

app.post('/api/auth/send-otp', async (request, response) => {
  const purpose = request.body.purpose === 'claim' ? 'claim' : 'login'
  const session = purpose === 'claim' ? sessionFromRequest(request) : null
  if (purpose === 'claim' && !session) return response.status(401).json({ error: 'Sign in before verifying a claim.' })
  const email = purpose === 'claim' ? session.email : normalizedEmail(request.body.email)
  const matchId = purpose === 'claim' ? String(request.body.matchId ?? '') : null
  if (!validEmail(email)) return response.status(400).json({ error: 'Enter a valid email address.' })
  if (purpose === 'claim' && !findClaimMatch(matchId, email)) {
    return response.status(403).json({ error: 'This account does not own the Lost report for that match.' })
  }

  const recentCount = database.prepare(`
    SELECT COUNT(*) AS count FROM auth_otps
    WHERE email = ? AND purpose = ? AND created_at >= ?
  `).get(email, purpose, new Date(Date.now() - 15 * 60 * 1000).toISOString()).count
  if (recentCount >= 5) return response.status(429).json({ error: 'Too many codes requested. Try again in 15 minutes.' })

  const now = new Date().toISOString()
  database.prepare(`
    UPDATE auth_otps SET consumed_at = ?
    WHERE email = ? AND purpose = ? AND consumed_at IS NULL
      AND ((match_id = ?) OR (match_id IS NULL AND ? IS NULL))
  `).run(now, email, purpose, matchId, matchId)
  const otpId = randomUUID()
  const code = String(randomInt(100000, 1000000))
  const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString()
  database.prepare(`
    INSERT INTO auth_otps (id, email, purpose, match_id, code_hash, expires_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(otpId, email, purpose, matchId, otpHash(email, purpose, matchId, code), expiresAt, now)

  if (mailTransport) {
    try {
      await mailTransport.sendMail({
        from: process.env.SMTP_FROM,
        to: email,
        subject: purpose === 'claim' ? 'Confirm your Lost & Found claim' : 'Your Lost & Found sign-in code',
        text: `Your verification code is ${code}. It expires in 5 minutes. If you did not request it, you can ignore this message.`,
      })
    } catch (error) {
      database.prepare('UPDATE auth_otps SET consumed_at = ? WHERE id = ?').run(new Date().toISOString(), otpId)
      console.error('OTP email delivery failed:', error.message)
      return response.status(502).json({ error: 'Could not deliver the verification email. Try again shortly.' })
    }
    return response.json({ sent: true, expiresInSeconds: 300, delivery: 'email' })
  }

  if (process.env.NODE_ENV === 'production') {
    database.prepare('UPDATE auth_otps SET consumed_at = ? WHERE id = ?').run(new Date().toISOString(), otpId)
    return response.status(503).json({ error: 'Email delivery is not configured.' })
  }

  console.info(`Local demo OTP issued for ${email} (${purpose}).`)
  response.json({ sent: true, expiresInSeconds: 300, delivery: 'demo', demoOtp: code })
})

app.post('/api/auth/verify-otp', async (request, response) => {
  const purpose = request.body.purpose === 'claim' ? 'claim' : 'login'
  const session = purpose === 'claim' ? sessionFromRequest(request) : null
  if (purpose === 'claim' && !session) return response.status(401).json({ error: 'Sign in before verifying a claim.' })
  const email = purpose === 'claim' ? session.email : normalizedEmail(request.body.email)
  const matchId = purpose === 'claim' ? String(request.body.matchId ?? '') : null
  const code = String(request.body.code ?? '').replace(/\D/g, '').slice(0, 6)
  if (!validEmail(email) || code.length !== 6) return response.status(400).json({ error: 'Enter the 6-digit code sent to your email.' })
  if (purpose === 'claim' && !findClaimMatch(matchId, email)) {
    return response.status(403).json({ error: 'This account does not own the Lost report for that match.' })
  }

  const otp = database.prepare(`
    SELECT * FROM auth_otps
    WHERE email = ? AND purpose = ? AND consumed_at IS NULL
      AND ((match_id = ?) OR (match_id IS NULL AND ? IS NULL))
    ORDER BY created_at DESC LIMIT 1
  `).get(email, purpose, matchId, matchId)
  if (!otp || Date.parse(otp.expires_at) <= Date.now()) {
    return response.status(400).json({ error: 'That code has expired. Request a new one.' })
  }
  if (otp.attempts >= 5) return response.status(429).json({ error: 'Too many incorrect codes. Request a new one.' })

  const actualHash = Buffer.from(otpHash(email, purpose, matchId, code), 'hex')
  const expectedHash = Buffer.from(otp.code_hash, 'hex')
  if (actualHash.length !== expectedHash.length || !timingSafeEqual(actualHash, expectedHash)) {
    database.prepare('UPDATE auth_otps SET attempts = attempts + 1 WHERE id = ?').run(otp.id)
    return response.status(400).json({ error: 'That code does not match. Check it and try again.' })
  }
  database.prepare('UPDATE auth_otps SET consumed_at = ? WHERE id = ?').run(new Date().toISOString(), otp.id)

  if (purpose === 'login') {
    const signed = signSession(email)
    return response.json({ token: signed.token, expiresAt: signed.expiresAt, user: { email } })
  }

  const match = database.prepare('SELECT * FROM matches WHERE id = ?').get(matchId)
  const found = database.prepare('SELECT reporter_name, reporter_email FROM items WHERE id = ?').get(match.found_id)
  const claimId = randomUUID()
  const handoverToken = randomBytes(24).toString('base64url')
  const handoverExpiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
  database.prepare(`
    INSERT INTO claims (
      id, match_id, claimant_email, status, handover_token_hash, expires_at, created_at
    ) VALUES (?, ?, ?, 'verified', ?, ?, ?)
  `).run(
    claimId, matchId, email,
    createHash('sha256').update(handoverToken).digest('hex'),
    handoverExpiresAt, new Date().toISOString(),
  )
  const handoverUrl = `${process.env.PUBLIC_APP_URL ?? 'http://localhost:5173'}/?handover=${encodeURIComponent(handoverToken)}`
  const handoverQr = await QRCode.toDataURL(handoverUrl, { errorCorrectionLevel: 'M', margin: 1, width: 220 })
  return response.json({
    verified: true,
    contact: { name: found.reporter_name, email: found.reporter_email },
    handoverQr,
    expiresAt: handoverExpiresAt,
  })
})

app.get('/api/agent/events', (_request, response) => {
  const events = database.prepare(`
    SELECT id, event_type AS eventType, message, created_at AS createdAt
    FROM agent_events
    ORDER BY id DESC
    LIMIT 50
  `).all().reverse()
  response.json({ geminiConfigured: Boolean(process.env.GEMINI_API_KEY), events })
})

app.get('/api/geocode', async (request, response) => {
  const query = String(request.query.q ?? '').trim().slice(0, 180)
  if (query.length < 3) return response.status(400).json({ error: 'Search for a place using at least 3 characters.' })
  const cacheKey = query.toLowerCase()
  const cached = geocodeCache.get(cacheKey)
  if (cached && cached.expiresAt > Date.now()) return response.json(cached.results)

  const requestSlot = Math.max(Date.now(), nextGeocodeSlot)
  nextGeocodeSlot = requestSlot + 1000
  const wait = requestSlot - Date.now()
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))

  try {
    const url = new URL('https://nominatim.openstreetmap.org/search')
    url.search = new URLSearchParams({ q: query, format: 'jsonv2', limit: '5', addressdetails: '0' })
    const upstream = await fetch(url, {
      headers: {
        Accept: 'application/json',
        'Accept-Language': 'en',
        'User-Agent': process.env.NOMINATIM_USER_AGENT ?? 'LostAndFoundDetective/1.0 (http://localhost:5173)',
      },
      signal: AbortSignal.timeout(8000),
    })
    if (!upstream.ok) return response.status(502).json({ error: 'Place search is temporarily unavailable.' })
    const results = (await upstream.json()).slice(0, 5).map((place) => ({
      latitude: Number(place.lat),
      longitude: Number(place.lon),
      label: String(place.display_name).slice(0, 240),
    })).filter((place) => Number.isFinite(place.latitude) && Number.isFinite(place.longitude))
    geocodeCache.set(cacheKey, { results, expiresAt: Date.now() + 10 * 60 * 1000 })
    response.json(results)
  } catch (error) {
    console.error('Nominatim lookup failed:', error.message)
    response.status(502).json({ error: 'Place search is temporarily unavailable. You can still drop a pin on the map.' })
  }
})

app.get('/api/items', (request, response) => {
  const type = ['lost', 'found'].includes(request.query.type) ? request.query.type : null
  const rows = type
    ? database.prepare('SELECT * FROM items WHERE type = ? AND status = ? ORDER BY created_at DESC').all(type, 'open')
    : database.prepare("SELECT * FROM items WHERE status = 'open' ORDER BY created_at DESC").all()
  response.json(rows.map(publicItem))
})

app.get('/api/matches', (_request, response) => {
  response.json(getPublicMatches())
})

app.get('/api/notifications', (request, response) => {
  const email = String(request.query.email ?? '').trim().toLowerCase()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return response.status(400).json({ error: 'A valid email is required.' })
  const notifications = database.prepare(`
    SELECT id, match_id AS matchId, item_id AS itemId, message,
      created_at AS createdAt, read_at AS readAt
    FROM notifications
    WHERE lower(recipient_email) = ?
    ORDER BY created_at DESC
    LIMIT 30
  `).all(email)
  response.json(notifications)
})

app.post('/api/notifications/:id/read', (request, response) => {
  const email = String(request.body.email ?? '').trim().toLowerCase()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return response.status(400).json({ error: 'A valid email is required.' })
  const result = database.prepare(`
    UPDATE notifications SET read_at = ?
    WHERE id = ? AND lower(recipient_email) = ? AND read_at IS NULL
  `).run(new Date().toISOString(), request.params.id, email)
  response.json({ updated: result.changes > 0 })
})

app.post('/api/ai/guide', suggestionUpload.single('image'), async (request, response) => {
  const type = request.body.type
  const title = String(request.body.title ?? '').trim().slice(0, 100)
  const description = String(request.body.description ?? '').trim().slice(0, 1200)
  if (!['lost', 'found'].includes(type)) return response.status(400).json({ error: 'Choose Lost or Found before requesting guidance.' })
  if (!request.file && description.length < 5) return response.status(400).json({ error: 'Add a photo or a short description for guidance.' })
  if (!process.env.GEMINI_API_KEY) return response.status(503).json({ error: 'Add GEMINI_API_KEY to enable the AI guide.' })

  try {
    const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY })
    const existingId = String(request.body.draftId ?? '')
    const existing = existingId
      ? database.prepare('SELECT * FROM ai_drafts WHERE id = ? AND type = ?').get(existingId, type)
      : null
    const contents = []
    if (request.file) contents.push({ inlineData: { mimeType: request.file.mimetype, data: request.file.buffer.toString('base64') } })
    contents.push({ text: `You are a Lost & Found intake guide. Suggest a concise item title and public description using only supplied evidence. Give exactly one brief clarifyingTip that would improve a vague report; if the report is already clear, suggest one useful optional detail to add. For Found reports, extract up to three concrete hiddenDetails from the uploaded photo only; never use typed text as quiz answers. If no photo is attached, return an empty hiddenDetails array and ask for a clear photo in the clarifyingTip. Never invent scratches, stickers, colors, or marks. Each hidden detail needs detail, a non-leading question, and 2-4 acceptedAnswers. If photo evidence is insufficient, return fewer details and ask for a clearer photo. Hidden details must never appear in suggestedDescription, publicSummary, visualSummary, or clarifyingTip.\nReport type: ${type}\nCurrent title: ${title || '(empty)'}\nCurrent description: ${description || '(empty)'}` })
    const generated = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents,
      config: { responseMimeType: 'application/json', responseJsonSchema: GUIDE_RESPONSE_SCHEMA },
    })
    const parsed = JSON.parse(generated.text ?? '{}')
    const hiddenDetails = type === 'found' && request.file && Array.isArray(parsed.hiddenDetails)
      ? parsed.hiddenDetails.slice(0, 3).filter((detail) => detail?.detail && detail?.question).map((detail) => ({
        detail: String(detail.detail).slice(0, 300),
        question: String(detail.question).slice(0, 300),
        acceptedAnswers: Array.isArray(detail.acceptedAnswers) ? detail.acceptedAnswers.map((answer) => String(answer).slice(0, 120)).slice(0, 4) : [],
      }))
      : []
    const keepExistingDetails = !request.file && existing && type === 'found'
      ? JSON.parse(existing.hidden_details_json)
      : hiddenDetails
    const draftId = existing?.id ?? randomUUID()
    const updatedAt = new Date().toISOString()
    const suggestedTitle = String(parsed.suggestedTitle || title).slice(0, 100)
    const suggestedDescription = String(parsed.suggestedDescription || description).slice(0, 1200)
    const clarifyingTip = String(parsed.clarifyingTip || 'Add one distinctive detail that would help someone recognize the item.').slice(0, 300)
    database.prepare(`
      INSERT INTO ai_drafts (
        id, type, suggested_title, suggested_description, clarifying_tip,
        visual_summary, public_summary, hidden_details_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        suggested_title = excluded.suggested_title,
        suggested_description = excluded.suggested_description,
        clarifying_tip = excluded.clarifying_tip,
        visual_summary = excluded.visual_summary,
        public_summary = excluded.public_summary,
        hidden_details_json = excluded.hidden_details_json,
        updated_at = excluded.updated_at
    `).run(
      draftId, type, suggestedTitle, suggestedDescription, clarifyingTip,
      String(parsed.visualSummary || '').slice(0, 500), String(parsed.publicSummary || '').slice(0, 500),
      JSON.stringify(keepExistingDetails), updatedAt,
    )
    response.json({ draftId, suggestedTitle, suggestedDescription, clarifyingTip })
  } catch (error) {
    console.error('AI guide failed:', error.message)
    response.status(502).json({ error: 'The AI guide could not analyze that input. Continue with your own details.' })
  }
})

app.post('/api/analyze-image', suggestionUpload.single('image'), async (request, response) => {
  if (!request.file) return response.status(400).json({ error: 'Choose an image to analyze.' })
  if (!process.env.GEMINI_API_KEY) return response.status(503).json({ error: 'Add GEMINI_API_KEY to enable photo suggestions.' })
  try {
    const analysis = await analyzeImage(
      request.file.buffer,
      request.file.mimetype,
      String(request.body.title ?? '').trim(),
      String(request.body.description ?? '').trim(),
      false,
    )
    if (analysis.status !== 'analyzed') return response.status(502).json({ error: 'Could not produce photo suggestions. You can continue without them.' })
    response.json({ suggestedTitle: analysis.suggestedTitle, suggestedDescription: analysis.suggestedDescription })
  } catch (error) {
    console.error('Gemini suggestion analysis failed:', error.message)
    response.status(502).json({ error: 'Could not analyze this photo. You can continue without suggestions.' })
  }
})

app.post('/api/items', requireAuth, upload.single('image'), async (request, response) => {
  const { type, title, description, happenedAt, latitude, longitude, reporterName, emailAlerts, aiDraftId } = request.body
  const reporterEmail = request.user.email
  const parsedDate = Date.parse(happenedAt)
  const lat = Number(latitude)
  const lng = Number(longitude)
  if (!request.file) return response.status(400).json({ error: 'An item photo is required.' })
  if (!['lost', 'found'].includes(type) || !title?.trim() || !description?.trim()) {
    return response.status(400).json({ error: 'Choose Lost or Found and complete the item details.' })
  }
  if (!Number.isFinite(parsedDate) || !Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
    return response.status(400).json({ error: 'Enter a valid time and map location.' })
  }
  if (!reporterName?.trim()) {
    return response.status(400).json({ error: 'Enter your name.' })
  }

  let draft = aiDraftId
    ? database.prepare('SELECT * FROM ai_drafts WHERE id = ? AND type = ?').get(aiDraftId, type)
    : null
  let analysis = draft ? {
    summary: draft.public_summary || `${title.trim()}. ${description.trim()}`,
    visualSummary: draft.visual_summary || `${title.trim()}. ${description.trim()}`,
    details: JSON.parse(draft.hidden_details_json),
    status: 'analyzed',
  } : { summary: `${title.trim()}. ${description.trim()}`, visualSummary: `${title.trim()}. ${description.trim()}`, details: [], status: 'needs_api_key' }
  if (type === 'found' && analysis.details.length !== 3 && process.env.GEMINI_API_KEY) {
    try {
      analysis = await analyzeImage(readFileSync(request.file.path), request.file.mimetype, title.trim(), description.trim(), true)
    } catch (error) {
      console.error('Gemini hidden detail extraction failed:', error.message)
      analysis = { ...analysis, details: [], status: 'analysis_failed' }
    }
  } else if (type === 'lost' && !draft && process.env.GEMINI_API_KEY) {
    try {
      analysis = await analyzeImage(readFileSync(request.file.path), request.file.mimetype, title.trim(), description.trim(), false)
    } catch (error) {
      console.error('Gemini visual analysis failed:', error.message)
      analysis = { ...analysis, status: 'analysis_failed' }
    }
  }

  const id = randomUUID()
  database.prepare(`
    INSERT INTO items (
      id, type, title, description, happened_at, latitude, longitude,
      image_path, public_summary, visual_summary, secret_details_json, reporter_name,
      reporter_email, email_alerts, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, type, title.trim(), description.trim(), new Date(parsedDate).toISOString(), lat, lng,
    `/uploads/${request.file.filename}`, analysis.summary, analysis.visualSummary, JSON.stringify(analysis.details),
    reporterName.trim(), reporterEmail.trim(), emailAlerts === 'true' ? 1 : 0, new Date().toISOString(),
  )
  if (aiDraftId) database.prepare('DELETE FROM ai_drafts WHERE id = ?').run(aiDraftId)
  response.status(201).json({ item: publicItem(database.prepare('SELECT * FROM items WHERE id = ?').get(id)), analysisStatus: analysis.status })
  if (process.env.GEMINI_API_KEY) {
    logAgentEvent('request_queued', `New ${type.toUpperCase()} report “${title.trim()}” queued for autonomous matching.`)
    setImmediate(() => runDetectiveAgent(id).catch((error) => {
      logAgentEvent('agent_error', `Detective scan failed for “${title.trim()}”: ${error.message}`)
      console.error('Detective agent failed:', error.message)
    }))
  } else {
    logAgentEvent('local_scan', `New ${type.toUpperCase()} report “${title.trim()}” logged. Add GEMINI_API_KEY to enable autonomous AI scanning.`)
    refreshMatches()
  }
})

app.post('/api/handovers/redeem', (request, response) => {
  const token = String(request.body.token ?? '')
  const tokenHash = createHash('sha256').update(token).digest('hex')
  const claim = database.prepare(`
    SELECT id, expires_at FROM claims
    WHERE handover_token_hash = ? AND status = 'verified'
  `).get(tokenHash)
  if (!claim || Date.parse(claim.expires_at) < Date.now()) {
    return response.status(400).json({ error: 'This handover code is invalid or expired.' })
  }
  database.prepare("UPDATE claims SET status = 'completed' WHERE id = ?").run(claim.id)
  response.json({ completed: true })
})

app.use(express.static(distDirectory))
app.get('/{*splat}', (request, response) => {
  if (request.path === '/api' || request.path.startsWith('/api/')) {
    return response.status(404).json({ error: 'API route not found.' })
  }
  response.sendFile(path.join(distDirectory, 'index.html'))
})

app.use((error, _request, response, _next) => {
  console.error(error)
  const status = error instanceof multer.MulterError ? 400 : 500
  response.status(status).json({ error: error.message || 'Something went wrong.' })
})

refreshMatches()
app.listen(port, () => {
  logAgentEvent('service_ready', process.env.GEMINI_API_KEY
    ? 'AI Detective Agent is online and waiting for new reports.'
    : 'AI Detective Assistant is ready; autonomous Gemini scans need GEMINI_API_KEY.')
  console.log(`Lost & Found Detective API listening on http://localhost:${port}`)
})