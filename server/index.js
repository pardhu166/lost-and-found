import 'dotenv/config'
import { randomUUID, createHash, randomBytes } from 'node:crypto'
import { readFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import express from 'express'
import cors from 'cors'
import multer from 'multer'
import QRCode from 'qrcode'
import { GoogleGenAI } from '@google/genai'
import { database } from './database.js'
import { getPublicMatches, refreshMatches } from './matching.js'
import { runDetectiveAgent } from './detective.js'
import { logAgentEvent } from './agentEvents.js'

const app = express()
const port = Number(process.env.PORT ?? 3001)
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

function normalizeAnswer(value) {
  return String(value).toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9 ]/g, ' ').trim().replace(/\s+/g, ' ')
}

function isCorrectAnswer(answer, detail) {
  const normalizedAnswer = normalizeAnswer(answer)
  if (!normalizedAnswer) return false
  const candidates = detail.acceptedAnswers?.length ? detail.acceptedAnswers : [detail.detail]
  return candidates.some((candidate) => {
    const normalizedCandidate = normalizeAnswer(candidate)
    if (normalizedCandidate.includes(normalizedAnswer) && normalizedAnswer.split(' ').length >= 2) return true
    if (normalizedAnswer.includes(normalizedCandidate)) return true
    const answerWords = new Set(normalizedAnswer.split(' ').filter((word) => word.length > 2))
    const candidateWords = new Set(normalizedCandidate.split(' ').filter((word) => word.length > 2))
    if (answerWords.size < 2 || !candidateWords.size) return false
    const shared = [...answerWords].filter((word) => candidateWords.has(word)).length
    return shared / candidateWords.size >= 0.6
  })
}

app.get('/api/health', (_request, response) => response.json({ ok: true }))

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

app.post('/api/items', upload.single('image'), async (request, response) => {
  const { type, title, description, happenedAt, latitude, longitude, reporterName, reporterEmail, emailAlerts, aiDraftId } = request.body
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
  if (!reporterName?.trim() || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(reporterEmail ?? '')) {
    return response.status(400).json({ error: 'Enter your name and a valid email address.' })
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

app.post('/api/claims', (request, response) => {
  const { matchId, claimantName, claimantEmail } = request.body
  const match = database.prepare('SELECT * FROM matches WHERE id = ?').get(matchId)
  if (!match) return response.status(404).json({ error: 'That match is no longer available.' })
  if (!claimantName?.trim() || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(claimantEmail ?? '')) {
    return response.status(400).json({ error: 'Enter your name and a valid email address.' })
  }
  const recentAttempts = database.prepare(`
    SELECT COUNT(*) AS count FROM claims
    WHERE match_id = ? AND lower(claimant_email) = lower(?)
      AND created_at >= ?
  `).get(matchId, claimantEmail.trim(), new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()).count
  if (recentAttempts >= 3) return response.status(429).json({ error: 'Too many verification attempts. Try again tomorrow.' })
  const found = database.prepare('SELECT * FROM items WHERE id = ?').get(match.found_id)
  const details = JSON.parse(found.secret_details_json)
  if (details.length !== 3) {
    return response.status(409).json({ error: 'This report is not ready for verification yet. The finder may need to add a Gemini API key and re-report the item.' })
  }

  const id = randomUUID()
  const questions = details.map((detail) => detail.question)
  database.prepare(`
    INSERT INTO claims (id, match_id, claimant_name, claimant_email, questions_json, expected_details_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, matchId, claimantName.trim(), claimantEmail.trim(), JSON.stringify(questions), JSON.stringify(details), new Date().toISOString())
  response.status(201).json({ claimId: id, questions })
})

app.post('/api/claims/:id/answer', async (request, response) => {
  const claim = database.prepare('SELECT * FROM claims WHERE id = ?').get(request.params.id)
  if (!claim || claim.status !== 'pending') return response.status(404).json({ error: 'This verification session is unavailable.' })
  const answers = JSON.parse(claim.answers_json)
  const details = JSON.parse(claim.expected_details_json)
  if (answers.length >= details.length) return response.status(409).json({ error: 'All verification questions have been answered.' })
  const answer = String(request.body.answer ?? '').trim().slice(0, 500)
  if (!answer) return response.status(400).json({ error: 'Enter an answer to continue.' })

  const correct = isCorrectAnswer(answer, details[answers.length])
  answers.push({ answer, correct })
  const correctCount = answers.filter((entry) => entry.correct).length
  const complete = answers.length === details.length
  if (!complete) {
    database.prepare('UPDATE claims SET answers_json = ?, correct_count = ? WHERE id = ?')
      .run(JSON.stringify(answers), correctCount, claim.id)
    return response.json({ correct, answered: answers.length, correctCount, complete: false })
  }

  if (correctCount < 2) {
    database.prepare("UPDATE claims SET answers_json = ?, correct_count = ?, status = 'failed' WHERE id = ?")
      .run(JSON.stringify(answers), correctCount, claim.id)
    return response.json({ correct, answered: answers.length, correctCount, complete: true, passed: false })
  }

  const token = randomBytes(24).toString('base64url')
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
  const tokenHash = createHash('sha256').update(token).digest('hex')
  database.prepare(`
    UPDATE claims SET answers_json = ?, correct_count = ?, status = 'verified',
      handover_token_hash = ?, expires_at = ? WHERE id = ?
  `).run(JSON.stringify(answers), correctCount, tokenHash, expiresAt, claim.id)

  const match = database.prepare('SELECT found_id FROM matches WHERE id = ?').get(claim.match_id)
  const found = database.prepare('SELECT reporter_name, reporter_email FROM items WHERE id = ?').get(match.found_id)
  const handoverUrl = `${process.env.PUBLIC_APP_URL ?? 'http://localhost:5173'}/?handover=${encodeURIComponent(token)}`
  const qrCode = await QRCode.toDataURL(handoverUrl, { errorCorrectionLevel: 'M', margin: 1, width: 220 })
  return response.json({
    correct,
    answered: answers.length,
    correctCount,
    complete: true,
    passed: true,
    contact: { name: found.reporter_name, email: found.reporter_email },
    handoverQr: qrCode,
    expiresAt,
  })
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