import Database from 'better-sqlite3';
import { getInclusionRates, getDeckArchetypes, getAllPrices, InclusionRow } from './db';
import { CardInfo } from './tcgcsv';

const WINDOW_DAYS = 7;

function windowBounds(now: number, offsetDays: number): { start: number; end: number } {
  const end = now - offsetDays * 86400;
  const start = end - WINDOW_DAYS * 86400;
  return { start, end };
}

export interface CardStat {
  name: string;
  inkColors: string[];
  marketPrice: number;
  tournament: { current: number; prior: number; delta: number; deckCount: number; totalDecks: number };
  community: { current: number; prior: number; delta: number; deckCount: number; totalDecks: number };
}

function buildStatMap(
  current: InclusionRow[],
  prior: InclusionRow[],
): Map<string, { current: number; prior: number; delta: number; deckCount: number; totalDecks: number }> {
  const priorMap = new Map(prior.map((r) => [r.card_name, r]));
  const result = new Map<string, { current: number; prior: number; delta: number; deckCount: number; totalDecks: number }>();

  for (const row of current) {
    const total = row.total_decks;
    const priorRow = priorMap.get(row.card_name);
    const priorTotal = priorRow?.total_decks ?? 1;
    const cur = total > 0 ? row.deck_count / total : 0;
    const pri = priorRow && priorTotal > 0 ? priorRow.deck_count / priorTotal : 0;
    result.set(row.card_name, {
      current: cur,
      prior: pri,
      delta: cur - pri,
      deckCount: row.deck_count,
      totalDecks: total,
    });
  }

  return result;
}

export function computeCardStats(
  db: Database.Database,
  cardInfoMap: Map<string, CardInfo>,
  now = Math.floor(Date.now() / 1000),
): CardStat[] {
  const curWindow = windowBounds(now, 0);
  const priWindow = windowBounds(now, WINDOW_DAYS);

  const [tCur, tPri, cCur, cPri] = [
    getInclusionRates(db, 'melee', curWindow.start, curWindow.end),
    getInclusionRates(db, 'melee', priWindow.start, priWindow.end),
    getInclusionRates(db, 'dreamborn', curWindow.start, curWindow.end),
    getInclusionRates(db, 'dreamborn', priWindow.start, priWindow.end),
  ];

  const tournamentStats = buildStatMap(tCur, tPri);
  const communityStats = buildStatMap(cCur, cPri);
  const priceMap = getAllPrices(db);

  const allNames = new Set([...tournamentStats.keys(), ...communityStats.keys()]);
  const zero = { current: 0, prior: 0, delta: 0, deckCount: 0, totalDecks: 0 };

  const stats: CardStat[] = [];
  for (const name of allNames) {
    const info = cardInfoMap.get(name);
    const priceRow = priceMap.get(name);
    stats.push({
      name,
      inkColors: info?.inkColors ?? priceRow?.ink_colors.split(',').filter(Boolean) ?? [],
      marketPrice: priceRow?.market_price ?? info?.marketPrice ?? 0,
      tournament: tournamentStats.get(name) ?? zero,
      community: communityStats.get(name) ?? zero,
    });
  }

  // Sort by tournament delta desc, then community delta desc
  return stats.sort((a, b) => b.tournament.delta - a.tournament.delta || b.community.delta - a.community.delta);
}

export interface ArchetypeStat {
  archetype: string;
  inks: string[];
  deckCountTournament: number;
  deckCountCommunity: number;
  topCards: { name: string; inclusionTournament: number; inclusionCommunity: number; marketPrice: number }[];
}

export function computeArchetypes(
  db: Database.Database,
  cardInfoMap: Map<string, CardInfo>,
  now = Math.floor(Date.now() / 1000),
): ArchetypeStat[] {
  const curWindow = windowBounds(now, 0);
  const priceMap = getAllPrices(db);

  const tournamentDecks = getDeckArchetypes(db, 'melee', curWindow.start, curWindow.end);
  const communityDecks = getDeckArchetypes(db, 'dreamborn', curWindow.start, curWindow.end);

  function detectInks(cards: { card_name: string }[]): string[] {
    const inkCount: Record<string, number> = {};
    for (const { card_name } of cards) {
      const info = cardInfoMap.get(card_name);
      for (const ink of (info?.inkColors ?? [])) {
        inkCount[ink] = (inkCount[ink] ?? 0) + 1;
      }
    }
    return Object.entries(inkCount)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 2)
      .map(([ink]) => ink)
      .sort();
  }

  function groupByArchetype(
    decks: { tid: string; cards: { card_name: string; quantity: number }[] }[],
  ): Map<string, typeof decks> {
    const groups = new Map<string, typeof decks>();
    for (const deck of decks) {
      const inks = detectInks(deck.cards);
      const key = inks.join('/') || 'Unknown';
      const group = groups.get(key) ?? [];
      group.push(deck);
      groups.set(key, group);
    }
    return groups;
  }

  const tGroups = groupByArchetype(tournamentDecks);
  const cGroups = groupByArchetype(communityDecks);

  const allArchetypes = new Set([...tGroups.keys(), ...cGroups.keys()]);
  const result: ArchetypeStat[] = [];

  for (const archetype of allArchetypes) {
    const tDecks = tGroups.get(archetype) ?? [];
    const cDecks = cGroups.get(archetype) ?? [];
    const allDecks = [...tDecks, ...cDecks];

    // Card inclusion within this archetype
    const tCardCount = new Map<string, number>();
    for (const deck of tDecks) {
      for (const { card_name } of deck.cards) {
        tCardCount.set(card_name, (tCardCount.get(card_name) ?? 0) + 1);
      }
    }
    const cCardCount = new Map<string, number>();
    for (const deck of cDecks) {
      for (const { card_name } of deck.cards) {
        cCardCount.set(card_name, (cCardCount.get(card_name) ?? 0) + 1);
      }
    }

    const allCardNames = new Set([...tCardCount.keys(), ...cCardCount.keys()]);
    const topCards = Array.from(allCardNames)
      .map((name) => ({
        name,
        inclusionTournament: tDecks.length > 0 ? (tCardCount.get(name) ?? 0) / tDecks.length : 0,
        inclusionCommunity: cDecks.length > 0 ? (cCardCount.get(name) ?? 0) / cDecks.length : 0,
        marketPrice: priceMap.get(name)?.market_price ?? cardInfoMap.get(name)?.marketPrice ?? 0,
      }))
      .sort((a, b) => b.inclusionTournament - a.inclusionTournament)
      .slice(0, 20);

    result.push({
      archetype,
      inks: archetype.split('/').filter((s) => s !== 'Unknown'),
      deckCountTournament: tDecks.length,
      deckCountCommunity: cDecks.length,
      topCards,
    });
  }

  return result.sort((a, b) => b.deckCountTournament - a.deckCountTournament);
}
