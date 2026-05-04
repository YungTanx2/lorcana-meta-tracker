import axios from 'axios';

const CATEGORY_ID = 71; // Disney Lorcana

const LORCANA_GROUPS: { id: number; name: string }[] = [
  { id: 22937, name: 'The First Chapter' },
  { id: 23303, name: 'Rise of the Floodborn' },
  { id: 23367, name: 'Into the Inklands' },
  { id: 23474, name: "Ursula's Return" },
  { id: 23536, name: 'Shimmering Skies' },
  { id: 23746, name: 'Azurite Sea' },
  { id: 24011, name: "Archazia's Island" },
  { id: 24258, name: 'Reign of Jafar' },
  { id: 24348, name: 'Fabled' },
  { id: 24414, name: 'Whispers in the Well' },
  { id: 24500, name: 'Winterspell' },
  { id: 24617, name: 'Wilds Unknown' },
];

const HTTP_OPTS = { timeout: 15000, headers: { 'User-Agent': 'LorcanaMetaTracker/1.0' } };

interface TCGProduct {
  productId: number;
  name: string;
  extendedData?: { name: string; value: string }[];
}

interface TCGPrice {
  productId: number;
  subTypeName: string;
  marketPrice: number | null;
  midPrice: number | null;
}

export interface CardInfo {
  name: string;
  inkColors: string[];
  marketPrice: number;
}

function normalizeName(raw: string): string {
  // Strip leading "N - " set-number prefix from TCGCSV product names
  return raw.replace(/^\d+ - /, '').trim();
}

function extractInkColors(extendedData: { name: string; value: string }[] = []): string[] {
  const entry = extendedData.find((e) => e.name === 'InkType');
  if (!entry) return [];
  return entry.value.split(/[/,]/).map((s) => s.trim()).filter(Boolean);
}

function hasRarity(extendedData: { name: string; value: string }[] = []): boolean {
  return extendedData.some((e) => e.name === 'Rarity');
}

async function fetchGroup(groupId: number): Promise<Map<string, CardInfo>> {
  const [prodRes, priceRes] = await Promise.all([
    axios.get<{ results: TCGProduct[] }>(
      `https://tcgcsv.com/tcgplayer/${CATEGORY_ID}/${groupId}/products`,
      HTTP_OPTS,
    ),
    axios.get<{ results: TCGPrice[] }>(
      `https://tcgcsv.com/tcgplayer/${CATEGORY_ID}/${groupId}/prices`,
      HTTP_OPTS,
    ),
  ]);

  const products = prodRes.data.results ?? [];
  const prices = priceRes.data.results ?? [];

  const priceMap = new Map<number, number>();
  for (const p of prices) {
    if (p.subTypeName !== 'Normal') continue;
    const price = p.marketPrice ?? p.midPrice ?? 0;
    if (price <= 0) continue;
    const existing = priceMap.get(p.productId) ?? 0;
    if (price > existing) priceMap.set(p.productId, price);
  }

  const result = new Map<string, CardInfo>();
  for (const product of products) {
    if (!hasRarity(product.extendedData)) continue;
    const name = normalizeName(product.name);
    const inkColors = extractInkColors(product.extendedData);
    const marketPrice = priceMap.get(product.productId) ?? 0;
    // Later sets override earlier ones (higher market price wins for same card name)
    const existing = result.get(name);
    if (!existing || marketPrice > existing.marketPrice) {
      result.set(name, { name, inkColors, marketPrice });
    }
  }

  return result;
}

export async function buildCardInfoMap(): Promise<Map<string, CardInfo>> {
  console.log('[tcgcsv] Fetching all Lorcana sets…');
  const results = await Promise.all(LORCANA_GROUPS.map((g) => fetchGroup(g.id)));
  const merged = new Map<string, CardInfo>();
  for (const groupMap of results) {
    for (const [name, info] of groupMap) {
      const existing = merged.get(name);
      if (!existing || info.marketPrice > existing.marketPrice) {
        merged.set(name, info);
      }
    }
  }
  console.log(`[tcgcsv] Loaded ${merged.size} unique Lorcana cards`);
  return merged;
}
