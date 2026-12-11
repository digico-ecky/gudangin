import {
  collection,
  db,
  doc,
  getCountFromServer,
  getDoc,
  getDocs,
  increment,
  limit,
  query,
  serverTimestamp,
  setDoc,
  type Transaction,
  type WriteBatch,
} from './db';
import type { QuotaDailyMetric } from '../types';
import {
  storeAttendanceLogsCol,
  storeMovementsCol,
  storeProductsCol,
  storeSalesOrdersCol,
} from './storeRefs';
import { getLocalDateKey, getLocalMonthKey, SPARK_LIMITS } from './utils';

const PENDING_READS_PREFIX = 'stokku_pending_reads_';
const BACKUP_MONTH_PREFIX = 'stokku_excel_backup_';
const METRICS_CHANGE_EVENT = 'stokku-quota-metrics-changed';
export const QUOTA_SHARD_COUNT = 5;

function getRandomQuotaShardRef(dateKey: string) {
  const shardId = Math.floor(Math.random() * QUOTA_SHARD_COUNT);
  return doc(db, 'system_metrics', `quota_${dateKey}_shard_${shardId}`);
}

export async function fetchDailyShardedMetrics(dateKey: string = getLocalDateKey()): Promise<{
  metric: QuotaDailyMetric;
  readCost: number;
}> {
  const shardRefs = Array.from({ length: QUOTA_SHARD_COUNT }, (_, idx) =>
    doc(db, 'system_metrics', `quota_${dateKey}_shard_${idx}`),
  );
  const legacyRef = doc(db, 'system_metrics', `quota_${dateKey}`);

  const [shardSnaps, legacySnap] = await Promise.all([
    Promise.all(shardRefs.map((ref) => getDoc(ref))),
    getDoc(legacyRef).catch(() => null),
  ]);

  let reads = 0;
  let writes = 0;
  let deletes = 0;
  let latestUpdatedAt: QuotaDailyMetric['updatedAt'] | undefined;

  for (const snap of [...shardSnaps, ...(legacySnap ? [legacySnap] : [])]) {
    if (!snap.exists()) continue;
    const data = snap.data() as Partial<QuotaDailyMetric>;
    reads += Number(data.reads) || 0;
    writes += Number(data.writes) || 0;
    deletes += Number(data.deletes) || 0;
    if (data.updatedAt) {
      latestUpdatedAt = data.updatedAt;
    }
  }

  return {
    metric: {
      dateKey,
      reads,
      writes,
      deletes,
      updatedAt: latestUpdatedAt,
    },
    readCost: QUOTA_SHARD_COUNT + (legacySnap ? 1 : 0),
  };
}

export interface BatchMetricsDelta {
  writes?: number;
  deletes?: number;
  productsDelta?: number;
  transactionsDelta?: number;
  attendanceDelta?: number;
}

function getPendingKey(dateKey: string = getLocalDateKey()): string {
  return `${PENDING_READS_PREFIX}${dateKey}`;
}

export function getPendingReads(dateKey: string = getLocalDateKey()): number {
  try {
    const raw = window.sessionStorage.getItem(getPendingKey(dateKey));
    return Math.max(0, Number.parseInt(raw || '0', 10) || 0);
  } catch {
    return 0;
  }
}

function setPendingReads(count: number, dateKey: string = getLocalDateKey()): void {
  try {
    window.sessionStorage.setItem(getPendingKey(dateKey), String(Math.max(0, count)));
    window.dispatchEvent(new CustomEvent(METRICS_CHANGE_EVENT));
  } catch {
    // Ignore storage errors in restricted contexts
  }
}

export function subscribePendingReads(cb: () => void): () => void {
  const handler = () => cb();
  window.addEventListener(METRICS_CHANGE_EVENT, handler);
  return () => window.removeEventListener(METRICS_CHANGE_EVENT, handler);
}

let flushingPromise: Promise<void> | null = null;

/**
 * Buffers document reads in sessionStorage and flushes to Firestore
 * every 20 reads (or manually via flushPendingReads) to avoid wasting writes.
 */
export function trackReads(count: number): void {
  if (!Number.isFinite(count) || count <= 0) return;
  const dateKey = getLocalDateKey();
  const next = getPendingReads(dateKey) + Math.floor(count);
  setPendingReads(next, dateKey);

  if (next >= 20) {
    void flushPendingReads(false);
  }
}

