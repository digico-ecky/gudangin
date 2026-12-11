import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  type DocumentData,
  getDocs,
  handleFirestoreError,
  limit,
  orderBy,
  type Query,
  type QueryDocumentSnapshot,
  type QuerySnapshot,
  query,
  startAfter,
  where,
} from '../lib/db';
import {
  Archive,
  ChevronDown,
  FileSpreadsheet,
  RefreshCw,
  Store,
  Undo2,
} from 'lucide-react';
import { ArchiveCleanupPanel } from '../components/ArchiveCleanupPanel';
import { useAuth } from '../context/AuthContext';
import { exportSalesReportToExcel } from '../lib/excelExport';
import { subscribeStoreResellers } from '../lib/masterDataCache';
import { voidInboundMovement, voidSalesOrder } from '../lib/stockVoid';
import {
  flushPendingReads,
  getMonthBackupTimestamp,
  getPreviousMonthKey,
  markMonthBackedUp,
  trackReads,
} from '../lib/quotaTracker';
import type { CachedResellerItem } from '../lib/resellerCache';
import {
  storeDailySummariesCol,
  storeMovementsCol,
  storeSalesOrdersCol,
} from '../lib/storeRefs';
import {
  formatRupiah,
  getAvailableMonths,
  getLastNDaysKeys,
  getLocalDateKey,
  getLocalMonthKey,
  slugifyStoreId,
} from '../lib/utils';
import {
  type DailySummary,
  OperationType,
  type SalesOrder,
  type StockMovement,
} from '../types';

const PAGE_SIZE = 50;
const MAX_SUMMARY_DAYS = 90;
const MAX_EXPORT_ROWS = 5000;

function addDaysToDateKey(dateKey: string, deltaDays: number): string {
  const [y, m, d] = dateKey.split('-').map((n) => Number.parseInt(n, 10));
  const dt = new Date(y, (m || 1) - 1, d || 1);
  dt.setDate(dt.getDate() + deltaDays);
  return getLocalDateKey(dt);
}

function diffDaysInclusive(startKey: string, endKey: string): number {
  const [sy, sm, sd] = startKey.split('-').map((n) => Number.parseInt(n, 10));
  const [ey, em, ed] = endKey.split('-').map((n) => Number.parseInt(n, 10));
  const startMs = new Date(sy, (sm || 1) - 1, sd || 1).getTime();
  const endMs = new Date(ey, (em || 1) - 1, ed || 1).getTime();
  return Math.floor((endMs - startMs) / (1000 * 60 * 60 * 24)) + 1;
}

function matchesOrderSourceFilter(
  item: { type?: 'in' | 'out'; orderSource?: 'main' | 'reseller'; resellerId?: string },
  filterVal: string,
  isMovement = false,
): boolean {
  if (filterVal === 'all') return true;
  if (isMovement && item.type !== 'out') return false;
  if (filterVal === 'main') return item.orderSource !== 'reseller';
  if (filterVal.startsWith('reseller:')) {
    const targetId = filterVal.slice('reseller:'.length);
    return item.orderSource === 'reseller' && item.resellerId === targetId;
  }
  return true;
}

