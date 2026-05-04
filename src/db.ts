import Database from 'better-sqlite3';
import path from 'path';

const DB_PATH = process.env.DATABASE_PATH ?? path.join(process.cwd(), 'meta.db');

let _db: Database.Database | null = null;

export function getDb(): Database.Database {
  if (!_db) {
    _db = new Database(DB_PATH);
    _db.pragma('journal_mode = WAL');
    _db.pragma('foreign_keys = ON');
    setup(_db);
  }
  return _db;
}

function setup(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tournaments (
      tid          TEXT PRIMARY KEY,
      name         TEXT NOT NULL,
      date         INTEGER NOT NULL,
      participants INTEGER NOT NULL DEFAULT 0,
      top_cut      INTEGER NOT NULL DEFAULT 0,
      format       TEXT NOT NULL DEFAULT '',
      source       TEXT NOT NULL,
      fetched_at   INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS deck_cards (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      tid         TEXT NOT NULL,
      player_name TEXT NOT NULL DEFAULT '',
      card_name   TEXT NOT NULL,
      quantity    INTEGER NOT NULL DEFAULT 1,
      FOREIGN KEY (tid) REFERENCES tournaments(tid)
    );

    CREATE INDEX IF NOT EXISTS idx_deck_cards_tid      ON deck_cards(tid);
    CREATE INDEX IF NOT EXISTS idx_deck_cards_card     ON deck_cards(card_name);
    CREATE INDEX IF NOT EXISTS idx_tournaments_date    ON tournaments(date);
    CREATE INDEX IF NOT EXISTS idx_tournaments_source  ON tournaments(source);

    CREATE TABLE IF NOT EXISTS price_cache (
      card_name    TEXT PRIMARY KEY,
      market_price REAL NOT NULL,
      ink_colors   TEXT NOT NULL DEFAULT '',
      fetched_at   INTEGER NOT NULL
    );
  `);
}

export interface Tournament {
  tid: string;
  name: string;
  date: number;
  participants: number;
  top_cut: number;
  format: string;
  source: 'melee' | 'dreamborn';
}

export interface DeckCard {
  tid: string;
  player_name: string;
  card_name: string;
  quantity: number;
}

export interface CardPrice {
  card_name: string;
  market_price: number;
  ink_colors: string;
}

export function insertTournament(db: Database.Database, t: Tournament): void {
  db.prepare(`
    INSERT OR IGNORE INTO tournaments (tid, name, date, participants, top_cut, format, source, fetched_at)
    VALUES (@tid, @name, @date, @participants, @top_cut, @format, @source, @fetched_at)
  `).run({ ...t, fetched_at: Math.floor(Date.now() / 1000) });
}

export function insertDeckCards(db: Database.Database, cards: DeckCard[]): void {
  const stmt = db.prepare(`
    INSERT INTO deck_cards (tid, player_name, card_name, quantity)
    VALUES (@tid, @player_name, @card_name, @quantity)
  `);
  const insertMany = db.transaction((rows: DeckCard[]) => {
    for (const row of rows) stmt.run(row);
  });
  insertMany(cards);
}

export function upsertPrice(db: Database.Database, price: CardPrice): void {
  db.prepare(`
    INSERT INTO price_cache (card_name, market_price, ink_colors, fetched_at)
    VALUES (@card_name, @market_price, @ink_colors, @fetched_at)
    ON CONFLICT(card_name) DO UPDATE SET
      market_price = excluded.market_price,
      ink_colors   = excluded.ink_colors,
      fetched_at   = excluded.fetched_at
  `).run({ ...price, fetched_at: Math.floor(Date.now() / 1000) });
}

export function getExistingTids(db: Database.Database, source: string): Set<string> {
  const rows = db.prepare('SELECT tid FROM tournaments WHERE source = ?').all(source) as { tid: string }[];
  return new Set(rows.map((r) => r.tid));
}

export interface InclusionRow {
  card_name: string;
  deck_count: number;
  total_decks: number;
}

export function getInclusionRates(
  db: Database.Database,
  source: string,
  windowStart: number,
  windowEnd: number,
): InclusionRow[] {
  return db.prepare(`
    WITH window_tids AS (
      SELECT tid FROM tournaments
      WHERE source = @source AND date >= @start AND date < @end
    ),
    total AS (
      SELECT COUNT(*) as n FROM window_tids
    ),
    counts AS (
      SELECT dc.card_name, COUNT(DISTINCT dc.tid) as deck_count
      FROM deck_cards dc
      INNER JOIN window_tids wt ON dc.tid = wt.tid
      GROUP BY dc.card_name
    )
    SELECT c.card_name, c.deck_count, t.n as total_decks
    FROM counts c, total t
    WHERE t.n > 0
    ORDER BY c.deck_count DESC
  `).all({ source, start: windowStart, end: windowEnd }) as InclusionRow[];
}

export interface ArchetypeRow {
  tid: string;
  ink_colors: string;
}

export function getDeckArchetypes(
  db: Database.Database,
  source: string,
  windowStart: number,
  windowEnd: number,
): { tid: string; cards: { card_name: string; quantity: number }[] }[] {
  const tids = db.prepare(`
    SELECT tid FROM tournaments
    WHERE source = @source AND date >= @start AND date < @end
  `).all({ source, start: windowStart, end: windowEnd }) as { tid: string }[];

  if (tids.length === 0) return [];

  return tids.map(({ tid }) => {
    const cards = db.prepare(`
      SELECT card_name, quantity FROM deck_cards WHERE tid = ?
    `).all(tid) as { card_name: string; quantity: number }[];
    return { tid, cards };
  });
}

export function getAllPrices(db: Database.Database): Map<string, CardPrice> {
  const rows = db.prepare('SELECT card_name, market_price, ink_colors FROM price_cache').all() as CardPrice[];
  return new Map(rows.map((r) => [r.card_name, r]));
}
