/**
 * consumetManga.service.js
 * Multi-source manga/manhwa/manhua fallback using @consumet/extensions
 * Primary fallback: WeebCentral (strong manga + manhwa coverage)
 * Secondary fallback: MangaPill (manga backup)
 */

import { MANGA } from '@consumet/extensions';

const PROVIDERS = {
  wc: { name: 'weebcentral', label: 'WeebCentral', instance: new MANGA.WeebCentral() },
  mp: { name: 'mangapill', label: 'MangaPill', instance: new MANGA.MangaPill() },
};

const PROVIDER_TIMEOUT_MS = 9000;
const COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes
const FAILURE_THRESHOLD = 2;

const circuitState = new Map(); // prefix -> { failures, openUntil }

// ─── ID Encoding (base64url avoids "/" breaking Express :id routes) ──────────

export function isConsumetId(id) {
  return typeof id === 'string' && /^(wc|mp)_[A-Za-z0-9_-]+$/.test(id);
}

function encodeId(prefix, rawId) {
  return `${prefix}_${Buffer.from(String(rawId), 'utf8').toString('base64url')}`;
}

function decodeId(prefixedId) {
  const idx = prefixedId.indexOf('_');
  if (idx === -1) return null;
  const prefix = prefixedId.slice(0, idx);
  const encoded = prefixedId.slice(idx + 1);
  if (!PROVIDERS[prefix] || !encoded) return null;
  return {
    prefix,
    provider: PROVIDERS[prefix],
    rawId: Buffer.from(encoded, 'base64url').toString('utf8'),
  };
}

// ─── Circuit Breaker & Timeout ───────────────────────────────────────────────

function isCircuitOpen(prefix) {
  const state = circuitState.get(prefix);
  if (!state) return false;
  if (Date.now() < state.openUntil) return true;
  circuitState.delete(prefix);
  return false;
}

function recordFailure(prefix) {
  const prev = circuitState.get(prefix) || { failures: 0, openUntil: 0 };
  const failures = prev.failures + 1;
  circuitState.set(prefix, {
    failures,
    openUntil: failures >= FAILURE_THRESHOLD ? Date.now() + COOLDOWN_MS : 0,
  });
}

function recordSuccess(prefix) {
  circuitState.delete(prefix);
}

async function runWithProvider(prefix, fn) {
  if (isCircuitOpen(prefix)) {
    throw new Error(`${PROVIDERS[prefix].label} temporarily in cooldown`);
  }
  const provider = PROVIDERS[prefix].instance;
  try {
    const result = await Promise.race([
      fn(provider),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`${PROVIDERS[prefix].label} request timed out`)), PROVIDER_TIMEOUT_MS)
      ),
    ]);
    recordSuccess(prefix);
    return result;
  } catch (err) {
    recordFailure(prefix);
    throw err;
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function normalizeTitle(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseChapterNumber(title, fallbackIndex = 0) {
  const match = String(title || '').match(/(\d+(?:\.\d+)?)/);
  return match ? parseFloat(match[1]) : fallbackIndex;
}

function mapSearchItem(prefix, item) {
  return {
    id: encodeId(prefix, item.id),
    title: item.title || 'Untitled',
    description: item.description || '',
    status: 'Unknown',
    type: 'Manga',
    genres: [],
    cover: item.image || null,
    author: 'Unknown',
    rating: null,
    views: null,
    source: PROVIDERS[prefix].name,
  };
}

function mapChapters(prefix, chapters = []) {
  return chapters.map((ch, idx) => ({
    id: encodeId(prefix, ch.id),
    number: parseChapterNumber(ch.title, chapters.length - idx),
    title: ch.title || `Chapter ${chapters.length - idx}`,
    date: ch.releaseDate ? String(ch.releaseDate).split('T')[0] : '',
    externalUrl: null,
    pages: 1, // Hosted via provider
  }));
}

function pickBestMatch(query, results = []) {
  if (!results.length) return null;
  const target = normalizeTitle(query);
  const exact = results.find((r) => normalizeTitle(r.title) === target);
  if (exact) return exact;

  const targetWords = new Set(target.split(' ').filter(Boolean));
  let best = null;
  let bestScore = 0;

  for (const r of results) {
    const words = normalizeTitle(r.title).split(' ').filter(Boolean);
    if (!words.length) continue;
    const overlap = words.filter((w) => targetWords.has(w)).length;
    const score = overlap / Math.max(targetWords.size, words.length);
    if (score > bestScore) {
      bestScore = score;
      best = r;
    }
  }

  return bestScore >= 0.5 ? best : null;
}

// ─── Exports ─────────────────────────────────────────────────────────────────

export async function searchConsumetManga(query) {
  if (!query?.trim()) return [];

  for (const prefix of ['wc', 'mp']) {
    try {
      const res = await runWithProvider(prefix, (p) => p.search(query));
      const results = res?.results || [];
      if (results.length > 0) {
        return results.map((item) => mapSearchItem(prefix, item));
      }
    } catch (err) {
      console.warn(`[ConsumetManga] Search failed on ${prefix}:`, err.message);
    }
  }

  return [];
}

export async function getConsumetMangaDetail(prefixedId) {
  const parsed = decodeId(prefixedId);
  if (!parsed) throw new Error('Invalid fallback manga ID');

  const { prefix, provider, rawId } = parsed;
  const info = await runWithProvider(prefix, (p) => p.fetchMangaInfo(rawId));
  if (!info) return null;

  const statusRaw = info.status ? String(info.status) : 'Unknown';
  return {
    id: prefixedId,
    title: info.title || 'Untitled',
    description: info.description || '',
    status: statusRaw.charAt(0).toUpperCase() + statusRaw.slice(1),
    type: 'Manga',
    genres: Array.isArray(info.genres) ? info.genres : [],
    cover: info.image || null,
    author: Array.isArray(info.authors) && info.authors.length > 0 ? info.authors.join(', ') : 'Unknown',
    rating: null,
    views: null,
    source: provider.name,
    chapters: mapChapters(prefix, info.chapters || []),
  };
}

export async function getConsumetChapterPages(prefixedId) {
  const parsed = decodeId(prefixedId);
  if (!parsed) throw new Error('Invalid fallback chapter ID');

  const { prefix, provider, rawId } = parsed;
  const rawPages = await runWithProvider(prefix, (p) => p.fetchChapterPages(rawId));

  const pages = (rawPages || []).map((p, i) => {
    const imgUrl = typeof p === 'string' ? p : p.img;
    return {
      index: p?.page || i + 1,
      url: imgUrl,
      fallbackUrls: [],
    };
  });

  return {
    chapterId: prefixedId,
    pages,
    totalPages: pages.length,
    source: provider.name,
  };
}

/**
 * Find readable chapters from fallback providers when MangaDex has 0 hosted chapters.
 */
export async function findFallbackChapters(title) {
  if (!title?.trim()) return { chapters: [], fallbackSource: null };

  for (const prefix of ['wc', 'mp']) {
    try {
      const searchRes = await runWithProvider(prefix, (p) => p.search(title));
      const match = pickBestMatch(title, searchRes?.results || []);
      if (!match) continue;

      const info = await runWithProvider(prefix, (p) => p.fetchMangaInfo(match.id));
      const chapters = mapChapters(prefix, info?.chapters || []);
      if (chapters.length > 0) {
        return { chapters, fallbackSource: PROVIDERS[prefix].name };
      }
    } catch (err) {
      console.warn(`[ConsumetManga] Fallback chapters failed on ${prefix} for "${title}":`, err.message);
    }
  }

  return { chapters: [], fallbackSource: null };
}
