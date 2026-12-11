import {
  type CollectionReference,
  type DocumentData,
  db,
  getCountFromServer,
  getDocs,
  limit,
  orderBy,
  type Query,
  type QueryDocumentSnapshot,
  type QuerySnapshot,
  query,
  startAfter,
  where,
  writeBatch,
} from './db';
import {
  exportAttendanceReportToExcel,
  exportSalesReportToExcel,
} from './excelExport';
import {
  applyMetricsToBatch,
  flushPendingReads,
  markMonthBackedUp,
  trackReads,
} from './quotaTracker';
import {
  storeAttendanceLogsCol,
  storeMovementsCol,
  storeSalesOrdersCol,
} from './storeRefs';
import type {
  AttendanceLog,
  MonthPeriodOption,
  SalesOrder,
  StockMovement,
} from '../types';

export type ArchiveDomain = 'sales' | 'attendance';
export type RetentionMonths = 6 | 12;

export interface ArchiveMonthStats {
  monthKey: string;
  startDate: string;
  endDate: string;
  ordersCount: number;
  movementsCount: number;
  attendanceCount: number;
  totalDeletableEstimate: number;
}

export interface ArchiveCleanupResult {
  deletedOrders: number;
  deletedMovements: number;
  deletedAttendance: number;
  skippedDebtMovements: number;
  hasMoreRemaining: boolean;
}

const MAX_EXPORT_ROWS = 5000;
const BATCH_SCAN_LIMIT = 200;
const MAX_DELETE_PER_RUN = 800;

export async function countMonthArchiveRecords(
  storeId: string,
  domain: ArchiveDomain,
  month: Pick<MonthPeriodOption, 'monthKey' | 'startDate' | 'endDate'>,
): Promise<ArchiveMonthStats> {
  if (domain === 'sales') {
    const [ordersSnap, movSnap] = await Promise.all([
      getCountFromServer(
        query(
          storeSalesOrdersCol(storeId),
          where('dateKey', '>=', month.startDate),
          where('dateKey', '<=', month.endDate),
        ),
      ),
      getCountFromServer(
        query(
          storeMovementsCol(storeId),
          where('dateKey', '>=', month.startDate),
          where('dateKey', '<=', month.endDate),
        ),
      ),
    ]);
    trackReads(2);
    const ordersCount = ordersSnap.data().count || 0;
    const movementsCount = movSnap.data().count || 0;
    return {
      monthKey: month.monthKey,
      startDate: month.startDate,
      endDate: month.endDate,
      ordersCount,
      movementsCount,
      attendanceCount: 0,
      totalDeletableEstimate: ordersCount + movementsCount,
    };
  }

  const attSnap = await getCountFromServer(
    query(
      storeAttendanceLogsCol(storeId),
      where('dateKey', '>=', month.startDate),
      where('dateKey', '<=', month.endDate),
    ),
  );
  trackReads(1);
  const attendanceCount = attSnap.data().count || 0;
  return {
    monthKey: month.monthKey,
    startDate: month.startDate,
    endDate: month.endDate,
    ordersCount: 0,
    movementsCount: 0,
    attendanceCount,
    totalDeletableEstimate: attendanceCount,
  };
}

async function fetchMonthCollectionForExport(
  colRef: CollectionReference<DocumentData>,
  startDate: string,
  endDate: string,
): Promise<QueryDocumentSnapshot<DocumentData>[]> {
  const collected: QueryDocumentSnapshot<DocumentData>[] = [];
  let cursor: QueryDocumentSnapshot<DocumentData> | null = null;
  const pageSize = 300;

  while (collected.length < MAX_EXPORT_ROWS) {
    const base = query(
      colRef,
      where('dateKey', '>=', startDate),
      where('dateKey', '<=', endDate),
      orderBy('dateKey', 'asc'),
    );
    const q: Query<DocumentData> = cursor
      ? query(base, startAfter(cursor), limit(pageSize))
      : query(base, limit(pageSize));
    const snap: QuerySnapshot<DocumentData> = await getDocs(q);
    trackReads(Math.max(1, snap.docs.length));
    if (snap.empty) break;

    collected.push(...snap.docs);
    if (snap.docs.length < pageSize) break;
    cursor = snap.docs[snap.docs.length - 1];
  }

  return collected.slice(0, MAX_EXPORT_ROWS);
}

