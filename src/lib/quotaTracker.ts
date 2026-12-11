import type { Transaction, WriteBatch } from './db';
import type { QuotaDailyMetric } from '../types';
import { getLocalDateKey, getLocalMonthKey } from './utils';

const BACKUP_MONTH_PREFIX = 'stokku_excel_backup_';
const METRICS_CHANGE_EVENT = 'stokku-quota-metrics-changed';
export const QUOTA_SHARD_COUNT = 5;

export interface BatchMetricsDelta {
  reads?: number;
  writes?: number;
  deletes?: number;
  productsDelta?: number;
  transactionsDelta?: number;
  attendanceDelta?: number;
  docsDelta?: number;
  bytesDelta?: number;
  dateKey?: string;
}

export async function fetchDailyShardedMetrics(
  dateKey: string = getLocalDateKey(),
): Promise<{
  total: QuotaDailyMetric;
  shards: Array<{ id: string; reads: number; writes: number; deletes: number }>;
}> {
  return {
    total: { dateKey, reads: 0, writes: 0, deletes: 0 },
    shards: [],
  };
}

export function getPendingReads(_dateKey: string = getLocalDateKey()): number {
  return 0;
}

export function subscribePendingReads(_cb: () => void): () => void {
  return () => {};
}

export function trackReads(_count: number): void {
  // No-op: quota tracking disabled after migrating to MySQL
}

export async function flushPendingReads(_force: boolean = true): Promise<void> {
  // No-op: quota tracking disabled after migrating to MySQL
}

export function applyMetricsToBatch(
  _batch: WriteBatch,
  _delta: BatchMetricsDelta,
): void {
  // No-op: quota tracking disabled after migrating to MySQL
}

export function applyMetricsToTransaction(
  _tx: Transaction,
  _delta: BatchMetricsDelta,
): void {
  // No-op: quota tracking disabled after migrating to MySQL
}

export async function calibrateStorageSummary(): Promise<{
  total_docs: number;
  estimated_bytes: number;
}> {
  return { total_docs: 0, estimated_bytes: 0 };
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
