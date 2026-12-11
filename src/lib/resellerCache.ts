import { getDocs, limit, query, where } from './db';
import { trackReads } from './quotaTracker';
import { storeResellersCol } from './storeRefs';
import type { Reseller } from '../types';

export interface CachedResellerItem {
  id: string;
  name: string;
  phone: string;
  isActive: boolean;
}

interface CacheEnvelope {
  cachedAt: number;
  items: CachedResellerItem[];
}

const ACTIVE_CACHE_PREFIX = 'gudangin_active_resellers_';
const ALL_CACHE_PREFIX = 'gudangin_all_resellers_';
const CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
const MAX_RESELLERS_QUERY = 100;

function readSessionCache(key: string): CachedResellerItem[] | null {
  try {
    const raw = window.sessionStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CacheEnvelope;
    if (!parsed || !Array.isArray(parsed.items)) return null;
    if (Date.now() - Number(parsed.cachedAt || 0) > CACHE_TTL_MS) {
      window.sessionStorage.removeItem(key);
      return null;
    }
    return parsed.items;
  } catch {
    return null;
  }
}

function writeSessionCache(key: string, items: CachedResellerItem[]): void {
  try {
    const payload: CacheEnvelope = {
      cachedAt: Date.now(),
      items,
    };
    window.sessionStorage.setItem(key, JSON.stringify(payload));
  } catch {
    // Ignore storage errors in restricted environments
  }
}

export function invalidateResellersCache(storeId: string): void {
  if (!storeId) return;
  try {
    window.sessionStorage.removeItem(`${ACTIVE_CACHE_PREFIX}${storeId}`);
    window.sessionStorage.removeItem(`${ALL_CACHE_PREFIX}${storeId}`);
  } catch {
    // Ignore storage errors
  }
}

export function cacheActiveResellersFromList(
  storeId: string,
  resellers: Array<Pick<Reseller, 'id' | 'name' | 'phone' | 'isActive'>>,
): void {
  if (!storeId) return;
  const allItems: CachedResellerItem[] = resellers
    .map((r) => ({
      id: r.id,
      name: r.name,
      phone: r.phone || '',
      isActive: Boolean(r.isActive),
    }))
    .sort((a, b) => a.name.localeCompare(b.name, 'id'));
  const activeItems = allItems.filter((r) => r.isActive);
  writeSessionCache(`${ALL_CACHE_PREFIX}${storeId}`, allItems);
  writeSessionCache(`${ACTIVE_CACHE_PREFIX}${storeId}`, activeItems);
}

/**
 * Fetches active resellers for packing scan dropdown, served from sessionStorage
 * cache whenever available so repeated scans avoid extra database reads.
 */
export async function getActiveResellersCached(
  storeId: string,
  forceRefresh = false,
): Promise<CachedResellerItem[]> {
  if (!storeId) return [];
  const cacheKey = `${ACTIVE_CACHE_PREFIX}${storeId}`;

  if (!forceRefresh) {
    const cached = readSessionCache(cacheKey);
    if (cached !== null) return cached;
  }

  const snap = await getDocs(
    query(
      storeResellersCol(storeId),
      where('isActive', '==', true),
      limit(MAX_RESELLERS_QUERY),
    ),
  );
  trackReads(Math.max(1, snap.docs.length));

  const items: CachedResellerItem[] = snap.docs
    .map((d) => {
      const data = d.data() as Partial<Reseller>;
      return {
        id: d.id,
        name: String(data.name || ''),
        phone: String(data.phone || ''),
        isActive: Boolean(data.isActive),
      };
    })
    .filter((item) => item.name.length > 0)
    .sort((a, b) => a.name.localeCompare(b.name, 'id'));

  writeSessionCache(cacheKey, items);
  return items;
}

/**
 * Fetches all resellers (active + inactive) for Sales Report order-source filter,
 * cached in sessionStorage for 30 minutes to save reads.
 */
export async function getAllResellersCached(
  storeId: string,
  forceRefresh = false,
): Promise<CachedResellerItem[]> {
  if (!storeId) return [];
  const cacheKey = `${ALL_CACHE_PREFIX}${storeId}`;

  if (!forceRefresh) {
    const cached = readSessionCache(cacheKey);
    if (cached !== null) return cached;
  }

  const snap = await getDocs(
    query(storeResellersCol(storeId), limit(MAX_RESELLERS_QUERY)),
  );
  trackReads(Math.max(1, snap.docs.length));

  const items: CachedResellerItem[] = snap.docs
    .map((d) => {
      const data = d.data() as Partial<Reseller>;
      return {
        id: d.id,
        name: String(data.name || ''),
        phone: String(data.phone || ''),
        isActive: Boolean(data.isActive),
      };
    })
    .filter((item) => item.name.length > 0)
    .sort((a, b) => a.name.localeCompare(b.name, 'id'));

  writeSessionCache(cacheKey, items);
  writeSessionCache(
    `${ACTIVE_CACHE_PREFIX}${storeId}`,
    items.filter((i) => i.isActive),
  );
  return items;
}
