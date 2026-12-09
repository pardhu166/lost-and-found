import Database from 'better-sqlite3'
import { mkdirSync } from 'node:fs'
import path from 'node:path'

const dataDirectory = path.resolve('data')
mkdirSync(dataDirectory, { recursive: true })

export const database = new Database(path.join(dataDirectory, 'detective.sqlite'))
database.pragma('journal_mode = WAL')
database.pragma('foreign_keys = ON')

database.exec(`
  CREATE TABLE IF NOT EXISTS items (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL CHECK (type IN ('lost', 'found')),
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    happened_at TEXT NOT NULL,
    latitude REAL NOT NULL,
    longitude REAL NOT NULL,
    image_path TEXT NOT NULL,
    public_summary TEXT NOT NULL DEFAULT '',
    visual_summary TEXT NOT NULL DEFAULT '',
    secret_details_json TEXT NOT NULL DEFAULT '[]',
    reporter_name TEXT NOT NULL,
    reporter_email TEXT NOT NULL,
    email_alerts INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'open',
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS matches (
    id TEXT PRIMARY KEY,
    lost_id TEXT NOT NULL REFERENCES items(id),
    found_id TEXT NOT NULL REFERENCES items(id),
    score REAL NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (lost_id, found_id)
  );

  CREATE TABLE IF NOT EXISTS claims (
    id TEXT PRIMARY KEY,
    match_id TEXT NOT NULL REFERENCES matches(id),
    claimant_email TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    handover_token_hash TEXT,
    expires_at TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS ai_drafts (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL CHECK (type IN ('lost', 'found')),
    suggested_title TEXT NOT NULL DEFAULT '',
    suggested_description TEXT NOT NULL DEFAULT '',
    clarifying_tip TEXT NOT NULL DEFAULT '',
    visual_summary TEXT NOT NULL DEFAULT '',
    public_summary TEXT NOT NULL DEFAULT '',
    hidden_details_json TEXT NOT NULL DEFAULT '[]',
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS notifications (
    id TEXT PRIMARY KEY,
    recipient_email TEXT NOT NULL,
    match_id TEXT NOT NULL REFERENCES matches(id),
    item_id TEXT NOT NULL REFERENCES items(id),
    message TEXT NOT NULL,
    created_at TEXT NOT NULL,
    read_at TEXT,
    UNIQUE (recipient_email, match_id)
  );

  CREATE TABLE IF NOT EXISTS agent_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_type TEXT NOT NULL,
    message TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS auth_otps (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    purpose TEXT NOT NULL CHECK (purpose IN ('login', 'claim')),
    match_id TEXT REFERENCES matches(id),
    code_hash TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    consumed_at TEXT,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS auth_otps_lookup
  ON auth_otps (email, purpose, match_id, created_at);
`)

const claimColumns = database.pragma('table_info(claims)')
if (claimColumns.some((column) => column.name === 'questions_json')) {
  database.exec(`
    CREATE TABLE claims_email_only (
      id TEXT PRIMARY KEY,
      match_id TEXT NOT NULL REFERENCES matches(id),
      claimant_email TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      handover_token_hash TEXT,
      expires_at TEXT,
      created_at TEXT NOT NULL
    );
    INSERT INTO claims_email_only (id, match_id, claimant_email, status, handover_token_hash, expires_at, created_at)
    SELECT id, match_id, claimant_email,
      CASE WHEN status IN ('pending', 'failed') THEN 'abandoned' ELSE status END,
      handover_token_hash, expires_at, created_at
    FROM claims;
    DROP TABLE claims;
    ALTER TABLE claims_email_only RENAME TO claims;
  `)
}

if (!database.pragma('table_info(items)').some((column) => column.name === 'visual_summary')) {
  database.exec("ALTER TABLE items ADD COLUMN visual_summary TEXT NOT NULL DEFAULT ''")
}
if (!database.pragma('table_info(items)').some((column) => column.name === 'email_alerts')) {
  database.exec('ALTER TABLE items ADD COLUMN email_alerts INTEGER NOT NULL DEFAULT 1')
}
database.exec("UPDATE items SET visual_summary = public_summary WHERE visual_summary = ''")
database.prepare("DELETE FROM ai_drafts WHERE updated_at < ?").run(new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString())

