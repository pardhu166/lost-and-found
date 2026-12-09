import { randomUUID } from 'node:crypto'
import { database } from './database.js'

function words(value) {
  return new Set(String(value).toLowerCase().match(/[a-z0-9]+/g) ?? [])
}

function textSimilarity(left, right) {
  const leftWords = words(left)
  const rightWords = words(right)
  if (!leftWords.size || !rightWords.size) return 0
  const shared = [...leftWords].filter((word) => rightWords.has(word)).length
  return shared / new Set([...leftWords, ...rightWords]).size
}

function distanceInKm(first, second) {
  const radians = (degrees) => (degrees * Math.PI) / 180
  const latitudeDelta = radians(second.latitude - first.latitude)
  const longitudeDelta = radians(second.longitude - first.longitude)
  const value = Math.sin(latitudeDelta / 2) ** 2
    + Math.cos(radians(first.latitude)) * Math.cos(radians(second.latitude))
      * Math.sin(longitudeDelta / 2) ** 2
  return 6371 * 2 * Math.atan2(Math.sqrt(value), Math.sqrt(1 - value))
}

export function refreshMatches() {
  const items = database.prepare("SELECT * FROM items WHERE status = 'open'").all()
  const lostItems = items.filter((item) => item.type === 'lost')
  const foundItems = items.filter((item) => item.type === 'found')
  const upsert = database.prepare(`
    INSERT INTO matches (id, lost_id, found_id, score, created_at)
    VALUES (@id, @lostId, @foundId, @score, @createdAt)
    ON CONFLICT(lost_id, found_id) DO UPDATE SET score = excluded.score
  `)

  const updateMatches = database.transaction(() => {
    for (const lost of lostItems) {
      for (const found of foundItems) {
        if (Date.parse(found.happened_at) <= Date.parse(lost.happened_at)) continue

        const distance = distanceInKm(lost, found)
        if (distance > 35) continue

        const textScore = textSimilarity(`${lost.title} ${lost.description}`, `${found.title} ${found.description}`)
        const visualScore = textSimilarity(lost.visual_summary, found.visual_summary)
        const locationScore = Math.max(0, 1 - distance / 35)
        const score = textScore * 0.45 + visualScore * 0.3 + locationScore * 0.25
        if (score < 0.2) continue

        upsert.run({
          id: randomUUID(),
          lostId: lost.id,
          foundId: found.id,
          score,
          createdAt: new Date().toISOString(),
        })
      }
    }
  })

  updateMatches()
}

export function getPublicMatches() {
  const rows = database.prepare(`
    SELECT matches.id, matches.score,
      lost.id AS lost_id, lost.title AS lost_title, lost.description AS lost_description,
      lost.happened_at AS lost_happened_at, lost.latitude AS lost_latitude,
      lost.longitude AS lost_longitude, lost.image_path AS lost_image_path,
      lost.public_summary AS lost_public_summary,
      found.id AS found_id, found.title AS found_title, found.description AS found_description,
      found.happened_at AS found_happened_at, found.latitude AS found_latitude,
      found.longitude AS found_longitude, found.image_path AS found_image_path,
      found.public_summary AS found_public_summary
    FROM matches
    JOIN items AS lost ON lost.id = matches.lost_id
    JOIN items AS found ON found.id = matches.found_id
    WHERE lost.status = 'open' AND found.status = 'open'
    ORDER BY matches.score DESC, matches.created_at DESC
  `).all()

  return rows.map((row) => ({
    id: row.id,
    score: Math.round(row.score * 100),
    lost: {
      id: row.lost_id,
      type: 'lost',
      title: row.lost_title,
      description: row.lost_description,
      happenedAt: row.lost_happened_at,
      latitude: row.lost_latitude,
      longitude: row.lost_longitude,
      imagePath: row.lost_image_path,
      publicSummary: row.lost_public_summary,
    },
    found: {
      id: row.found_id,
      type: 'found',
      title: row.found_title,
      description: row.found_description,
      happenedAt: row.found_happened_at,
      latitude: row.found_latitude,
      longitude: row.found_longitude,
      imagePath: row.found_image_path,
      publicSummary: row.found_public_summary,
    },
  }))
}