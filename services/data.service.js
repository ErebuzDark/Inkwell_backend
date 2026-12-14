/**
 * data.service.js — Unified data layer
 *
 * Strategy:
 *   1. Use MangaDex API exclusively (Scraper removed due to blocking)
 *   2. Cache results with node-cache to reduce repeat requests
 *
 * Every exported function is what the controllers call.
 */

import NodeCache from 'node-cache';

import {
    mdGetPopularManga,
    mdGetMangaDetail,
    mdGetChapterPages,
    mdSearchManga,
    mdGetLatestUpdates,
    mdGetTags,
    mdGetTagsSync,
    mdGetRelatedManga,
    mdGetTrending,
} from './mangadex.service.js';

import {
    isConsumetId,
    searchConsumetManga,
    getConsumetMangaDetail,
    getConsumetChapterPages,
    findFallbackChapters,
} from './consumetManga.service.js';

// Cache TTLs (seconds)
const CACHE_LIST = 10 * 60;   // 10 min  — popular / latest lists
const CACHE_DETAIL = 15 * 60;   // 15 min  — manga detail + chapter list
const CACHE_CHAPTER = 5 * 60;   //  5 min  — chapter pages (CDN URLs expire)
const CACHE_SEARCH = 2 * 60;   //  2 min  — search results

const cache = new NodeCache({ stdTTL: CACHE_LIST, checkperiod: 120 });

// ─── Cached wrapper with stale-while-revalidate ──────────────────────────────
async function cached(key, ttl, fn) {
    const hit = cache.get(key);
    if (hit !== undefined) {
        // Stale-while-revalidate: if less than 20% TTL remaining, refresh in bg
        const ttlRemaining = cache.getTtl(key);
        if (ttlRemaining && (ttlRemaining - Date.now()) < ttl * 200) {
            fn().then((value) => cache.set(key, value, ttl)).catch(() => {});
        }
        return hit;
    }
    const value = await fn();
    cache.set(key, value, ttl);
    return value;
}

// ─── Cache warming on startup ────────────────────────────────────────────────
setTimeout(async () => {
    try {
        console.log('[Cache] Warming popular & trending...');
        await cached('popular_p1', CACHE_LIST, () => mdGetPopularManga(1));
        await cached('trending', CACHE_LIST, () => mdGetTrending());
        await cached('latest_updates', CACHE_LIST, () => mdGetLatestUpdates());
        console.log('[Cache] Warm-up complete ✓');
    } catch (err) {
        console.warn('[Cache] Warm-up failed:', err.message);
    }
}, 2000);

// ─── Public API (used by controllers) ────────────────────────────────────────

/**
 * Get popular / trending manga list.
 */
export async function getPopularManga(page = 1) {
    const key = `popular_p${page}`;
    return cached(key, CACHE_LIST, () => mdGetPopularManga(page));
}

/**
 * Get full manga detail including chapter list.
 * Falls back to Consumet providers when MangaDex has 0 readable chapters.
 */
export async function getMangaDetail(id) {
    const key = `detail_${id}`;
    return cached(key, CACHE_DETAIL, async () => {
        if (isConsumetId(id)) {
            return getConsumetMangaDetail(id);
        }

        const detail = await mdGetMangaDetail(id);
        if (!detail) return null;

        const readableChapters = (detail.chapters || []).filter(
            (ch) => !ch.externalUrl && ch.pages > 0
        );

        if (readableChapters.length > 0) {
            return { ...detail, chapters: readableChapters };
        }

        // MangaDex has no hosted chapters (DMCA, licensed, or external-only) — try fallback
        const { chapters: fallbackChapters, fallbackSource } = await findFallbackChapters(detail.title);
        if (fallbackChapters.length > 0) {
            return {
                ...detail,
                chapters: fallbackChapters,
                source: `mangadex+${fallbackSource}`,
            };
        }

        return detail;
    });
}

/**
 * Get chapter page image URLs.
 */
export async function getChapterPages(chapterId) {
    const key = `chapter_${chapterId}`;
    return cached(key, CACHE_CHAPTER, () => {
        if (isConsumetId(chapterId)) {
            return getConsumetChapterPages(chapterId);
        }

        const isMangaDexId = /^[0-9a-f-]{36}$/.test(chapterId);
        if (isMangaDexId) {
            return mdGetChapterPages(chapterId);
        }

        console.warn(`[data] Incompatible chapter ID: ${chapterId}`);
        throw new Error('Chapter pages unavailable: unsupported chapter ID.');
    });
}

/**
 * Search manga by query + optional filters.
 * Blends WeebCentral/MangaPill results on text queries so missing manhwa/manhua appear.
 */
export async function searchManga(query = '', filters = {}) {
    const key = `search_${query}_${JSON.stringify(filters)}`;
    return cached(key, CACHE_SEARCH, async () => {
        const hasQuery = Boolean(query && query.trim());
        const page = parseInt(filters.page) || 1;
        const hasTagFilters = Boolean(filters.genre || filters.genres || filters.excludeGenres || filters.type || filters.status || filters.rating);

        if (!hasQuery || page > 1 || hasTagFilters) {
            return mdSearchManga(query, filters);
        }

        const [mdRes, fallbackList] = await Promise.all([
            mdSearchManga(query, filters).catch((err) => {
                console.warn('[data] MangaDex search failed:', err.message);
                return { results: [], total: 0, totalPages: 1, currentPage: 1, source: 'mangadex' };
            }),
            searchConsumetManga(query).catch(() => []),
        ]);

        const seenTitles = new Set(
            mdRes.results.map((m) => m.title.toLowerCase().replace(/[^a-z0-9]/g, ''))
        );
        const uniqueFallback = fallbackList.filter((m) => {
            const norm = m.title.toLowerCase().replace(/[^a-z0-9]/g, '');
            if (!norm || seenTitles.has(norm)) return false;
            seenTitles.add(norm);
            return true;
        });

        const merged = [...mdRes.results, ...uniqueFallback];
        return {
            ...mdRes,
            results: merged,
            total: Math.max(mdRes.total || 0, merged.length),
            source: uniqueFallback.length > 0 ? 'mangadex+weebcentral' : mdRes.source,
        };
    });
}

/**
 * Get recently updated titles for the homepage.
 */
export async function getLatestUpdates() {
    const key = 'latest_updates';
    return cached(key, CACHE_LIST, () => mdGetLatestUpdates());
}

export const ALL_GENRES = mdGetTagsSync();
export const ALL_RATINGS = ['Safe', 'Suggestive', 'Erotica', 'Pornographic'];


/**
 * Expose cache stats for debugging (optional health endpoint).
 */
export function getCacheStats() {
    return cache.getStats();
}

/**
 * Get related manga by shared genres/tags.
 */
export async function getRelatedManga(id) {
    if (isConsumetId(id)) return [];
    const key = `related_${id}`;
    return cached(key, CACHE_DETAIL, () => mdGetRelatedManga(id));
}

/**
 * Get trending manga (recently popular).
 */
export async function getTrendingManga() {
    const key = 'trending';
    return cached(key, CACHE_LIST, () => mdGetTrending());
}