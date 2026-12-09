import { randomUUID } from 'node:crypto'
import { GoogleGenAI } from '@google/genai'
import { database } from './database.js'
import { logAgentEvent } from './agentEvents.js'

const MAX_DISTANCE_METERS = 3000
const MAX_CANDIDATES = 20

export function haversineDistanceMeters(first, second) {
  const radians = (degrees) => (degrees * Math.PI) / 180
  const latitudeDelta = radians(second.latitude - first.latitude)
  const longitudeDelta = radians(second.longitude - first.longitude)
  const value = Math.sin(latitudeDelta / 2) ** 2
    + Math.cos(radians(first.latitude)) * Math.cos(radians(second.latitude))
      * Math.sin(longitudeDelta / 2) ** 2
  return 6371000 * 2 * Math.atan2(Math.sqrt(value), Math.sqrt(1 - value))
}

function isValidTimePair(first, second) {
  const lost = first.type === 'lost' ? first : second
  const found = first.type === 'found' ? first : second
  return Date.parse(found.happened_at) > Date.parse(lost.happened_at)
}

function agentSchema(candidateIds) {
  return {
    type: 'object',
    properties: {
      matches: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            candidateId: { type: 'string', enum: candidateIds },
            confidenceScore: { type: 'integer', minimum: 0, maximum: 100 },
            reasoning: { type: 'string' },
          },
          required: ['candidateId', 'confidenceScore', 'reasoning'],
          additionalProperties: false,
        },
      },
    },
    required: ['matches'],
    additionalProperties: false,
  }
}

function createMatch(candidate, newItem, confidenceScore, reasoning, distanceMeters) {
  const lost = candidate.type === 'lost' ? candidate : newItem
  const found = candidate.type === 'found' ? candidate : newItem
  const matchId = randomUUID()
  const createdAt = new Date().toISOString()
  database.prepare(`
    INSERT INTO matches (id, lost_id, found_id, score, created_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(lost_id, found_id) DO UPDATE SET score = excluded.score
  `).run(matchId, lost.id, found.id, confidenceScore / 100, createdAt)

  const match = database.prepare('SELECT id FROM matches WHERE lost_id = ? AND found_id = ?').get(lost.id, found.id)
  const insertNotification = database.prepare(`
    INSERT INTO notifications (id, recipient_email, match_id, item_id, message, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(recipient_email, match_id) DO NOTHING
  `)
  const explanation = reasoning.trim().slice(0, 180) || 'The item details, timing, and location look promising.'
  const distanceLabel = `${Math.round(distanceMeters)}m away`
  insertNotification.run(randomUUID(), lost.reporter_email, match.id, lost.id, `Found ${distanceLabel} from your Lost report “${lost.title}”. ${explanation}`, createdAt)
  insertNotification.run(randomUUID(), found.reporter_email, match.id, found.id, `A possible owner match is ${distanceLabel} from your Found report “${found.title}”. ${explanation}`, createdAt)
  return match.id
}

export async function runDetectiveAgent(itemId) {
  if (!process.env.GEMINI_API_KEY) {
    logAgentEvent('agent_paused', 'Autonomous matching is paused until GEMINI_API_KEY is configured.')
    return { status: 'needs_api_key', matches: 0 }
  }
  const item = database.prepare("SELECT * FROM items WHERE id = ? AND status = 'open'").get(itemId)
  if (!item) return { status: 'missing_item', matches: 0 }
  logAgentEvent('scan_started', `Scanning ${item.type.toUpperCase()} report “${item.title}” against nearby opposite-type reports.`)

  const oppositeType = item.type === 'lost' ? 'found' : 'lost'
  const candidates = database.prepare("SELECT * FROM items WHERE type = ? AND status = 'open'").all(oppositeType)
    .map((candidate) => ({
      ...candidate,
      distanceMeters: haversineDistanceMeters(item, candidate),
    }))
    .filter((candidate) => candidate.distanceMeters <= MAX_DISTANCE_METERS && isValidTimePair(item, candidate))
    .sort((first, second) => first.distanceMeters - second.distanceMeters)
    .slice(0, MAX_CANDIDATES)

  if (!candidates.length) {
    logAgentEvent('scan_empty', `No time-valid opposite-type reports within 3 km of “${item.title}”.`)
    return { status: 'no_candidates', matches: 0 }
  }
  logAgentEvent('candidates_found', `Comparing ${candidates.length} eligible report${candidates.length === 1 ? '' : 's'} within 3 km; nearest is ${Math.round(candidates[0].distanceMeters)} m away.`)

  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY })
  const newItem = {
    id: item.id,
    type: item.type,
    title: item.title,
    description: item.description,
    visualSummary: item.visual_summary,
    happenedAt: item.happened_at,
    location: { latitude: item.latitude, longitude: item.longitude },
  }
  const candidateDetails = candidates.map((candidate) => ({
    id: candidate.id,
    type: candidate.type,
    title: candidate.title,
    description: candidate.description,
    visualSummary: candidate.visual_summary,
    happenedAt: candidate.happened_at,
    distanceMeters: Math.round(candidate.distanceMeters),
  }))
  const response = await ai.models.generateContent({
    model: 'gemini-2.5-flash',
    contents: `You are a careful lost-and-found matching agent. Compare this new report to the supplied opposite-type candidates using item identity, visual attributes, description, valid time order, and proximity. Candidates are sorted by Haversine distance and are all within 3,000 meters. Prioritize nearer candidates when evidence is otherwise similar. Only return candidates with confidenceScore >= 75. Do not use or infer private ownership details. Return an empty matches array when no candidate is sufficiently likely. Keep reasoning concise and grounded in supplied evidence.\nNEW REPORT:\n${JSON.stringify(newItem)}\nCANDIDATES:\n${JSON.stringify(candidateDetails)}`,
    config: {
      responseMimeType: 'application/json',
      responseJsonSchema: agentSchema(candidates.map((candidate) => candidate.id)),
    },
  })

  const parsed = JSON.parse(response.text ?? '{}')
  const allowedIds = new Set(candidates.map((candidate) => candidate.id))
  const accepted = (Array.isArray(parsed.matches) ? parsed.matches : [])
    .filter((match) => allowedIds.has(match.candidateId) && Number.isFinite(match.confidenceScore) && match.confidenceScore >= 75)
  if (!accepted.length) logAgentEvent('scan_complete', `Scan complete for “${item.title}”; no candidate reached 75% confidence.`)
  let created = 0
  for (const match of accepted) {
    const candidate = candidates.find((entry) => entry.id === match.candidateId)
    if (candidate && isValidTimePair(item, candidate)) {
      createMatch(candidate, item, Math.min(100, Math.round(match.confidenceScore)), match.reasoning ?? '', candidate.distanceMeters)
      const otherTitle = candidate.title
      logAgentEvent('match_created', `Possible match: “${item.title}” and “${otherTitle}” at ${Math.round(candidate.distanceMeters)} m (${Math.round(match.confidenceScore)}% confidence).`)
      created += 1
    }
  }
  return { status: 'complete', matches: created }
}