export async function flushPendingReads(force: boolean = true): Promise<void> {
  if (flushingPromise) return flushingPromise;
  const dateKey = getLocalDateKey();
  const pending = getPendingReads(dateKey);
  if (pending <= 0) return;
  if (!force && pending < 20) return;

  flushingPromise = (async () => {
    const amountToFlush = getPendingReads(dateKey);
    if (amountToFlush <= 0) return;
    setPendingReads(0, dateKey);
    try {
      await setDoc(
        getRandomQuotaShardRef(dateKey),
        {
          dateKey,
          reads: increment(amountToFlush),
          writes: increment(1),
          updatedAt: serverTimestamp(),
        },
        { merge: true },
      );
      window.dispatchEvent(new CustomEvent(METRICS_CHANGE_EVENT));
    } catch {
      // Restore buffered count if offline or unauthenticated
      setPendingReads(getPendingReads(dateKey) + amountToFlush, dateKey);
    } finally {
      flushingPromise = null;
    }
  })();

  return flushingPromise;
}

function computeBytesDelta(delta: BatchMetricsDelta): number {
  const prodBytes = (delta.productsDelta || 0) * SPARK_LIMITS.BYTES_PER_PRODUCT;
  const logBytes =
    ((delta.transactionsDelta || 0) + (delta.attendanceDelta || 0)) *
    SPARK_LIMITS.BYTES_PER_LOG;
  return prodBytes + logBytes;
}

/**
 * Attaches atomic quota & storage summary increments onto a Firestore WriteBatch.
 * Also folds any buffered sessionStorage reads into the daily counter without extra writes.
 */
export function applyMetricsToBatch(
  batch: WriteBatch,
  delta: BatchMetricsDelta,
): void {
  const dateKey = getLocalDateKey();
  const quotaRef = getRandomQuotaShardRef(dateKey);
  const pendingReads = getPendingReads(dateKey);
  const hasStorageDelta =
    Boolean(delta.productsDelta) ||
    Boolean(delta.transactionsDelta) ||
    Boolean(delta.attendanceDelta);
  const totalWrites = (delta.writes || 0) + 1 + (hasStorageDelta ? 1 : 0);

  const quotaPayload: Record<string, unknown> = {
    dateKey,
    writes: increment(totalWrites),
    updatedAt: serverTimestamp(),
  };

  if (delta.deletes && delta.deletes !== 0) {
    quotaPayload.deletes = increment(delta.deletes);
  }
  if (pendingReads > 0) {
    quotaPayload.reads = increment(pendingReads);
    setPendingReads(0, dateKey);
  }

  batch.set(quotaRef, quotaPayload, { merge: true });

  if (hasStorageDelta) {
    const storageRef = doc(db, 'system_metrics', 'storage_summary');
    const storagePayload: Record<string, unknown> = {
      updatedAt: serverTimestamp(),
      estimated_bytes: increment(computeBytesDelta(delta)),
    };
    if (delta.productsDelta) {
      storagePayload.total_docs_produk = increment(delta.productsDelta);
    }
    if (delta.transactionsDelta) {
      storagePayload.total_docs_transaksi = increment(delta.transactionsDelta);
    }
    if (delta.attendanceDelta) {
      storagePayload.total_docs_absen = increment(delta.attendanceDelta);
    }
    batch.set(storageRef, storagePayload, { merge: true });
  }
}

/**
 * Attaches atomic quota & storage summary increments onto a Firestore Transaction.
 */
export function applyMetricsToTransaction(
  transaction: Transaction,
  delta: BatchMetricsDelta,
): void {
  const dateKey = getLocalDateKey();
  const quotaRef = getRandomQuotaShardRef(dateKey);
  const pendingReads = getPendingReads(dateKey);
  const hasStorageDelta =
    Boolean(delta.productsDelta) ||
    Boolean(delta.transactionsDelta) ||
    Boolean(delta.attendanceDelta);

  const totalWrites = (delta.writes || 0) + 1 + (hasStorageDelta ? 1 : 0);

  const quotaPayload: Record<string, unknown> = {
    dateKey,
    writes: increment(totalWrites),
    updatedAt: serverTimestamp(),
  };

  if (delta.deletes && delta.deletes !== 0) {
    quotaPayload.deletes = increment(delta.deletes);
  }
  if (pendingReads > 0) {
    quotaPayload.reads = increment(pendingReads);
    setPendingReads(0, dateKey);
  }

  transaction.set(quotaRef, quotaPayload, { merge: true });

  if (hasStorageDelta) {
    const storageRef = doc(db, 'system_metrics', 'storage_summary');
    const storagePayload: Record<string, unknown> = {
      updatedAt: serverTimestamp(),
      estimated_bytes: increment(computeBytesDelta(delta)),
    };
    if (delta.productsDelta) {
      storagePayload.total_docs_produk = increment(delta.productsDelta);
    }
    if (delta.transactionsDelta) {
      storagePayload.total_docs_transaksi = increment(delta.transactionsDelta);
    }
    if (delta.attendanceDelta) {
      storagePayload.total_docs_absen = increment(delta.attendanceDelta);
    }
    transaction.set(storageRef, storagePayload, { merge: true });
  }
}