const itemCount = database.prepare('SELECT COUNT(*) AS count FROM items').get().count

if (itemCount === 0) {
  const now = Date.now()
  const seedItems = [
    {
      id: 'case-lost-wallet',
      type: 'lost',
      title: 'Black leather wallet',
      description: 'Slim bifold wallet, lost after lunch around Pike Place. It has a few cards and a folded photo inside.',
      happenedAt: new Date(now - 5 * 86400000).toISOString(),
      latitude: 47.6097,
      longitude: -122.3422,
      imagePath: 'https://images.unsplash.com/photo-1627123424574-724758594e93?auto=format&fit=crop&w=1000&q=85',
      summary: 'A compact black leather bifold wallet with card slots.',
      visualSummary: 'A small black leather bifold wallet with rounded corners and card slots.',
      details: [],
      reporterName: 'Maya Chen',
      reporterEmail: 'maya@example.test',
    },
    {
      id: 'case-found-wallet',
      type: 'found',
      title: 'Wallet found near Pike Place',
      description: 'Found on a bench just off the market entrance. Turned in after checking that no one was nearby.',
      happenedAt: new Date(now - 2 * 86400000).toISOString(),
      latitude: 47.6102,
      longitude: -122.3415,
      imagePath: 'https://images.unsplash.com/photo-1627123424574-724758594e93?auto=format&fit=crop&w=1000&q=85',
      summary: 'A compact black leather bifold wallet with card slots and a snap closure.',
      visualSummary: 'A small black leather bifold wallet with rounded corners and card slots.',
      details: [
        { detail: 'A small brass crescent charm attached to the zipper pull.', question: 'What small charm is attached to the wallet?', acceptedAnswers: ['brass crescent charm', 'small crescent charm', 'crescent charm'] },
        { detail: 'A short diagonal scratch on the lower-right front corner.', question: 'Where is the short scratch on the wallet?', acceptedAnswers: ['lower right corner', 'bottom right corner', 'lower-right front corner'] },
        { detail: 'A faded green transit card visible in the rear slot.', question: 'What color is the transit card in the rear slot?', acceptedAnswers: ['faded green', 'green transit card', 'green'] },
      ],
      reporterName: 'Jonah Reed',
      reporterEmail: 'jonah@example.test',
    },
    {
      id: 'case-lost-headphones',
      type: 'lost',
      title: 'Silver over-ear headphones',
      description: 'Foldable headphones in a charcoal case. Last seen on the number 8 bus near Capitol Hill.',
      happenedAt: new Date(now - 1 * 86400000).toISOString(),
      latitude: 47.6154,
      longitude: -122.3208,
      imagePath: 'https://images.unsplash.com/photo-1505740420928-5e560c06d30e?auto=format&fit=crop&w=1000&q=85',
      summary: 'Over-ear headphones with a padded headband.',
      visualSummary: 'Large silver over-ear headphones with cushioned ear cups and a curved headband.',
      details: [],
      reporterName: 'Elliot Park',
      reporterEmail: 'elliot@example.test',
    },
  ]

  const insertItem = database.prepare(`
    INSERT INTO items (
      id, type, title, description, happened_at, latitude, longitude,
      image_path, public_summary, visual_summary, secret_details_json, reporter_name,
      reporter_email, created_at
    ) VALUES (
      @id, @type, @title, @description, @happenedAt, @latitude, @longitude,
      @imagePath, @summary, @visualSummary, @details, @reporterName, @reporterEmail, @createdAt
    )
  `)

  const seed = database.transaction((items) => {
    for (const item of items) {
      insertItem.run({
        ...item,
        details: JSON.stringify(item.details),
        createdAt: new Date().toISOString(),
      })
    }
  })

  seed(seedItems)
}