export async function downloadMonthArchiveExcel(params: {
  storeId: string;
  domain: ArchiveDomain;
  month: MonthPeriodOption;
}): Promise<{ exportedCount: number; truncatedAtLimit: boolean }> {
  const { storeId, domain, month } = params;
  const periodLabel = `Arsip Bulanan ${month.label} (${month.startDate} s/d ${month.endDate})`;

  if (domain === 'sales') {
    const [orderDocs, movDocs] = await Promise.all([
      fetchMonthCollectionForExport(
        storeSalesOrdersCol(storeId),
        month.startDate,
        month.endDate,
      ),
      fetchMonthCollectionForExport(
        storeMovementsCol(storeId),
        month.startDate,
        month.endDate,
      ),
    ]);
    const orders = orderDocs.map((d) => ({ id: d.id, ...d.data() }) as SalesOrder);
    const movements = movDocs.map(
      (d) => ({ id: d.id, ...d.data() }) as StockMovement,
    );

    await exportSalesReportToExcel({
      periodLabel,
      fileName: `arsip-penjualan-stok-${storeId}-${month.monthKey}.xlsx`,
      orders,
      movements,
    });
    markMonthBackedUp(month.monthKey, storeId);
    await flushPendingReads(true);
    return {
      exportedCount: orders.length + movements.length,
      truncatedAtLimit:
        orderDocs.length >= MAX_EXPORT_ROWS || movDocs.length >= MAX_EXPORT_ROWS,
    };
  }

  const attDocs = await fetchMonthCollectionForExport(
    storeAttendanceLogsCol(storeId),
    month.startDate,
    month.endDate,
  );
  const logs = attDocs.map((d) => ({ id: d.id, ...d.data() }) as AttendanceLog);

  const { getCachedStoreEmployees } = await import('./masterDataCache');
  await exportAttendanceReportToExcel({
    periodLabel,
    fileName: `arsip-presensi-lembur-${storeId}-${month.monthKey}.xlsx`,
    logs,
    employees: getCachedStoreEmployees(storeId),
  });
  markMonthBackedUp(`absen_${month.monthKey}`, storeId);
  await flushPendingReads(true);
  return {
    exportedCount: logs.length,
    truncatedAtLimit: attDocs.length >= MAX_EXPORT_ROWS,
  };
}

async function purgeMonthCollection(params: {
  colRef: CollectionReference<DocumentData>;
  startDate: string;
  endDate: string;
  maxDeletes: number;
  shouldSkip?: (docData: DocumentData) => boolean;
}): Promise<{ deleted: number; skipped: number; hitCapOrMore: boolean }> {
  const { colRef, startDate, endDate, maxDeletes, shouldSkip } = params;
  let deleted = 0;
  let skipped = 0;
  let cursor: QueryDocumentSnapshot<DocumentData> | null = null;
  let hitCapOrMore = false;

  while (deleted < maxDeletes) {
    const remainingBudget = Math.min(BATCH_SCAN_LIMIT, maxDeletes - deleted);
    const base = query(
      colRef,
      where('dateKey', '>=', startDate),
      where('dateKey', '<=', endDate),
      orderBy('dateKey', 'asc'),
    );
    const q: Query<DocumentData> = cursor
      ? query(base, startAfter(cursor), limit(remainingBudget))
      : query(base, limit(remainingBudget));

    const snap: QuerySnapshot<DocumentData> = await getDocs(q);
    trackReads(Math.max(1, snap.docs.length));
    if (snap.empty) {
      hitCapOrMore = false;
      break;
    }

    const batch = writeBatch(db);
    let batchDeletes = 0;

    for (const d of snap.docs) {
      if (shouldSkip && shouldSkip(d.data())) {
        skipped += 1;
        continue;
      }
      batch.delete(d.ref);
      batchDeletes += 1;
    }

    if (batchDeletes > 0) {
      applyMetricsToBatch(batch, {
        writes: batchDeletes,
        deletes: batchDeletes,
      });
      await batch.commit();
      deleted += batchDeletes;
    }

    cursor = snap.docs[snap.docs.length - 1];
    if (snap.docs.length < remainingBudget) {
      hitCapOrMore = false;
      break;
    }
    if (deleted >= maxDeletes) {
      hitCapOrMore = true;
      break;
    }
  }

  return { deleted, skipped, hitCapOrMore };
}

export async function purgeMonthArchiveRecords(
  storeId: string,
  domain: ArchiveDomain,
  month: Pick<MonthPeriodOption, 'startDate' | 'endDate'>,
): Promise<ArchiveCleanupResult> {
  if (domain === 'sales') {
    const ordersRes = await purgeMonthCollection({
      colRef: storeSalesOrdersCol(storeId),
      startDate: month.startDate,
      endDate: month.endDate,
      maxDeletes: MAX_DELETE_PER_RUN,
    });

    const movBudget = Math.max(0, MAX_DELETE_PER_RUN - ordersRes.deleted);
    const movRes =
      movBudget > 0
        ? await purgeMonthCollection({
            colRef: storeMovementsCol(storeId),
            startDate: month.startDate,
            endDate: month.endDate,
            maxDeletes: movBudget,
            // Never purge inbound stock movements that still have unpaid/partial stock debt
            shouldSkip: (data) => {
              const m = data as Partial<StockMovement>;
              return (
                m.type === 'in' &&
                (m.debtStatus === 'debt' || m.debtStatus === 'partial')
              );
            },
          })
        : { deleted: 0, skipped: 0, hitCapOrMore: true };

    return {
      deletedOrders: ordersRes.deleted,
      deletedMovements: movRes.deleted,
      deletedAttendance: 0,
      skippedDebtMovements: movRes.skipped,
      hasMoreRemaining: ordersRes.hitCapOrMore || movRes.hitCapOrMore,
    };
  }

  const attRes = await purgeMonthCollection({
    colRef: storeAttendanceLogsCol(storeId),
    startDate: month.startDate,
    endDate: month.endDate,
    maxDeletes: MAX_DELETE_PER_RUN,
  });

  return {
    deletedOrders: 0,
    deletedMovements: 0,
    deletedAttendance: attRes.deleted,
    skippedDebtMovements: 0,
    hasMoreRemaining: attRes.hitCapOrMore,
  };
}