/**
 * Re-calibrates system_metrics/storage_summary across all registered stores
 * (plus any legacy root docs) using server-side getCountFromServer().
 */
export async function calibrateStorageSummary(): Promise<{
  total_docs_produk: number;
  total_docs_transaksi: number;
  total_docs_absen: number;
  estimated_bytes: number;
}> {
  const storesSnap = await getDocs(query(collection(db, 'stores'), limit(50)));
  const storeIds = storesSnap.docs.map((d) => d.id);

  let total_docs_produk = 0;
  let total_docs_mov = 0;
  let total_docs_orders = 0;
  let total_docs_absen = 0;
  let aggregationReadCost = Math.max(1, storesSnap.docs.length);

  // Include legacy root collections if present
  const [rootProd, rootMov, rootOrders, rootAbsen] = await Promise.all([
    getCountFromServer(collection(db, 'products')).catch(() => null),
    getCountFromServer(collection(db, 'stockMovements')).catch(() => null),
    getCountFromServer(collection(db, 'salesOrders')).catch(() => null),
    getCountFromServer(collection(db, 'attendanceLogs')).catch(() => null),
  ]);

  total_docs_produk += rootProd?.data().count || 0;
  total_docs_mov += rootMov?.data().count || 0;
  total_docs_orders += rootOrders?.data().count || 0;
  total_docs_absen += rootAbsen?.data().count || 0;
  aggregationReadCost += 4;

  // Count per tenant store subcollections
  const perStoreCounts = await Promise.all(
    storeIds.map(async (sid) => {
      const [pSnap, mSnap, oSnap, aSnap] = await Promise.all([
        getCountFromServer(storeProductsCol(sid)),
        getCountFromServer(storeMovementsCol(sid)),
        getCountFromServer(storeSalesOrdersCol(sid)),
        getCountFromServer(storeAttendanceLogsCol(sid)),
      ]);
      return {
        p: pSnap.data().count,
        m: mSnap.data().count,
        o: oSnap.data().count,
        a: aSnap.data().count,
      };
    }),
  );

  for (const counts of perStoreCounts) {
    total_docs_produk += counts.p;
    total_docs_mov += counts.m;
    total_docs_orders += counts.o;
    total_docs_absen += counts.a;
    aggregationReadCost +=
      Math.max(1, Math.ceil(counts.p / 1000)) +
      Math.max(1, Math.ceil(counts.m / 1000)) +
      Math.max(1, Math.ceil(counts.o / 1000)) +
      Math.max(1, Math.ceil(counts.a / 1000));
  }

  const total_docs_transaksi = total_docs_mov + total_docs_orders;
  const estimated_bytes =
    total_docs_produk * SPARK_LIMITS.BYTES_PER_PRODUCT +
    (total_docs_transaksi + total_docs_absen) * SPARK_LIMITS.BYTES_PER_LOG;

  const dateKey = getLocalDateKey();
  const pending = getPendingReads(dateKey) + aggregationReadCost;
  setPendingReads(0, dateKey);

  await Promise.all([
    setDoc(
      doc(db, 'system_metrics', 'storage_summary'),
      {
        total_docs_produk,
        total_docs_transaksi,
        total_docs_absen,
        estimated_bytes,
        lastCalibratedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      },
      { merge: true },
    ),
    setDoc(
      getRandomQuotaShardRef(dateKey),
      {
        dateKey,
        reads: increment(pending),
        writes: increment(2),
        updatedAt: serverTimestamp(),
      },
      { merge: true },
    ),
  ]);

  window.dispatchEvent(new CustomEvent(METRICS_CHANGE_EVENT));
  return {
    total_docs_produk,
    total_docs_transaksi,
    total_docs_absen,
    estimated_bytes,
  };
}

export function getMonthBackupTimestamp(
  monthKey: string,
  storeId: string = 'default',
): string | null {
  try {
    return window.localStorage.getItem(`${BACKUP_MONTH_PREFIX}${storeId}_${monthKey}`);
  } catch {
    return null;
  }
}

export function markMonthBackedUp(
  monthKey: string,
  storeId: string = 'default',
): void {
  try {
    window.localStorage.setItem(
      `${BACKUP_MONTH_PREFIX}${storeId}_${monthKey}`,
      new Date().toISOString(),
    );
    window.dispatchEvent(new CustomEvent(METRICS_CHANGE_EVENT));
  } catch {
    // Ignore storage errors
  }
}

export function getPreviousMonthKey(): string {
  const currentMonthKey = getLocalMonthKey();
  const [yStr, mStr] = currentMonthKey.split('-');
  const y = Number.parseInt(yStr || '2026', 10);
  const m = Number.parseInt(mStr || '1', 10);
  const prev = new Date(Date.UTC(y, m - 2, 1, 5, 0, 0));
  return getLocalMonthKey(prev);
}
