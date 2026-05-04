import { chromium, BrowserContext } from 'playwright';

const BASE_URL = 'https://dreamborn.ink';
const MAX_DECKS = 150;
// PAGE_TIMEOUT unused directly but kept as reference for waitForTimeout calls
const NAV_TIMEOUT = 45000;

export interface DreambornDeck {
  deckId: string;
  name: string;
  publishedAt: number; // unix seconds, 0 if unknown
  cards: { name: string; quantity: number }[];
}

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function scrapePopularDecks(): Promise<DreambornDeck[]> {
  console.log('[dreamborn] Launching browser…');
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    viewport: { width: 1280, height: 900 },
  });

  try {
    const deckIds = await collectDeckIds(context);
    console.log(`[dreamborn] Found ${deckIds.length} deck IDs to scrape`);

    const results: DreambornDeck[] = [];
    for (const { id, name, publishedAt } of deckIds.slice(0, MAX_DECKS)) {
      const cards = await scrapeDeckPage(context, id);
      if (cards.length > 0) {
        results.push({ deckId: id, name, publishedAt, cards });
      }
      await sleep(500);
    }

    console.log(`[dreamborn] Successfully scraped ${results.length} decks`);
    return results;
  } finally {
    await browser.close();
  }
}

async function collectDeckIds(
  context: BrowserContext,
): Promise<{ id: string; name: string; publishedAt: number }[]> {
  const page = await context.newPage();
  const ids: { id: string; name: string; publishedAt: number }[] = [];

  // Try trending/recent sort first, fall back to popular
  const sortUrls = [
    `${BASE_URL}/decks?sort=trending`,
    `${BASE_URL}/decks?sort=popular`,
    `${BASE_URL}/decks`,
  ];

  for (const url of sortUrls) {
    try {
      await page.goto(url, { timeout: NAV_TIMEOUT, waitUntil: 'networkidle' });
      await page.waitForTimeout(2000);

      // Extract deck links — dreamborn uses /decks/{id} pattern
      const extracted = await page.evaluate(() => {
        const links = Array.from(document.querySelectorAll('a[href]'));
        const deckLinks = links.filter((a) => {
          const href = (a as HTMLAnchorElement).href;
          return href.includes('/decks/') && !href.includes('/decks/?') && !href.endsWith('/decks');
        });

        return deckLinks.map((a) => {
          const href = (a as HTMLAnchorElement).href;
          const id = href.split('/decks/')[1]?.split('?')[0] ?? '';
          const nameEl = a.querySelector('[class*="title"], [class*="name"], h2, h3, span');
          const name = nameEl?.textContent?.trim() ?? a.textContent?.trim() ?? '';
          return { id, name, href };
        }).filter((d) => d.id.length > 4);
      });

      if (extracted.length > 0) {
        console.log(`[dreamborn] Found ${extracted.length} deck links at ${url}`);
        for (const { id, name } of extracted) {
          if (!ids.find((d) => d.id === id)) {
            ids.push({ id, name, publishedAt: 0 });
          }
        }
        break;
      }
    } catch (err) {
      console.warn(`[dreamborn] Failed to load ${url}:`, (err as Error).message);
    }
  }

  // Paginate to get more decks if available
  if (ids.length > 0 && ids.length < MAX_DECKS) {
    await paginateMore(context, ids);
  }

  await page.close();
  return ids;
}

async function paginateMore(
  context: BrowserContext,
  ids: { id: string; name: string; publishedAt: number }[],
): Promise<void> {
  const page = await context.newPage();
  try {
    // Try loading subsequent pages
    for (let pageNum = 2; pageNum <= 4 && ids.length < MAX_DECKS; pageNum++) {
      const url = `${BASE_URL}/decks?sort=popular&page=${pageNum}`;
      await page.goto(url, { timeout: NAV_TIMEOUT, waitUntil: 'networkidle' });
      await page.waitForTimeout(1500);

      const extracted = await page.evaluate(() => {
        const links = Array.from(document.querySelectorAll('a[href]'));
        return links
          .filter((a) => {
            const href = (a as HTMLAnchorElement).href;
            return href.includes('/decks/') && !href.includes('/decks/?') && !href.endsWith('/decks');
          })
          .map((a) => {
            const href = (a as HTMLAnchorElement).href;
            const id = href.split('/decks/')[1]?.split('?')[0] ?? '';
            const name = a.textContent?.trim() ?? '';
            return { id, name };
          })
          .filter((d) => d.id.length > 4);
      });

      if (extracted.length === 0) break;
      for (const { id, name } of extracted) {
        if (!ids.find((d) => d.id === id)) {
          ids.push({ id, name, publishedAt: 0 });
        }
      }
    }
  } catch {
    // pagination is best-effort
  } finally {
    await page.close();
  }
}

async function scrapeDeckPage(
  context: BrowserContext,
  deckId: string,
): Promise<{ name: string; quantity: number }[]> {
  const page = await context.newPage();
  try {
    await page.goto(`${BASE_URL}/decks/${deckId}`, {
      timeout: NAV_TIMEOUT,
      waitUntil: 'networkidle',
    });
    await page.waitForTimeout(1500);

    const cards = await page.evaluate(() => {
      const results: { name: string; quantity: number }[] = [];

      // Strategy 1: look for quantity + name pairs in list items
      const items = Array.from(
        document.querySelectorAll('li, [class*="card"], [class*="Card"]'),
      );

      for (const item of items) {
        const text = item.textContent?.trim() ?? '';
        // Match patterns like "4 Elsa, Snow Queen" or "4x Elsa, Snow Queen"
        const m = text.match(/^(\d+)\s*[xX]?\s+(.{3,60})$/);
        if (m) {
          const qty = parseInt(m[1], 10);
          const name = m[2].trim();
          if (qty >= 1 && qty <= 4 && name.length > 2) {
            results.push({ name, quantity: qty });
          }
        }
      }

      // Strategy 2: look for elements with quantity attributes
      if (results.length === 0) {
        const qtyEls = Array.from(document.querySelectorAll('[data-quantity], [data-count], [class*="qty"], [class*="count"]'));
        for (const el of qtyEls) {
          const qty = parseInt(
            (el as HTMLElement).dataset['quantity'] ??
            (el as HTMLElement).dataset['count'] ??
            el.textContent ??
            '0',
            10,
          );
          const nameEl = el.closest('li, [class*="card"]')?.querySelector('[class*="name"], span, p');
          const name = nameEl?.textContent?.trim() ?? '';
          if (qty >= 1 && qty <= 4 && name.length > 2) {
            results.push({ name, quantity: qty });
          }
        }
      }

      return results;
    });

    // Deduplicate (same card might appear multiple times in DOM)
    const seen = new Map<string, number>();
    for (const { name, quantity } of cards) {
      const normalized = name.replace(/\s+/g, ' ').trim();
      seen.set(normalized, (seen.get(normalized) ?? 0) + quantity);
    }

    return Array.from(seen.entries()).map(([name, quantity]) => ({ name, quantity }));
  } catch (err) {
    console.warn(`[dreamborn] Failed to scrape deck ${deckId}:`, (err as Error).message);
    return [];
  } finally {
    await page.close();
  }
}
