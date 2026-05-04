import { chromium, Browser, BrowserContext, Page } from 'playwright';

const BASE_URL = 'https://melee.gg';
const LISTING_URL = `${BASE_URL}/Tournament/Index?ordering=StartDate&filters=Lorcana%2CEnded&mode=Table`;
const NAV_TIMEOUT = 45000;
const MAX_NEW_TOURNAMENTS = 40;
const TOP_CUT_DEFAULT = 8;

export interface MeleeDeck {
  playerName: string;
  cards: { name: string; quantity: number }[];
}

export interface MeleeTournament {
  tid: string;
  name: string;
  date: number;
  participants: number;
  url: string;
  decks: MeleeDeck[];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseDate(raw: string): number {
  // Melee uses formats like "1/15/2025" or "Jan 15, 2025"
  const d = new Date(raw.trim());
  return isNaN(d.getTime()) ? 0 : Math.floor(d.getTime() / 1000);
}

async function dismissCookies(page: Page): Promise<void> {
  try {
    const btn = page.locator('#necessaryOnlyButton');
    if (await btn.isVisible({ timeout: 3000 })) {
      await btn.click();
      await sleep(500);
    }
  } catch { /* no banner shown */ }
}

async function makeContext(browser: Browser): Promise<BrowserContext> {
  return browser.newContext({
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    viewport: { width: 1280, height: 900 },
    locale: 'en-US',
  });
}

// ── Tournament listing ───────────────────────────────────────────────────────

interface TournamentMeta {
  tid: string;
  name: string;
  date: number;
  participants: number;
  url: string;
}

async function scrapeListing(
  context: BrowserContext,
  cutoffUnix: number,
  minPlayers: number,
  existingTids: Set<string>,
): Promise<TournamentMeta[]> {
  const page = await context.newPage();
  const results: TournamentMeta[] = [];
  let keepGoing = true;
  let pageNum = 1;

  await page.goto(LISTING_URL, { timeout: NAV_TIMEOUT, waitUntil: 'networkidle' });
  await dismissCookies(page);
  await sleep(1000);

  while (keepGoing && results.length < MAX_NEW_TOURNAMENTS) {
    console.log(`[melee] Listing page ${pageNum}…`);

    // XPath from open-source scraper adapted to JS:
    // td[1]=date, td[2]/a=link+name, td[8]=player count (1-indexed → 0-indexed: 0,1,7)
    const rows = await page.evaluate(({ base }: { base: string }) => {
      return Array.from(document.querySelectorAll('tbody tr')).map((tr) => {
        const tds = tr.querySelectorAll('td');
        const link = tds[1]?.querySelector('a') as HTMLAnchorElement | null;
        const href = link?.getAttribute('href') ?? '';
        const name = link?.textContent?.trim() ?? '';
        const dateText = tds[0]?.textContent?.trim() ?? '';
        // Player count column — try td[7] (index), fall back to td[5] if table varies
        const playerText =
          tds[7]?.textContent?.trim() ||
          tds[5]?.textContent?.trim() ||
          '0';
        return {
          href: href.startsWith('http') ? href : `${base}${href}`,
          name,
          dateText,
          players: parseInt(playerText.replace(/\D/g, ''), 10) || 0,
        };
      }).filter((r) => r.href.includes('/Tournament/View/'));
    }, { base: BASE_URL });

    for (const row of rows) {
      const date = parseDate(row.dateText);

      // Ordering is newest-first; stop when we fall outside the lookback window
      if (date > 0 && date < cutoffUnix) {
        keepGoing = false;
        break;
      }

      if (row.players < minPlayers) continue;

      const m = row.href.match(/\/Tournament\/View\/(\w+)/i);
      const tid = m?.[1] ?? '';
      if (!tid || existingTids.has(tid)) continue;

      results.push({ tid, name: row.name, date, participants: row.players, url: row.href });
    }

    // Advance page
    if (!keepGoing) break;
    try {
      const nextBtn = page.locator('#tournament-table_next');
      const disabled = await nextBtn.evaluate(
        (el) => el.classList.contains('disabled') || el.hasAttribute('disabled'),
      );
      if (disabled) break;
      await nextBtn.click();
      await page.waitForLoadState('networkidle');
      await sleep(800);
      pageNum++;
    } catch {
      break;
    }
  }

  await page.close();
  return results;
}

// ── Decklist scraping ────────────────────────────────────────────────────────

async function extractDecklistLinks(
  page: Page,
  topCut: number,
): Promise<{ playerName: string; url: string }[]> {
  return page.evaluate(({ base, topCut }: { base: string; topCut: number }) => {
    const results: { playerName: string; url: string }[] = [];

    // Strategy 1: standings rows with decklist links
    const rows = Array.from(document.querySelectorAll('tr'));
    for (const row of rows) {
      const cells = row.querySelectorAll('td');
      if (cells.length < 2) continue;

      const rankText = cells[0]?.textContent?.trim() ?? '';
      const rank = parseInt(rankText, 10);
      if (!isNaN(rank) && rank > topCut) break;

      // Look for decklist link anywhere in this row
      const deckLink = row.querySelector(
        'a[href*="Decklist"], a[href*="decklist"], a[href*="deck-list"]',
      ) as HTMLAnchorElement | null;

      if (deckLink) {
        const playerEl = row.querySelector(
          'a:not([href*="Decklist"]):not([href*="decklist"]), [class*="player"], [class*="Player"]',
        );
        const playerName = playerEl?.textContent?.trim() ?? rankText;
        const href = deckLink.getAttribute('href') ?? '';
        results.push({
          playerName,
          url: href.startsWith('http') ? href : `${base}${href}`,
        });
      }
    }

    if (results.length > 0) return results;

    // Strategy 2: Player-column elements (from open-source scraper)
    const playerCols = Array.from(
      document.querySelectorAll('[class=" Player-column"], [class*="Player-column"]'),
    ).slice(0, topCut);

    for (const col of playerCols) {
      const deckLink = col.querySelector(
        'a[href*="Decklist"], a[href*="decklist"]',
      ) as HTMLAnchorElement | null;
      if (!deckLink) continue;
      const playerEl = col.querySelector('a:not([href*="Decklist"])');
      const playerName = playerEl?.textContent?.trim() ?? '';
      const href = deckLink.getAttribute('href') ?? '';
      results.push({
        playerName,
        url: href.startsWith('http') ? href : `${base}${href}`,
      });
    }

    return results;
  }, { base: BASE_URL, topCut });
}

function parseCardLines(text: string): { name: string; quantity: number }[] {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const seen = new Map<string, number>();

  for (const line of lines) {
    // "4 Elsa, Snow Queen" or "4x Elsa, Snow Queen"
    let m = line.match(/^(\d+)\s*[xX]?\s+(.{3,70})$/);
    if (m) {
      const qty = parseInt(m[1], 10);
      const name = m[2].trim().replace(/\s+/g, ' ');
      if (qty >= 1 && qty <= 4 && name.length > 2) {
        seen.set(name, (seen.get(name) ?? 0) + qty);
        continue;
      }
    }
    // "Elsa, Snow Queen x4" or "Elsa, Snow Queen (4)"
    m = line.match(/^(.{3,70})\s+(?:[xX](\d+)|\((\d+)\))$/);
    if (m) {
      const qty = parseInt(m[2] ?? m[3], 10);
      const name = m[1].trim().replace(/\s+/g, ' ');
      if (qty >= 1 && qty <= 4 && name.length > 2) {
        seen.set(name, (seen.get(name) ?? 0) + qty);
      }
    }
  }

  return Array.from(seen.entries()).map(([name, quantity]) => ({ name, quantity }));
}

async function scrapeDecklistPage(
  context: BrowserContext,
  url: string,
): Promise<{ name: string; quantity: number }[]> {
  const page = await context.newPage();
  try {
    await page.goto(url, { timeout: NAV_TIMEOUT, waitUntil: 'networkidle' });
    await sleep(1000);

    const text = await page.evaluate(() => {
      // Remove nav/header/footer noise; focus on main content
      const main = (
        document.querySelector('main, [class*="deck"], [class*="Deck"], [id*="deck"], article') ??
        document.body
      ) as HTMLElement;
      return main.innerText;
    });

    const cards = parseCardLines(text);
    // Sanity check: a Lorcana deck has exactly 60 cards
    const total = cards.reduce((s, c) => s + c.quantity, 0);
    if (total < 40 || total > 80) return []; // not a valid deck
    return cards;
  } catch (err) {
    console.warn(`[melee] Decklist scrape failed ${url}:`, (err as Error).message);
    return [];
  } finally {
    await page.close();
  }
}

// ── Main export ──────────────────────────────────────────────────────────────

export async function scrapeMeleeTournaments(
  days: number,
  minPlayers: number,
  existingTids: Set<string>,
): Promise<MeleeTournament[]> {
  console.log(`[melee] Starting scrape (last ${days} days, ≥${minPlayers} players)…`);
  const cutoff = Math.floor(Date.now() / 1000) - days * 86400;
  const browser = await chromium.launch({ headless: true });
  const results: MeleeTournament[] = [];

  try {
    const context = await makeContext(browser);

    const tournaments = await scrapeListing(context, cutoff, minPlayers, existingTids);
    console.log(`[melee] ${tournaments.length} new tournaments to scrape`);

    for (const meta of tournaments) {
      console.log(`[melee] Fetching ${meta.name} (${meta.participants} players)…`);
      const page = await context.newPage();
      let decks: MeleeDeck[] = [];

      try {
        await page.goto(meta.url, { timeout: NAV_TIMEOUT, waitUntil: 'networkidle' });
        await sleep(1500);

        const topCut = TOP_CUT_DEFAULT;
        const decklistLinks = await extractDecklistLinks(page, topCut);
        await page.close();

        console.log(`[melee]   ${decklistLinks.length} decklist links found`);
        for (const { playerName, url } of decklistLinks) {
          const cards = await scrapeDecklistPage(context, url);
          if (cards.length > 0) decks.push({ playerName, cards });
          await sleep(400);
        }
      } catch (err) {
        console.warn(`[melee] Failed ${meta.url}:`, (err as Error).message);
        try { await page.close(); } catch { /* already closed */ }
      }

      results.push({ ...meta, decks });
      await sleep(600);
    }

    await context.close();
  } finally {
    await browser.close();
  }

  const withDecks = results.filter((t) => t.decks.length > 0);
  console.log(`[melee] Done: ${results.length} tournaments scraped, ${withDecks.length} had decklists`);
  return results;
}
