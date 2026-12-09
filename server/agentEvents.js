import { database } from './database.js'

export function logAgentEvent(eventType, message) {
  const createdAt = new Date().toISOString()
  const result = database.prepare(`
    INSERT INTO agent_events (event_type, message, created_at)
    VALUES (?, ?, ?)
  `).run(eventType, String(message).slice(0, 500), createdAt)
  database.prepare(`
    DELETE FROM agent_events
    WHERE id NOT IN (SELECT id FROM agent_events ORDER BY id DESC LIMIT 200)
  `).run()
  return { id: Number(result.lastInsertRowid), eventType, message, createdAt }
}