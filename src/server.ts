import express from 'express';
import path from 'path';
import { getDb } from './db';
import { buildCardInfoMap } from './tcgcsv';
import { computeCardStats, computeArchetypes } from './analytics';
import { runIngest, setupCron } from './ingest';

const PORT = parseInt(process.env.PORT ?? '3003', 10);

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'public')));

const db = getDb();

// Cache card info in memory; refresh on each ingest
let cardInfoMap: Awaited<ReturnType<typeof buildCardInfoMap>> = new Map();

app.get('/api/cards', (_req, res) => {
  try {
    const stats = computeCardStats(db, cardInfoMap);
    res.json(stats);
  } catch (err) {
    console.error('/api/cards error:', err);
    res.status(500).json({ error: 'Failed to compute card stats' });
  }
});

app.get('/api/archetypes', (_req, res) => {
  try {
    const archetypes = computeArchetypes(db, cardInfoMap);
    res.json(archetypes);
  } catch (err) {
    console.error('/api/archetypes error:', err);
    res.status(500).json({ error: 'Failed to compute archetypes' });
  }
});

app.post('/api/refresh', async (_req, res) => {
  res.json({ status: 'started' });
  try {
    await runIngest(db);
    cardInfoMap = await buildCardInfoMap();
  } catch (err) {
    console.error('/api/refresh error:', err);
  }
});

app.get('/api/status', (_req, res) => {
  const row = db.prepare('SELECT COUNT(*) as n FROM tournaments').get() as { n: number };
  const cards = db.prepare('SELECT COUNT(*) as n FROM price_cache').get() as { n: number };
  const mCount = db.prepare("SELECT COUNT(*) as n FROM tournaments WHERE source='melee'").get() as { n: number };
  const dCount = db.prepare("SELECT COUNT(*) as n FROM tournaments WHERE source='dreamborn'").get() as { n: number };
  res.json({
    totalTournaments: row.n,
    meleeTournaments: mCount.n,
    dreambornDecks: dCount.n,
    cachedCards: cards.n,
  });
});

async function main() {
  // Load card info and kick off initial ingest before server starts
  cardInfoMap = await buildCardInfoMap();

  setupCron(db);

  // Cold start: ingest immediately if DB is empty
  const { n } = db.prepare('SELECT COUNT(*) as n FROM tournaments').get() as { n: number };
  if (n === 0) {
    console.log('[server] Empty DB — running initial ingest…');
    runIngest(db)
      .then(async () => { cardInfoMap = await buildCardInfoMap(); })
      .catch((err) => console.error('[server] Initial ingest failed:', err));
  }

  app.listen(PORT, () => {
    console.log(`[server] Lorcana Meta Tracker running at http://localhost:${PORT}`);
  });
}

main().catch(console.error);
