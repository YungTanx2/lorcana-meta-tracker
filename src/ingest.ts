import cron from 'node-cron';
import Database from 'better-sqlite3';
import { scrapeMeleeTournaments } from './melee';
import { scrapePopularDecks } from './dreamborn';
import { buildCardInfoMap } from './tcgcsv';
import {
  getExistingTids,
  insertTournament,
  insertDeckCards,
  upsertPrice,
} from './db';

const LOOKBACK_DAYS = 14;
const MIN_PLAYERS = 16;

export async function runIngest(db: Database.Database): Promise<void> {
  console.log('[ingest] Starting ingest…');

  const cardInfoMap = await buildCardInfoMap();

  // Run Melee and Dreamborn scrapes sequentially to avoid overloading Playwright
  await ingestMelee(db);
  await ingestDreamborn(db);
  await refreshPrices(db, cardInfoMap);

  console.log('[ingest] Done.');
}

async function ingestMelee(db: Database.Database): Promise<void> {
  const existingTids = getExistingTids(db, 'melee');

  let tournaments;
  try {
    tournaments = await scrapeMeleeTournaments(LOOKBACK_DAYS, MIN_PLAYERS, existingTids);
  } catch (err) {
    console.error('[ingest/melee] Scrape failed:', (err as Error).message);
    return;
  }

  for (const t of tournaments) {
    insertTournament(db, {
      tid: t.tid,
      name: t.name,
      date: t.date,
      participants: t.participants,
      top_cut: t.decks.length, // actual number of decklists found
      format: 'Core Constructed',
      source: 'melee',
    });

    const allCards = t.decks.flatMap((deck) =>
      deck.cards.map((c) => ({
        tid: t.tid,
        player_name: deck.playerName,
        card_name: c.name,
        quantity: c.quantity,
      })),
    );

    if (allCards.length > 0) insertDeckCards(db, allCards);
    console.log(`[ingest/melee] Stored ${t.tid}: ${t.decks.length} decklists`);
  }
}

async function ingestDreamborn(db: Database.Database): Promise<void> {
  console.log('[ingest/dreamborn] Scraping popular decks…');
  const now = Math.floor(Date.now() / 1000);
  const existingTids = getExistingTids(db, 'dreamborn');

  let decks;
  try {
    decks = await scrapePopularDecks();
  } catch (err) {
    console.error('[ingest/dreamborn] Scrape failed:', (err as Error).message);
    return;
  }

  for (const deck of decks) {
    const tid = `dreamborn-${deck.deckId}`;
    if (existingTids.has(tid)) continue;

    const date = deck.publishedAt > 0 ? deck.publishedAt : now;

    insertTournament(db, {
      tid,
      name: deck.name || `Dreamborn deck ${deck.deckId}`,
      date,
      participants: 0,
      top_cut: 0,
      format: 'community',
      source: 'dreamborn',
    });

    const cards = deck.cards.map((c) => ({
      tid,
      player_name: '',
      card_name: c.name,
      quantity: c.quantity,
    }));

    if (cards.length > 0) insertDeckCards(db, cards);
  }

  console.log(`[ingest/dreamborn] Stored ${decks.length} decks`);
}

async function refreshPrices(
  db: Database.Database,
  cardInfoMap: Map<string, import('./tcgcsv').CardInfo>,
): Promise<void> {
  console.log('[ingest] Refreshing price cache…');
  for (const [name, info] of cardInfoMap) {
    upsertPrice(db, {
      card_name: name,
      market_price: info.marketPrice,
      ink_colors: info.inkColors.join(','),
    });
  }
  console.log(`[ingest] Cached prices for ${cardInfoMap.size} cards`);
}

export function setupCron(db: Database.Database): void {
  cron.schedule('0 3 * * *', async () => {
    console.log('[cron] Daily ingest triggered');
    try {
      await runIngest(db);
    } catch (err) {
      console.error('[cron] Ingest failed:', err);
    }
  });
  console.log('[cron] Daily ingest scheduled at 03:00 UTC');
}