export function SalesReportView() {
  const { userProfile } = useAuth();
  const storeId = userProfile?.storeId || '';
  const todayKey = getLocalDateKey();
  const currentMonthKey = getLocalMonthKey();
  const availableMonths = useMemo(() => getAvailableMonths(3), []);
  const minAllowedDate90 = useMemo(() => getLastNDaysKeys(MAX_SUMMARY_DAYS)[0] || todayKey, [todayKey]);

  // Default: Bulan Ini; supports Per Bulan (3 bln), Harian, or Rentang Tanggal (maks 90 hari)
  const [periodMode, setPeriodMode] = useState<'month' | 'today' | 'range'>('month');
  const [selectedMonthKey, setSelectedMonthKey] = useState(currentMonthKey);
  const [selectedDate, setSelectedDate] = useState(todayKey);
  const [rangeStartDate, setRangeStartDate] = useState(() => `${currentMonthKey}-01`);
  const [rangeEndDate, setRangeEndDate] = useState(todayKey);

  const [filterType, setFilterType] = useState<'all' | 'out' | 'in'>('all');
  const [orderSourceFilter, setOrderSourceFilter] = useState<string>('all');
  const [resellers, setResellers] = useState<CachedResellerItem[]>([]);

  const [loading, setLoading] = useState(true);
  const [loadingMoreOrders, setLoadingMoreOrders] = useState(false);
  const [loadingMoreMovs, setLoadingMoreMovs] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [archiveOpenSignal, setArchiveOpenSignal] = useState(0);
  const isStoreAdmin = userProfile?.role === 'admin';
  const [voidTarget, setVoidTarget] = useState<
    | {
        kind: 'order';
        order: SalesOrder;
      }
    | {
        kind: 'movement';
        movement: StockMovement;
      }
    | null
  >(null);
  const [voiding, setVoiding] = useState(false);

  // Summary data loaded strictly from /dailySummaries/{dateKey} (max 90 docs)
  const [dailySummaries, setDailySummaries] = useState<DailySummary[]>([]);

  // Progressive pagination for Sales Orders (limit 50 + startAfter)
  const [orders, setOrders] = useState<SalesOrder[]>([]);
  const [ordersHasMore, setOrdersHasMore] = useState(false);
  const [lastOrderCursor, setLastOrderCursor] = useState<QueryDocumentSnapshot | null>(null);

  // Progressive pagination for Stock Movements (limit 50 + startAfter)
  const [movements, setMovements] = useState<StockMovement[]>([]);
  const [movHasMore, setMovHasMore] = useState(false);
  const [lastMovCursor, setLastMovCursor] = useState<QueryDocumentSnapshot | null>(null);

  const activeRange = useMemo(() => {
    if (periodMode === 'today') {
      const safeDate =
        selectedDate < minAllowedDate90
          ? minAllowedDate90
          : selectedDate > todayKey
            ? todayKey
            : selectedDate;
      return {
        startDate: safeDate,
        endDate: safeDate,
        label: safeDate === todayKey ? `Hari Ini (${safeDate})` : `Tanggal ${safeDate}`,
        monthKey: safeDate.slice(0, 7),
      };
    }

    if (periodMode === 'range') {
      const safeStart =
        rangeStartDate < minAllowedDate90
          ? minAllowedDate90
          : rangeStartDate > todayKey
            ? todayKey
            : rangeStartDate;
      let safeEnd = rangeEndDate > todayKey ? todayKey : rangeEndDate;
      if (safeEnd < safeStart) safeEnd = safeStart;
      if (diffDaysInclusive(safeStart, safeEnd) > MAX_SUMMARY_DAYS) {
        const cappedEnd = addDaysToDateKey(safeStart, MAX_SUMMARY_DAYS - 1);
        safeEnd = cappedEnd > todayKey ? todayKey : cappedEnd;
      }
      return {
        startDate: safeStart,
        endDate: safeEnd,
        label: `${safeStart} s/d ${safeEnd}`,
        monthKey: safeEnd.slice(0, 7),
      };
    }

    const found =
      availableMonths.find((m) => m.monthKey === selectedMonthKey) ||
      availableMonths[0];
    return {
      startDate: found.startDate,
      endDate: found.endDate,
      label: found.label,
      monthKey: found.monthKey,
    };
  }, [
    periodMode,
    selectedDate,
    rangeStartDate,
    rangeEndDate,
    minAllowedDate90,
    todayKey,
    availableMonths,
    selectedMonthKey,
  ]);

  const handleRangeStartChange = (val: string) => {
    const nextStart = val < minAllowedDate90 ? minAllowedDate90 : val > todayKey ? todayKey : val;
    setRangeStartDate(nextStart);
    if (rangeEndDate < nextStart) {
      setRangeEndDate(nextStart);
    } else if (diffDaysInclusive(nextStart, rangeEndDate) > MAX_SUMMARY_DAYS) {
      const capped = addDaysToDateKey(nextStart, MAX_SUMMARY_DAYS - 1);
      setRangeEndDate(capped > todayKey ? todayKey : capped);
    }
  };

  const handleRangeEndChange = (val: string) => {
    const nextEnd = val > todayKey ? todayKey : val < minAllowedDate90 ? minAllowedDate90 : val;
    setRangeEndDate(nextEnd);
    if (rangeStartDate > nextEnd) {
      setRangeStartDate(nextEnd);
    } else if (diffDaysInclusive(rangeStartDate, nextEnd) > MAX_SUMMARY_DAYS) {
      const cappedStart = addDaysToDateKey(nextEnd, -(MAX_SUMMARY_DAYS - 1));
      setRangeStartDate(cappedStart < minAllowedDate90 ? minAllowedDate90 : cappedStart);
    }
  };

  useEffect(() => {
    if (!storeId) {
      setResellers([]);
      return;
    }
    return subscribeStoreResellers(storeId, (list) => {
      setResellers(
        list.map((r) => ({
          id: r.id,
          name: r.name,
          phone: r.phone || '',
          isActive: Boolean(r.isActive),
        })),
      );
    });
  }, [storeId]);

  const fetchSummaryAndInitialRows = useCallback(async () => {
    if (!storeId) return;
    setLoading(true);
    setNotice(null);
    try {
      const summariesCol = storeDailySummariesCol(storeId);
      const salesCol = storeSalesOrdersCol(storeId);
      const movCol = storeMovementsCol(storeId);

      const [summariesSnap, orderSnap, movSnap] = await Promise.all([
        getDocs(
          query(
            summariesCol,
            where('dateKey', '>=', activeRange.startDate),
            where('dateKey', '<=', activeRange.endDate),
            orderBy('dateKey', 'desc'),
            limit(MAX_SUMMARY_DAYS),
          ),
        ),
        getDocs(
          query(
            salesCol,
            where('dateKey', '>=', activeRange.startDate),
            where('dateKey', '<=', activeRange.endDate),
            orderBy('dateKey', 'desc'),
            limit(PAGE_SIZE + 1),
          ),
        ),
        getDocs(
          query(
            movCol,
            where('dateKey', '>=', activeRange.startDate),
            where('dateKey', '<=', activeRange.endDate),
            orderBy('dateKey', 'desc'),
            limit(PAGE_SIZE + 1),
          ),
        ),
      ]);

      trackReads(
        Math.max(1, summariesSnap.docs.length) +
          orderSnap.docs.length +
          movSnap.docs.length,
      );

      setDailySummaries(
        summariesSnap.docs.map((d) => ({ id: d.id, ...d.data() }) as DailySummary),
      );

      const orderDocs = orderSnap.docs.slice(0, PAGE_SIZE);
      setOrders(orderDocs.map((d) => ({ id: d.id, ...d.data() }) as SalesOrder));
      setOrdersHasMore(orderSnap.docs.length > PAGE_SIZE);
      setLastOrderCursor(orderDocs.length > 0 ? orderDocs[orderDocs.length - 1] : null);

      const movDocs = movSnap.docs.slice(0, PAGE_SIZE);
      setMovements(movDocs.map((d) => ({ id: d.id, ...d.data() }) as StockMovement));
      setMovHasMore(movSnap.docs.length > PAGE_SIZE);
      setLastMovCursor(movDocs.length > 0 ? movDocs[movDocs.length - 1] : null);
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, `stores/${storeId}/dailySummaries`);
    } finally {
      setLoading(false);
    }
  }, [storeId, activeRange.startDate, activeRange.endDate]);

  useEffect(() => {
    void fetchSummaryAndInitialRows();
  }, [fetchSummaryAndInitialRows]);

  const handleLoadMoreOrders = async () => {
    if (!storeId || !ordersHasMore || !lastOrderCursor || loadingMoreOrders) return;
    setLoadingMoreOrders(true);
    try {
      const snap = await getDocs(
        query(
          storeSalesOrdersCol(storeId),
          where('dateKey', '>=', activeRange.startDate),
          where('dateKey', '<=', activeRange.endDate),
          orderBy('dateKey', 'desc'),
          startAfter(lastOrderCursor),
          limit(PAGE_SIZE + 1),
        ),
      );
      trackReads(Math.max(1, snap.docs.length));

      const slice = snap.docs.slice(0, PAGE_SIZE);
      setOrders((prev) => [
        ...prev,
        ...slice.map((d) => ({ id: d.id, ...d.data() }) as SalesOrder),
      ]);
      setOrdersHasMore(snap.docs.length > PAGE_SIZE);
      setLastOrderCursor(slice.length > 0 ? slice[slice.length - 1] : lastOrderCursor);
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, `stores/${storeId}/salesOrders`);
    } finally {
      setLoadingMoreOrders(false);
    }
  };

  const handleLoadMoreMovements = async () => {
    if (!storeId || !movHasMore || !lastMovCursor || loadingMoreMovs) return;
    setLoadingMoreMovs(true);
    try {
      const snap = await getDocs(
        query(
          storeMovementsCol(storeId),
          where('dateKey', '>=', activeRange.startDate),
          where('dateKey', '<=', activeRange.endDate),
          orderBy('dateKey', 'desc'),
          startAfter(lastMovCursor),
          limit(PAGE_SIZE + 1),
        ),
      );
      trackReads(Math.max(1, snap.docs.length));

      const slice = snap.docs.slice(0, PAGE_SIZE);
      setMovements((prev) => [
        ...prev,
        ...slice.map((d) => ({ id: d.id, ...d.data() }) as StockMovement),
      ]);
      setMovHasMore(snap.docs.length > PAGE_SIZE);
      setLastMovCursor(slice.length > 0 ? slice[slice.length - 1] : lastMovCursor);
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, `stores/${storeId}/stockMovements`);
    } finally {
      setLoadingMoreMovs(false);
    }
  };

  // Pre-aggregate period totals, margin/profit & per-channel stats purely from dailySummaries (0 extra reads)
  const aggregatedSummaries = useMemo(() => {
    let totalRevenue = 0;
    let totalCost = 0;
    let totalProfit = 0;
    let totalPackages = 0;
    let totalOutUnits = 0;
    let totalInUnits = 0;

    let mainPackages = 0;
    let mainItems = 0;
    let mainRevenue = 0;
    let mainCost = 0;
    let mainProfit = 0;

    const resellerMap = new Map<
      string,
      {
        id: string;
        name: string;
        orders: number;
        items: number;
        revenue: number;
        cost: number;
        profit: number;
      }
    >();

    for (const day of dailySummaries) {
      const dayOrders = Number(day.totalOrders || 0);
      const dayRevenue = Number(day.totalRevenue || 0);
      const dayCost = Number(day.totalCost || 0);
      const dayProfit =
        day.totalProfit !== undefined
          ? Number(day.totalProfit)
          : day.totalCost !== undefined
            ? dayRevenue - dayCost
            : 0;
      const dayOut = Number(day.totalItemsOut || 0);

      totalRevenue += dayRevenue;
      totalCost += dayCost;
      totalProfit += dayProfit;
      totalPackages += dayOrders;
      totalOutUnits += dayOut;
      totalInUnits += Number(day.totalItemsIn || 0);

      let dayResellerPackages = 0;
      let dayResellerItems = 0;
      let dayResellerRevenue = 0;
      let dayResellerCost = 0;
      let dayResellerProfit = 0;

      if (day.resellers && typeof day.resellers === 'object') {
        for (const [rId, stat] of Object.entries(day.resellers)) {
          if (!stat) continue;
          const ordersCount = Number(stat.orders || 0);
          const itemsCount = Number(stat.items || 0);
          const revAmount = Number(stat.revenue || 0);
          const costAmount = Number(stat.cost || 0);
          const profitAmount =
            stat.profit !== undefined
              ? Number(stat.profit)
              : stat.cost !== undefined
                ? revAmount - costAmount
                : 0;

          dayResellerPackages += ordersCount;
          dayResellerItems += itemsCount;
          dayResellerRevenue += revAmount;
          dayResellerCost += costAmount;
          dayResellerProfit += profitAmount;

          const existing = resellerMap.get(rId);
          if (existing) {
            existing.orders += ordersCount;
            existing.items += itemsCount;
            existing.revenue += revAmount;
            existing.cost += costAmount;
            existing.profit += profitAmount;
            if (stat.name) existing.name = stat.name;
          } else {
            resellerMap.set(rId, {
              id: rId,
              name: stat.name || rId,
              orders: ordersCount,
              items: itemsCount,
              revenue: revAmount,
              cost: costAmount,
              profit: profitAmount,
            });
          }
        }
      }

      if (day.mainStore) {
        mainPackages += Number(day.mainStore.orders || 0);
        mainItems += Number(day.mainStore.items || 0);
        mainRevenue += Number(day.mainStore.revenue || 0);
        mainCost += Number(day.mainStore.cost || 0);
        mainProfit +=
          day.mainStore.profit !== undefined
            ? Number(day.mainStore.profit)
            : day.mainStore.cost !== undefined
              ? Number(day.mainStore.revenue || 0) - Number(day.mainStore.cost || 0)
              : 0;
      } else {
        mainPackages += Math.max(0, dayOrders - dayResellerPackages);
        mainItems += Math.max(0, dayOut - dayResellerItems);
        mainRevenue += Math.max(0, dayRevenue - dayResellerRevenue);
        mainCost += Math.max(0, dayCost - dayResellerCost);
        if (day.totalProfit !== undefined || day.totalCost !== undefined) {
          mainProfit += dayProfit - dayResellerProfit;
        }
      }
    }

    const resellerBreakdown = Array.from(resellerMap.values()).sort(
      (a, b) => b.revenue - a.revenue || a.name.localeCompare(b.name, 'id'),
    );

    return {
      totalRevenue,
      totalCost,
      totalProfit,
      totalPackages,
      totalOutUnits,
      totalInUnits,
      mainPackages,
      mainItems,
      mainRevenue,
      mainCost,
      mainProfit,
      resellerMap,
      resellerBreakdown,
    };
  }, [dailySummaries]);

  const visibleOrders = useMemo(() => {
    if (orderSourceFilter === 'all') return orders;
    return orders.filter((o) => matchesOrderSourceFilter(o, orderSourceFilter, false));
  }, [orders, orderSourceFilter]);

  const visibleMovements = useMemo(() => {
    return movements.filter((m) => {
      if (filterType !== 'all' && m.type !== filterType) return false;
      if (orderSourceFilter !== 'all') {
        return matchesOrderSourceFilter(m, orderSourceFilter, true);
      }
      return true;
    });
  }, [movements, filterType, orderSourceFilter]);

  const summary = useMemo(() => {
    if (orderSourceFilter === 'all') {
      return {
        totalRevenue: aggregatedSummaries.totalRevenue,
        totalCost: aggregatedSummaries.totalCost,
        totalProfit: aggregatedSummaries.totalProfit,
        totalPackages: aggregatedSummaries.totalPackages,
        totalOutUnits: aggregatedSummaries.totalOutUnits,
        totalInUnits: aggregatedSummaries.totalInUnits,
        unitsExact: true,
      };
    }

    const loadedOutUnits = visibleOrders.reduce((s, o) => s + Number(o.totalQty || 0), 0);

    if (orderSourceFilter === 'main') {
      const unitsVal =
        aggregatedSummaries.mainItems > 0 ? aggregatedSummaries.mainItems : loadedOutUnits;
      return {
        totalRevenue: aggregatedSummaries.mainRevenue,
        totalCost: aggregatedSummaries.mainCost,
        totalProfit: aggregatedSummaries.mainProfit,
        totalPackages: aggregatedSummaries.mainPackages,
        totalOutUnits: unitsVal,
        totalInUnits: 0,
        unitsExact: aggregatedSummaries.mainItems > 0 || !ordersHasMore,
      };
    }

    if (orderSourceFilter.startsWith('reseller:')) {
      const targetId = orderSourceFilter.slice('reseller:'.length);
      const stat = aggregatedSummaries.resellerMap.get(targetId);
      const unitsVal = stat && stat.items > 0 ? stat.items : loadedOutUnits;
      return {
        totalRevenue: stat?.revenue || 0,
        totalCost: stat?.cost || 0,
        totalProfit: stat?.profit || 0,
        totalPackages: stat?.orders || 0,
        totalOutUnits: unitsVal,
        totalInUnits: 0,
        unitsExact: Boolean(stat && stat.items > 0) || !ordersHasMore,
      };
    }

    return {
      totalRevenue: aggregatedSummaries.totalRevenue,
      totalCost: aggregatedSummaries.totalCost,
      totalProfit: aggregatedSummaries.totalProfit,
      totalPackages: aggregatedSummaries.totalPackages,
      totalOutUnits: aggregatedSummaries.totalOutUnits,
      totalInUnits: aggregatedSummaries.totalInUnits,
      unitsExact: true,
    };
  }, [orderSourceFilter, aggregatedSummaries, visibleOrders, ordersHasMore]);

  // Combine cached store resellers + resellers from dailySummaries + loaded orders
  const resellerOptions = useMemo(() => {
    const map = new Map<string, CachedResellerItem>();
    for (const r of resellers) {
      map.set(r.id, r);
    }
    for (const r of aggregatedSummaries.resellerBreakdown) {
      if (!map.has(r.id)) {
        map.set(r.id, {
          id: r.id,
          name: r.name,
          phone: '',
          isActive: false,
        });
      }
    }
    for (const o of orders) {
      if (o.orderSource === 'reseller' && o.resellerId && !map.has(o.resellerId)) {
        map.set(o.resellerId, {
          id: o.resellerId,
          name: o.resellerName || o.resellerId,
          phone: '',
          isActive: false,
        });
      }
    }
    return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name, 'id'));
  }, [resellers, aggregatedSummaries.resellerBreakdown, orders]);

  const selectedResellerObj = useMemo(() => {
    if (!orderSourceFilter.startsWith('reseller:')) return null;
    const id = orderSourceFilter.slice('reseller:'.length);
    return resellerOptions.find((r) => r.id === id) || null;
  }, [orderSourceFilter, resellerOptions]);

  const sourceFilterLabel = useMemo(() => {
    if (orderSourceFilter === 'main') return 'Toko Utama (Harga Umum)';
    if (selectedResellerObj) return `Reseller: ${selectedResellerObj.name}`;
    return undefined;
  }, [orderSourceFilter, selectedResellerObj]);

  const fetchPeriodCollectionBounded = useCallback(
    async (
      colName: 'salesOrders' | 'stockMovements',
      maxRows: number,
    ): Promise<QueryDocumentSnapshot<DocumentData>[]> => {
      if (!storeId) return [];
      const collected: QueryDocumentSnapshot<DocumentData>[] = [];
      let cursor: QueryDocumentSnapshot<DocumentData> | null = null;
      const batchSize = 300;
      const targetCol =
        colName === 'salesOrders'
          ? storeSalesOrdersCol(storeId)
          : storeMovementsCol(storeId);

      while (collected.length < maxRows) {
        const base = query(
          targetCol,
          where('dateKey', '>=', activeRange.startDate),
          where('dateKey', '<=', activeRange.endDate),
          orderBy('dateKey', 'desc'),
        );
        const q: Query<DocumentData> = cursor
          ? query(base, startAfter(cursor), limit(batchSize))
          : query(base, limit(batchSize));

        const snap: QuerySnapshot<DocumentData> = await getDocs(q);
        trackReads(Math.max(1, snap.docs.length));
        if (snap.empty) break;

        collected.push(...snap.docs);
        if (snap.docs.length < batchSize) break;
        cursor = snap.docs[snap.docs.length - 1];
      }

      return collected.slice(0, maxRows);
    },
    [storeId, activeRange.startDate, activeRange.endDate],
  );

  const handleExportExcel = async () => {
    if (!storeId) return;
    setExporting(true);
    setNotice(null);
    try {
      let periodOrders: SalesOrder[] = orders;
      let periodMovements: StockMovement[] = movements;

      if (ordersHasMore || movHasMore) {
        const [orderDocs, movDocs] = await Promise.all([
          ordersHasMore
            ? fetchPeriodCollectionBounded('salesOrders', MAX_EXPORT_ROWS)
            : Promise.resolve(null),
          movHasMore
            ? fetchPeriodCollectionBounded('stockMovements', MAX_EXPORT_ROWS)
            : Promise.resolve(null),
        ]);
        if (orderDocs) {
          periodOrders = orderDocs.map((d) => ({ id: d.id, ...d.data() }) as SalesOrder);
        }
        if (movDocs) {
          periodMovements = movDocs.map(
            (d) => ({ id: d.id, ...d.data() }) as StockMovement,
          );
        }
      }

      const exportOrders =
        orderSourceFilter === 'all'
          ? periodOrders
          : periodOrders.filter((o) =>
              matchesOrderSourceFilter(o, orderSourceFilter, false),
            );
      const exportMovements =
        orderSourceFilter === 'all'
          ? periodMovements
          : periodMovements.filter((m) =>
              matchesOrderSourceFilter(m, orderSourceFilter, true),
            );

      const suffix =
        periodMode === 'month'
          ? activeRange.monthKey
          : periodMode === 'today'
            ? activeRange.startDate
            : `${activeRange.startDate}_sd_${activeRange.endDate}`;
      const fileName = selectedResellerObj
        ? `tagihan-reseller-${slugifyStoreId(selectedResellerObj.name)}-${suffix}.xlsx`
        : `laporan-penjualan-stok-${storeId}-${suffix}.xlsx`;

      await exportSalesReportToExcel({
        periodLabel: activeRange.label,
        fileName,
        orders: exportOrders,
        movements: exportMovements,
        sourceFilterLabel,
      });

      if (periodMode === 'month' && orderSourceFilter === 'all') {
        markMonthBackedUp(activeRange.monthKey, storeId);
      }
      await flushPendingReads(true);
      setNotice(
        selectedResellerObj
          ? `Tagihan Excel Reseller "${selectedResellerObj.name}" (${exportOrders.length} paket, ${formatRupiah(summary.totalRevenue)}) berhasil diunduh.`
          : `Backup Excel "${activeRange.label}" (${exportOrders.length} resi, ${exportMovements.length} mutasi) berhasil diunduh.`,
      );
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, 'export_sales_excel');
    } finally {
      setExporting(false);
    }
  };

  const handleConfirmVoid = async () => {
    if (!storeId || !isStoreAdmin || !voidTarget || voiding) return;
    setVoiding(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      if (voidTarget.kind === 'order') {
        const res = await voidSalesOrder({
          storeId,
          resiNumber: voidTarget.order.resiNumber,
        });
        setNotice(
          `Resi ${res.resiNumber} berhasil dibatalkan (Void). ${res.restoredUnits} unit stok dikembalikan & rekap harian dikoreksi (-${formatRupiah(res.reversedRevenue)}).`,
        );
      } else {
        const m = voidTarget.movement;
        if (m.type === 'out' && m.shopeeResi) {
          const res = await voidSalesOrder({
            storeId,
            resiNumber: m.shopeeResi,
          });
          setNotice(
            `Resi ${res.resiNumber} berhasil dibatalkan (Void). ${res.restoredUnits} unit stok dikembalikan & rekap harian dikoreksi (-${formatRupiah(res.reversedRevenue)}).`,
          );
        } else if (m.type === 'in') {
          const res = await voidInboundMovement({
            storeId,
            movementId: m.id,
          });
          setNotice(
            `Restok "${res.productName}" (+${res.revertedQty} unit) berhasil dibatalkan (Void) & rekap harian dikoreksi.`,
          );
        } else {
          throw new Error('Mutasi keluar tanpa nomor resi tidak dapat di-void otomatis.');
        }
      }
      setVoidTarget(null);
      await fetchSummaryAndInitialRows();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes('permission') || msg.includes('PERMISSION_DENIED')) {
        handleFirestoreError(error, OperationType.WRITE, `stores/${storeId}/dailySummaries`);
      }
      setErrorMsg(msg);
      setVoidTarget(null);
    } finally {
      setVoiding(false);
    }
  };

  const prevMonthKey = getPreviousMonthKey();
  const prevMonthNeedsBackup = !getMonthBackupTimestamp(prevMonthKey, storeId || 'default');

  return (
    <div className="space-y-6">
      {/* Monthly Excel Backup Reminder */}
      {prevMonthNeedsBackup && (
        <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-3">
            <FileSpreadsheet className="w-5 h-5 text-amber-700 shrink-0 mt-0.5" />
            <div>
              <p className="text-xs font-bold text-amber-900">
                Pengingat Backup Excel Bulanan ({prevMonthKey})
              </p>
              <p className="text-xs text-amber-800 mt-0.5">
                Data penjualan bulan lalu belum dibackup ke Excel (.xlsx). Pilih bulan {prevMonthKey} lalu klik Export Excel untuk arsip permanen.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              setPeriodMode('month');
              if (availableMonths.some((m) => m.monthKey === prevMonthKey)) {
                setSelectedMonthKey(prevMonthKey);
              }
            }}
            className="px-3.5 py-2 text-xs font-semibold text-white bg-amber-600 rounded-lg hover:bg-amber-700 whitespace-nowrap shrink-0 cursor-pointer"
          >
            Pilih Bulan {prevMonthKey}
          </button>
        </div>
      )}

      {/* Filter & Excel Export Bar */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-col lg:flex-row lg:items-end justify-between gap-4">
        <div className="flex flex-wrap items-end gap-3">
          <div>
            <label className="block text-[11px] font-medium text-slate-500 mb-1">
              Mode Periode (Maks 90 Hari)
            </label>
            <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
              <button
                type="button"
                onClick={() => setPeriodMode('month')}
                className={`px-3 py-1.5 text-xs font-semibold rounded-md cursor-pointer whitespace-nowrap ${
                  periodMode === 'month'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Per Bulan (Default Bulan Ini)
              </button>
              <button
                type="button"
                onClick={() => setPeriodMode('today')}
                className={`px-3 py-1.5 text-xs font-semibold rounded-md cursor-pointer whitespace-nowrap ${
                  periodMode === 'today'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Harian
              </button>
              <button
                type="button"
                onClick={() => setPeriodMode('range')}
                className={`px-3 py-1.5 text-xs font-semibold rounded-md cursor-pointer whitespace-nowrap ${
                  periodMode === 'range'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Rentang (Maks 90 Hr)
              </button>
            </div>
          </div>

          {periodMode === 'month' ? (
            <div>
              <label className="block text-[11px] font-medium text-slate-500 mb-1">
                Pilih Bulan (Maks 3 Bulan)
              </label>
              <select
                value={selectedMonthKey}
                onChange={(e) => setSelectedMonthKey(e.target.value)}
                className="px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-orange-500"
              >
                {availableMonths.map((m) => (
                  <option key={m.monthKey} value={m.monthKey}>
                    {m.label}
                  </option>
                ))}
              </select>
            </div>
          ) : periodMode === 'today' ? (
            <div>
              <label className="block text-[11px] font-medium text-slate-500 mb-1">
                Tanggal Laporan
              </label>
              <input
                type="date"
                min={minAllowedDate90}
                max={todayKey}
                value={selectedDate}
                onChange={(e) => setSelectedDate(e.target.value || todayKey)}
                className="px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
              />
            </div>
          ) : (
            <div className="flex flex-wrap items-end gap-2">
              <div>
                <label className="block text-[11px] font-medium text-slate-500 mb-1">
                  Dari Tanggal
                </label>
                <input
                  type="date"
                  min={minAllowedDate90}
                  max={todayKey}
                  value={rangeStartDate}
                  onChange={(e) =>
                    handleRangeStartChange(e.target.value || minAllowedDate90)
                  }
                  className="px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-500 mb-1">
                  Sampai Tanggal
                </label>
                <input
                  type="date"
                  min={minAllowedDate90}
                  max={todayKey}
                  value={rangeEndDate}
                  onChange={(e) => handleRangeEndChange(e.target.value || todayKey)}
                  className="px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
                />
              </div>
            </div>
          )}

          <div>
            <label className="block text-[11px] font-medium text-slate-500 mb-1">
              Sumber Order / Reseller
            </label>
            <select
              value={orderSourceFilter}
              onChange={(e) => setOrderSourceFilter(e.target.value)}
              aria-label="Filter sumber order atau reseller"
              className="px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-orange-500"
            >
              <option value="all">Semua Sumber Order</option>
              <option value="main">Toko Utama (Harga Umum)</option>
              {resellerOptions.map((r) => (
                <option key={r.id} value={`reseller:${r.id}`}>
                  Reseller: {r.name}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-[11px] font-medium text-slate-500 mb-1">
              Filter Mutasi Dimuat
            </label>
            <select
              value={filterType}
              onChange={(e) => setFilterType(e.target.value as 'all' | 'out' | 'in')}
              className="px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-orange-500"
            >
              <option value="all">Semua (Masuk &amp; Keluar)</option>
              <option value="out">Penjualan (Keluar)</option>
              <option value="in">Restok (Masuk)</option>
            </select>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void fetchSummaryAndInitialRows()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Muat Ulang
          </button>
          <button
            type="button"
            onClick={() => setArchiveOpenSignal((n) => n + 1)}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-slate-700 bg-slate-50 border border-slate-300 rounded-lg hover:bg-slate-100 cursor-pointer whitespace-nowrap"
          >
            <Archive className="w-3.5 h-3.5 text-orange-600" />
            Arsip &amp; Hapus Log Per Bulan
          </button>
          <button
            type="button"
            onClick={() => void handleExportExcel()}
            disabled={
              exporting ||
              (summary.totalPackages === 0 &&
                summary.totalInUnits === 0 &&
                orders.length === 0 &&
                movements.length === 0)
            }
            className="inline-flex items-center gap-2 px-4 py-2 text-sm font-semibold text-white bg-emerald-700 rounded-lg hover:bg-emerald-800 disabled:opacity-50 cursor-pointer"
          >
            <FileSpreadsheet className="w-4 h-4" />
            {exporting
              ? 'Menyiapkan Excel...'
              : selectedResellerObj
                ? 'Export Tagihan Reseller (.xlsx)'
                : 'Export Excel (.xlsx)'}
          </button>
        </div>
      </div>

      {notice && (
        <div className="bg-emerald-50 border border-emerald-200 text-emerald-900 rounded-xl px-4 py-3 text-xs font-medium">
          {notice}
        </div>
      )}

      {errorMsg && (
        <div className="bg-red-50 border border-red-200 text-red-900 rounded-xl px-4 py-3 text-xs font-medium">
          {errorMsg}
        </div>
      )}

      {/* Focused Reseller Billing Summary Banner (Read directly from dailySummaries) */}
      {selectedResellerObj && (
        <div className="bg-white border border-orange-200 rounded-xl p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2 text-orange-700">
              <Store className="w-4 h-4 shrink-0" />
              <span className="text-xs font-semibold">
                Ringkasan Tagihan Reseller ({activeRange.label})
              </span>
            </div>
            <h3 className="text-lg font-bold text-slate-900">
              {selectedResellerObj.name}
            </h3>
            {selectedResellerObj.phone && (
              <p className="text-xs font-mono text-slate-500 tabular-nums">
                WhatsApp: {selectedResellerObj.phone}
              </p>
            )}
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 sm:gap-6 pt-3 lg:pt-0 border-t lg:border-t-0 border-slate-100">
            <div>
              <p className="text-[11px] font-medium text-slate-500">Total Paket</p>
              <p className="text-lg font-bold font-mono text-slate-900 tabular-nums">
                {summary.totalPackages.toLocaleString('id-ID')} resi
              </p>
            </div>
            <div>
              <p className="text-[11px] font-medium text-slate-500">
                Unit ({summary.unitsExact ? 'Lengkap' : 'Dimuat'})
              </p>
              <p className="text-lg font-bold font-mono text-slate-900 tabular-nums">
                {summary.totalOutUnits.toLocaleString('id-ID')}
                {!summary.unitsExact ? '+' : ''} unit
              </p>
            </div>
            <div>
              <p className="text-[11px] font-medium text-slate-500">Total Omzet</p>
              <p className="text-lg font-bold font-mono text-orange-600 tabular-nums">
                {formatRupiah(summary.totalRevenue)}
              </p>
            </div>
            <div>
              <p className="text-[11px] font-medium text-slate-500">Total Margin / Profit</p>
              <p
                className={`text-lg font-bold font-mono tabular-nums ${
                  summary.totalProfit >= 0 ? 'text-emerald-700' : 'text-red-600'
                }`}
              >
                {formatRupiah(summary.totalProfit)}
              </p>
            </div>
          </div>
        </div>
      )}

      {/* DailySummaries Pre-Aggregated Summary Cards (max 90 docs read) */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <p className="text-xs font-medium text-slate-500">
            Omzet Penjualan ({activeRange.label})
          </p>
          <p className="mt-2 text-xl font-bold font-mono text-slate-900 tabular-nums">
            {formatRupiah(summary.totalRevenue)}
          </p>
          <p className="mt-1 text-[11px] font-mono text-slate-500 tabular-nums">
            HPP: {formatRupiah(summary.totalCost)}
          </p>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <p className="text-xs font-medium text-slate-500">
            Total Margin / Profit
          </p>
          <p
            className={`mt-2 text-xl font-bold font-mono tabular-nums ${
              summary.totalProfit >= 0 ? 'text-emerald-700' : 'text-red-600'
            }`}
          >
            {formatRupiah(summary.totalProfit)}
          </p>
          <p className="mt-1 text-[11px] font-mono text-slate-500 tabular-nums">
            {summary.totalRevenue > 0
              ? `Margin ${((summary.totalProfit / summary.totalRevenue) * 100).toFixed(1)}%`
              : 'Omzet Rp 0'}
          </p>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <p className="text-xs font-medium text-slate-500">Paket Resi</p>
          <p className="mt-2 text-xl font-bold font-mono text-orange-600 tabular-nums">
            {summary.totalPackages.toLocaleString('id-ID')}
          </p>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <p className="text-xs font-medium text-slate-500">
            {orderSourceFilter === 'all' ? 'Total Unit Keluar' : 'Unit Keluar'}
          </p>
          <p className="mt-2 text-xl font-bold font-mono text-slate-900 tabular-nums">
            {summary.totalOutUnits.toLocaleString('id-ID')}
            {!summary.unitsExact ? '+' : ''}
          </p>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <p className="text-xs font-medium text-slate-500">Total Unit Masuk</p>
          <p className="mt-2 text-xl font-bold font-mono text-emerald-700 tabular-nums">
            {summary.totalInUnits.toLocaleString('id-ID')}
          </p>
        </div>
      </div>

      {/* Per-Channel & Reseller Performance Summary Cards from dailySummaries (0 extra reads) */}
      {orderSourceFilter === 'all' &&
        (aggregatedSummaries.mainPackages > 0 ||
          aggregatedSummaries.resellerBreakdown.length > 0) && (
          <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">
                  Rekap Penjualan &amp; Margin per Channel / Reseller ({activeRange.label})
                </h3>
                <p className="text-xs text-slate-500">
                  Dihitung langsung dari rekap harian ({dailySummaries.length} hari tercatat). Klik channel untuk memfokuskan laporan.
                </p>
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              <button
                type="button"
                onClick={() => setOrderSourceFilter('main')}
                className="text-left p-3.5 rounded-lg border border-slate-200 hover:border-orange-400 hover:bg-orange-50/30 transition-colors cursor-pointer space-y-1.5"
              >
                <p className="text-xs font-bold text-slate-900 truncate">Toko Utama</p>
                <div className="flex items-baseline justify-between gap-2 text-xs font-mono text-slate-600 tabular-nums">
                  <span>
                    {aggregatedSummaries.mainPackages.toLocaleString('id-ID')} resi ·{' '}
                    {aggregatedSummaries.mainItems.toLocaleString('id-ID')} unit
                  </span>
                  <span className="font-bold text-slate-900">
                    {formatRupiah(aggregatedSummaries.mainRevenue)}
                  </span>
                </div>
                <div className="flex items-center justify-between text-[11px] font-mono tabular-nums">
                  <span className="text-slate-500">Margin / Profit</span>
                  <span
                    className={`font-bold ${
                      aggregatedSummaries.mainProfit >= 0
                        ? 'text-emerald-700'
                        : 'text-red-600'
                    }`}
                  >
                    {formatRupiah(aggregatedSummaries.mainProfit)}
                  </span>
                </div>
              </button>

              {aggregatedSummaries.resellerBreakdown.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setOrderSourceFilter(`reseller:${item.id}`)}
                  className="text-left p-3.5 rounded-lg border border-slate-200 hover:border-orange-400 hover:bg-orange-50/30 transition-colors cursor-pointer space-y-1.5"
                >
                  <p className="text-xs font-bold text-slate-900 truncate">{item.name}</p>
                  <div className="flex items-baseline justify-between gap-2 text-xs font-mono text-slate-600 tabular-nums">
                    <span>
                      {item.orders.toLocaleString('id-ID')} resi ·{' '}
                      {item.items.toLocaleString('id-ID')} unit
                    </span>
                    <span className="font-bold text-orange-600">
                      {formatRupiah(item.revenue)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between text-[11px] font-mono tabular-nums">
                    <span className="text-slate-500">Margin / Profit</span>
                    <span
                      className={`font-bold ${
                        item.profit >= 0 ? 'text-emerald-700' : 'text-red-600'
                      }`}
                    >
                      {formatRupiah(item.profit)}
                    </span>
                  </div>
                </button>
              ))}
            </div>
          </div>
        )}

      {/* Shopee Sales Orders Table (Progressive limit 50 + startAfter "Muat Lebih Banyak") */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-base font-semibold text-slate-900">
              Rekap Paket Resi ({activeRange.label})
            </h3>
            <p className="text-xs text-slate-500">
              {orderSourceFilter === 'all'
                ? `Menampilkan ${visibleOrders.length} resi terbaru · Muat bertahap per ${PAGE_SIZE} baris`
                : `Menampilkan ${visibleOrders.length} resi cocok dari ${orders.length} resi yang dimuat`}
            </p>
          </div>
          {ordersHasMore && (
            <span className="text-xs font-mono text-slate-500">
              Masih ada data berikutnya
            </span>
          )}
        </div>
        {loading ? (
          <div className="p-8 text-center text-sm text-slate-500">
            Memuat data resi...
          </div>
        ) : visibleOrders.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-500">
            {orders.length > 0
              ? 'Belum ada resi cocok pada baris yang dimuat. Klik "Muat Lebih Banyak" untuk memeriksa data sebelumnya.'
              : 'Tidak ada paket resi yang diproses pada periode ini.'}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-600">
                  <th className="py-2.5 px-4">Tanggal</th>
                  <th className="py-2.5 px-4">Nomor Resi</th>
                  <th className="py-2.5 px-4">Sumber Order</th>
                  <th className="py-2.5 px-4">Rincian Barang</th>
                  <th className="py-2.5 px-4 text-right">Total Qty</th>
                  <th className="py-2.5 px-4 text-right">Omzet &amp; Margin</th>
                  <th className="py-2.5 px-4">Dikemas Oleh</th>
                  {isStoreAdmin && <th className="py-2.5 px-4 text-right">Aksi</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {visibleOrders.map((order) => {
                  const orderProfit =
                    order.totalProfit !== undefined
                      ? order.totalProfit
                      : order.totalCost !== undefined
                        ? order.totalRevenue - order.totalCost
                        : null;
                  return (
                    <tr key={order.id}>
                      <td className="py-3 px-4 font-mono text-xs text-slate-600 whitespace-nowrap">
                        {order.dateKey}
                      </td>
                      <td className="py-3 px-4 font-mono font-semibold text-slate-900 whitespace-nowrap">
                        {order.resiNumber}
                      </td>
                      <td className="py-3 px-4 text-xs whitespace-nowrap">
                        {order.orderSource === 'reseller' ? (
                          <span className="font-semibold text-orange-700">
                            Channel: {order.resellerName || '-'}
                          </span>
                        ) : (
                          <span className="text-slate-600">Toko Utama</span>
                        )}
                      </td>
                      <td className="py-3 px-4 text-xs text-slate-700">
                        {order.items
                          .map((i) => `${i.productName} (${i.qty}x)`)
                          .join(' · ')}
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums">
                        {order.totalQty}
                      </td>
                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        <p className="font-mono font-semibold text-slate-900 tabular-nums">
                          {formatRupiah(order.totalRevenue)}
                        </p>
                        {orderProfit !== null && (
                          <p
                            className={`text-[11px] font-mono tabular-nums ${
                              orderProfit >= 0 ? 'text-emerald-700' : 'text-red-600'
                            }`}
                          >
                            Profit: {formatRupiah(orderProfit)}
                          </p>
                        )}
                      </td>
                      <td className="py-3 px-4 text-xs text-slate-600 whitespace-nowrap">
                        {order.packedByName}
                      </td>
                      {isStoreAdmin && (
                        <td className="py-3 px-4 text-right whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => setVoidTarget({ kind: 'order', order })}
                            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-red-700 bg-red-50 border border-red-200 rounded-md hover:bg-red-100 cursor-pointer"
                          >
                            <Undo2 className="w-3 h-3" />
                            Void
                          </button>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {!loading && ordersHasMore && (
          <div className="px-5 py-3.5 border-t border-slate-200 bg-slate-50 flex justify-center">
            <button
              type="button"
              disabled={loadingMoreOrders}
              onClick={() => void handleLoadMoreOrders()}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-slate-800 bg-white border border-slate-300 rounded-lg hover:bg-slate-100 disabled:opacity-50 cursor-pointer"
            >
              <ChevronDown className="w-3.5 h-3.5 text-orange-600" />
              {loadingMoreOrders
                ? 'Memuat Resi...'
                : `Muat Lebih Banyak (+${PAGE_SIZE} Resi)`}
            </button>
          </div>
        )}
      </div>

      {/* Detailed Stock Movement Table (Progressive limit 50 + startAfter "Muat Lebih Banyak") */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-base font-semibold text-slate-900">
              Rincian Pergerakan Stok ({activeRange.label})
            </h3>
            <p className="text-xs text-slate-500">
              Menampilkan {visibleMovements.length} mutasi dari {movements.length} yang dimuat · Muat bertahap per {PAGE_SIZE} baris
            </p>
          </div>
          {movHasMore && (
            <span className="text-xs font-mono text-slate-500">
              Masih ada mutasi berikutnya
            </span>
          )}
        </div>
        {loading ? (
          <div className="p-8 text-center text-sm text-slate-500">
            Memuat data mutasi stok...
          </div>
        ) : visibleMovements.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-500">
            {movements.length > 0
              ? 'Belum ada mutasi cocok pada baris yang dimuat. Klik "Muat Lebih Banyak" untuk memeriksa data sebelumnya.'
              : 'Tidak ada mutasi stok pada periode atau filter yang dipilih.'}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-600">
                  <th className="py-2.5 px-4">Tanggal</th>
                  <th className="py-2.5 px-4">Jenis</th>
                  <th className="py-2.5 px-4">Barang &amp; Type</th>
                  <th className="py-2.5 px-4">Resi &amp; Sumber Order</th>
                  <th className="py-2.5 px-4 text-right">Qty</th>
                  <th className="py-2.5 px-4">Status Hutang</th>
                  <th className="py-2.5 px-4 text-right">Nilai</th>
                  <th className="py-2.5 px-4">Operator</th>
                  {isStoreAdmin && <th className="py-2.5 px-4 text-right">Aksi</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {visibleMovements.map((m) => {
                  const paidQty = Number(m.debtPaidQty || 0);
                  const remainingDebt = Math.max(0, m.qty - paidQty);
                  const canVoidMovement = m.type === 'in' || Boolean(m.shopeeResi);
                  return (
                    <tr key={m.id}>
                      <td className="py-2.5 px-4 font-mono text-xs text-slate-600 whitespace-nowrap">
                        {m.dateKey}
                      </td>
                      <td className="py-2.5 px-4 text-xs font-semibold whitespace-nowrap">
                        {m.type === 'in' ? (
                          <span className="text-emerald-700">Masuk</span>
                        ) : (
                          <span className="text-orange-700">Keluar</span>
                        )}
                      </td>
                      <td className="py-2.5 px-4">
                        <p className="font-medium text-slate-900">{m.productName}</p>
                        <p className="text-xs text-slate-500">{m.typeSummary}</p>
                      </td>
                      <td className="py-2.5 px-4 text-xs text-slate-600 whitespace-nowrap">
                        <p className="font-mono">{m.shopeeResi || '—'}</p>
                        {m.type === 'out' && (
                          <p className="text-[11px] text-slate-500">
                            {m.orderSource === 'reseller'
                              ? `Reseller: ${m.resellerName || '-'}`
                              : 'Toko Utama'}
                          </p>
                        )}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono font-semibold tabular-nums">
                        {m.type === 'in' ? `+${m.qty}` : `-${m.qty}`}
                      </td>
                      <td className="py-2.5 px-4 text-xs whitespace-nowrap font-medium">
                        {m.type !== 'in' ? (
                          <span className="text-slate-400">—</span>
                        ) : m.debtStatus === 'debt' ? (
                          <span className="text-red-600 font-semibold font-mono tabular-nums">
                            Hutang ({remainingDebt} unit)
                          </span>
                        ) : m.debtStatus === 'partial' ? (
                          <span className="text-amber-600 font-semibold font-mono tabular-nums">
                            Cicil ({paidQty}/{m.qty})
                          </span>
                        ) : (
                          <span className="text-emerald-700">Lunas</span>
                        )}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono text-slate-700 tabular-nums whitespace-nowrap">
                        {m.type === 'out' ? formatRupiah(m.totalAmount) : '—'}
                      </td>
                      <td className="py-2.5 px-4 text-xs text-slate-600 whitespace-nowrap">
                        {m.operatorName}
                      </td>
                      {isStoreAdmin && (
                        <td className="py-2.5 px-4 text-right whitespace-nowrap">
                          {canVoidMovement ? (
                            <button
                              type="button"
                              onClick={() => setVoidTarget({ kind: 'movement', movement: m })}
                              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-red-700 bg-red-50 border border-red-200 rounded-md hover:bg-red-100 cursor-pointer"
                            >
                              <Undo2 className="w-3 h-3" />
                              Void
                            </button>
                          ) : (
                            <span className="text-xs text-slate-400">—</span>
                          )}
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {!loading && movHasMore && (
          <div className="px-5 py-3.5 border-t border-slate-200 bg-slate-50 flex justify-center">
            <button
              type="button"
              disabled={loadingMoreMovs}
              onClick={() => void handleLoadMoreMovements()}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-slate-800 bg-white border border-slate-300 rounded-lg hover:bg-slate-100 disabled:opacity-50 cursor-pointer"
            >
              <ChevronDown className="w-3.5 h-3.5 text-orange-600" />
              {loadingMoreMovs
                ? 'Memuat Mutasi...'
                : `Muat Lebih Banyak (+${PAGE_SIZE} Mutasi)`}
            </button>
          </div>
        )}
      </div>

      {/* Arsip & Pembersihan Data Lama Per Bulan */}
      <ArchiveCleanupPanel
        domain="sales"
        openSignal={archiveOpenSignal}
        onCleaned={() => void fetchSummaryAndInitialRows()}
      />

      {/* Void Salah Scan Confirmation Modal (Admin Toko Only) */}
      {voidTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-2xl max-w-md w-full p-5 space-y-4 shadow-xl">
            <div className="flex items-start gap-3">
              <div className="p-2.5 rounded-xl bg-red-50 text-red-700 shrink-0">
                <Undo2 className="w-5 h-5" />
              </div>
              <div>
                <h3 className="text-base font-bold text-slate-900">
                  {voidTarget.kind === 'order' || voidTarget.movement.type === 'out'
                    ? 'Batalkan Resi Salah Scan (Void)?'
                    : 'Batalkan Stok Masuk Salah Scan (Void)?'}
                </h3>
                <p className="text-xs text-slate-600 mt-1">
                  {voidTarget.kind === 'order' ? (
                    <>
                      Resi <span className="font-mono font-bold text-slate-900">{voidTarget.order.resiNumber}</span>{' '}
                      ({voidTarget.order.totalQty} unit, {formatRupiah(voidTarget.order.totalRevenue)}) akan dihapus. Stok fisik seluruh barang di resi ini dikembalikan dan rekap harian {voidTarget.order.dateKey} otomatis dikoreksi.
                    </>
                  ) : voidTarget.movement.type === 'out' ? (
                    <>
                      Membatalkan mutasi keluar ini akan membatalkan seluruh resi{' '}
                      <span className="font-mono font-bold text-slate-900">{voidTarget.movement.shopeeResi}</span>{' '}
                      sekaligus mengembalikan stok semua barang di resi tersebut dan mengoreksi rekap harian {voidTarget.movement.dateKey}.
                    </>
                  ) : (
                    <>
                      Catatan masuk{' '}
                      <span className="font-semibold text-slate-900">
                        {voidTarget.movement.productName} (+{voidTarget.movement.qty} unit)
                      </span>{' '}
                      pada {voidTarget.movement.dateKey} akan dihapus, stok fisik dikurangi kembali, dan rekap harian otomatis dikoreksi.
                    </>
                  )}
                </p>
              </div>
            </div>
            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                disabled={voiding}
                onClick={() => setVoidTarget(null)}
                className="px-4 py-2 text-xs font-semibold text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 cursor-pointer"
              >
                Batal
              </button>
              <button
                type="button"
                disabled={voiding}
                onClick={() => void handleConfirmVoid()}
                className="px-4 py-2 text-xs font-semibold text-white bg-red-600 rounded-lg hover:bg-red-700 disabled:opacity-50 cursor-pointer"
              >
                {voiding ? 'Memproses Void...' : 'Ya, Batalkan & Koreksi Stok'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
