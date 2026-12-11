import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  count,
  db,
  getAggregateFromServer,
  getCountFromServer,
  getDocs,
  handleFirestoreError,
  limit,
  orderBy,
  query,
  serverTimestamp,
  sum,
  where,
  writeBatch,
} from '../lib/db';
import { auth } from '../lib/mysqlAuth';
import {
  AlertTriangle,
  ArrowDownLeft,
  ArrowUpRight,
  BarChart2,
  Boxes,
  FileSpreadsheet,
  PackageCheck,
  RefreshCw,
  TrendingUp,
} from 'lucide-react';
import { QuotaMonitorPanel } from '../components/QuotaMonitorPanel';
import { useAuth } from '../context/AuthContext';
import {
  applyMetricsToBatch,
  flushPendingReads,
  getMonthBackupTimestamp,
  getPreviousMonthKey,
  trackReads,
} from '../lib/quotaTracker';
import {
  storeAttendanceConfigDocRef,
  storeDailySummariesCol,
  storeEmployeeDocRef,
  storeMovementsCol,
  storeProductDocRef,
  storeProductsCol,
  storeSalesOrdersCol,
} from '../lib/storeRefs';
import {
  formatProductTypeSummary,
  formatRupiah,
  getAvailableMonths,
  getLastNDaysKeys,
  getLocalDateKey,
  getLocalMonthKey,
  getMonthRange,
  SUPERADMIN_USERNAME,
} from '../lib/utils';
import {
  type DailySummary,
  OperationType,
  type Product,
  type StockMovement,
} from '../types';

interface DashboardViewProps {
  onNavigateRestock: (productBarcode: string) => void;
  onNavigateProducts: () => void;
  onNavigateReports: () => void;
  onNavigateQuotaMonitor?: () => void;
}

interface DayChartEntry {
  dateKey: string;
  label: string;
  revenue: number;
  packages: number;
}

const CHART_CACHE_PREFIX = 'stokku_chart_day_';

export function DashboardView({
  onNavigateRestock,
  onNavigateProducts,
  onNavigateReports,
  onNavigateQuotaMonitor,
}: DashboardViewProps) {
  const { userProfile, storeProfile } = useAuth();
  const storeId = userProfile?.storeId || '';
  const isSuperAdmin = userProfile?.username === SUPERADMIN_USERNAME;
  const todayKey = getLocalDateKey();
  const currentMonthKey = getLocalMonthKey();
  const availableMonths = useMemo(() => getAvailableMonths(3), []);

  // Mandatory default: Hari Ini; switchable to Per Bulan (max 3 months)
  const [periodMode, setPeriodMode] = useState<'today' | 'month'>('today');
  const [selectedMonthKey, setSelectedMonthKey] = useState(currentMonthKey);

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [seedingSample, setSeedingSample] = useState(false);

  // Server-aggregated KPIs (0 full-collection client looping)
  const [totalSku, setTotalSku] = useState(0);
  const [totalStockUnits, setTotalStockUnits] = useState(0);
  const [lowStockCount, setLowStockCount] = useState(0);
  const [lowStockProducts, setLowStockProducts] = useState<Product[]>([]);

  const [periodRevenue, setPeriodRevenue] = useState(0);
  const [periodPackages, setPeriodPackages] = useState(0);
  const [periodOutUnits, setPeriodOutUnits] = useState(0);
  const [periodInUnits, setPeriodInUnits] = useState(0);

  const [recentMovements, setRecentMovements] = useState<StockMovement[]>([]);
  const [weeklyRows, setWeeklyRows] = useState<DayChartEntry[]>([]);
  const [topPeriod, setTopPeriod] = useState<'today' | '7d' | 'month'>('7d');
  const [topSummaries, setTopSummaries] = useState<DailySummary[]>([]);
  const [loadingTopProducts, setLoadingTopProducts] = useState(true);

  const activeRange = useMemo(() => {
    if (periodMode === 'today') {
      return {
        startDate: todayKey,
        endDate: todayKey,
        label: `Hari Ini (${todayKey})`,
      };
    }
    const found =
      availableMonths.find((m) => m.monthKey === selectedMonthKey) ||
      availableMonths[0];
    return {
      startDate: found.startDate,
      endDate: found.endDate,
      label: found.label,
    };
  }, [periodMode, todayKey, availableMonths, selectedMonthKey]);

  const loadDashboardData = useCallback(
    async (manualRefresh: boolean) => {
      if (!userProfile || !storeId || !auth.currentUser) return;
      if (manualRefresh) {
        setRefreshing(true);
        await flushPendingReads(true);
      } else {
        setLoading(true);
      }

      try {
        const productsCol = storeProductsCol(storeId);
        const salesCol = storeSalesOrdersCol(storeId);
        const movementsCol = storeMovementsCol(storeId);

        // 1. Server-side KPI aggregations (no full product/order/movement scans)
        const [
          prodAggSnap,
          lowCountSnap,
          lowListSnap,
          salesAggSnap,
          inAggSnap,
          recentMovSnap,
        ] = await Promise.all([
          getAggregateFromServer(productsCol, {
            skuCount: count(),
            totalStock: sum('stock'),
          }),
          getCountFromServer(query(productsCol, where('isLowStock', '==', true))),
          getDocs(query(productsCol, where('isLowStock', '==', true), limit(25))),
          getAggregateFromServer(
            query(
              salesCol,
              where('dateKey', '>=', activeRange.startDate),
              where('dateKey', '<=', activeRange.endDate),
            ),
            {
              totalRevenue: sum('totalRevenue'),
              totalPackages: count(),
              totalOutUnits: sum('totalQty'),
            },
          ),
          getAggregateFromServer(
            query(
              movementsCol,
              where('dateKey', '>=', activeRange.startDate),
              where('dateKey', '<=', activeRange.endDate),
            ),
            {
              totalInUnits: sum('inQty'),
            },
          ),
          getDocs(
            query(
              movementsCol,
              where('dateKey', '>=', activeRange.startDate),
              where('dateKey', '<=', activeRange.endDate),
              orderBy('dateKey', 'desc'),
              limit(15),
            ),
          ),
        ]);

        const skuCount = prodAggSnap.data().skuCount || 0;
        const stockUnits = prodAggSnap.data().totalStock || 0;
        const lowCount = lowCountSnap.data().count || 0;
        const lowItems = lowListSnap.docs.map(
          (d) => ({ id: d.id, ...d.data() }) as Product,
        );
        lowItems.sort((a, b) => a.stock - b.stock);

        setTotalSku(skuCount);
        setTotalStockUnits(stockUnits);
        setLowStockCount(lowCount);
        setLowStockProducts(lowItems);

        setPeriodRevenue(salesAggSnap.data().totalRevenue || 0);
        setPeriodPackages(salesAggSnap.data().totalPackages || 0);
        setPeriodOutUnits(salesAggSnap.data().totalOutUnits || 0);
        setPeriodInUnits(inAggSnap.data().totalInUnits || 0);

        const recentDocs = recentMovSnap.docs.map(
          (d) => ({ id: d.id, ...d.data() }) as StockMovement,
        );
        setRecentMovements(recentDocs);

        // 2. 7-Day sales chart using server aggregations + session cache for closed past days
        const last7Days = getLastNDaysKeys(7);
        let chartReads = 0;
        const chartResults = await Promise.all(
          last7Days.map(async (dayKey) => {
            const label = dayKey.slice(5).split('-').reverse().join('/');
            if (dayKey < todayKey && !manualRefresh) {
              try {
                const cached = window.sessionStorage.getItem(
                  `${CHART_CACHE_PREFIX}${storeId}_${dayKey}`,
                );
                if (cached) {
                  const parsed = JSON.parse(cached) as {
                    revenue: number;
                    packages: number;
                  };
                  return {
                    dateKey: dayKey,
                    label,
                    revenue: parsed.revenue || 0,
                    packages: parsed.packages || 0,
                  };
                }
              } catch {
                // Ignore parse issues
              }
            }

            const dayAgg = await getAggregateFromServer(
              query(salesCol, where('dateKey', '==', dayKey)),
              {
                revenue: sum('totalRevenue'),
                packages: count(),
              },
            );
            chartReads += 1;
            const entry = {
              revenue: dayAgg.data().revenue || 0,
              packages: dayAgg.data().packages || 0,
            };
            if (dayKey < todayKey) {
              try {
                window.sessionStorage.setItem(
                  `${CHART_CACHE_PREFIX}${storeId}_${dayKey}`,
                  JSON.stringify(entry),
                );
              } catch {
                // Ignore storage quota
              }
            }
            return { dateKey: dayKey, label, ...entry };
          }),
        );
        setWeeklyRows(chartResults);

        const estReadCount =
          4 + lowItems.length + recentDocs.length + chartReads;
        trackReads(estReadCount);
      } catch (error) {
        if (!auth.currentUser) return;
        handleFirestoreError(error, OperationType.LIST, 'dashboard_aggregations');
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [userProfile, storeId, activeRange.startDate, activeRange.endDate, todayKey],
  );

  useEffect(() => {
    void loadDashboardData(false);
  }, [loadDashboardData]);

  // Top 10 Best-Selling Products strictly from dailySummaries/{dateKey}.productSales (0 salesOrders queries)
  const topPeriodRange = useMemo(() => {
    if (topPeriod === 'today') {
      return { startDate: todayKey, endDate: todayKey, label: `Hari Ini (${todayKey})` };
    }
    if (topPeriod === '7d') {
      const days = getLastNDaysKeys(7);
      return {
        startDate: days[0] || todayKey,
        endDate: todayKey,
        label: '7 Hari Terakhir',
      };
    }
    const mr = getMonthRange(currentMonthKey);
    return {
      startDate: mr.startDate,
      endDate: mr.endDate,
      label: `Bulan Ini (${currentMonthKey})`,
    };
  }, [topPeriod, todayKey, currentMonthKey]);

  useEffect(() => {
    if (!userProfile || !storeId || !auth.currentUser) return;
    let active = true;
    const loadTopSummaries = async () => {
      setLoadingTopProducts(true);
      try {
        const snap = await getDocs(
          query(
            storeDailySummariesCol(storeId),
            where('dateKey', '>=', topPeriodRange.startDate),
            where('dateKey', '<=', topPeriodRange.endDate),
            orderBy('dateKey', 'desc'),
            limit(31),
          ),
        );
        if (!active) return;
        trackReads(Math.max(1, snap.docs.length));
        setTopSummaries(
          snap.docs.map((d) => ({ id: d.id, ...d.data() }) as DailySummary),
        );
      } catch (error) {
        if (!active || !auth.currentUser) return;
        handleFirestoreError(
          error,
          OperationType.LIST,
          `stores/${storeId}/dailySummaries`,
        );
      } finally {
        if (active) setLoadingTopProducts(false);
      }
    };
    void loadTopSummaries();
    return () => {
      active = false;
    };
  }, [userProfile, storeId, topPeriodRange.startDate, topPeriodRange.endDate]);

  const topProducts = useMemo(() => {
    const agg = new Map<
      string,
      { id: string; name: string; sku: string; qty: number; revenue: number; profit: number }
    >();
    for (const day of topSummaries) {
      if (!day.productSales || typeof day.productSales !== 'object') continue;
      for (const [productId, stat] of Object.entries(day.productSales)) {
        if (!stat) continue;
        const qty = Math.max(0, Number(stat.qty || 0));
        if (qty <= 0) continue;
        const revenue = Number(stat.revenue || 0);
        const profit = Number(stat.profit || 0);
        const prev = agg.get(productId);
        if (prev) {
          prev.qty += qty;
          prev.revenue += revenue;
          prev.profit += profit;
          if (stat.name) prev.name = stat.name;
          if (stat.sku) prev.sku = stat.sku;
        } else {
          agg.set(productId, {
            id: productId,
            name: stat.name || productId,
            sku: stat.sku || '-',
            qty,
            revenue,
            profit,
          });
        }
      }
    }
    return Array.from(agg.values())
      .sort((a, b) => b.qty - a.qty || b.revenue - a.revenue)
      .slice(0, 10);
  }, [topSummaries]);

  const maxTopQty = Math.max(1, ...topProducts.map((p) => p.qty));

  const handleSeedSampleData = async () => {
    if (!userProfile || userProfile.role !== 'admin' || !storeId || seedingSample) return;
    setSeedingSample(true);
    try {
      const batch = writeBatch(db);
      const sampleProducts = [
        {
          id: 'sample_knalpot_honda_150',
          barcodeCode: 'KNL-HND-150CC',
          name: 'Knalpot Racing Stainless',
          category: 'Sparepart Motor',
          baseType: 'Honda',
          customSpecs: [
            { key: 'Ukuran', value: '150cc' },
            { key: 'Model', value: 'Slip-On' },
          ],
          stock: 18,
          minStock: 5,
          price: 245000,
        },
        {
          id: 'sample_knalpot_yamaha_125',
          barcodeCode: 'KNL-YMH-125CC',
          name: 'Knalpot Standar Harian',
          category: 'Sparepart Motor',
          baseType: 'Yamaha',
          customSpecs: [
            { key: 'Ukuran', value: '125cc' },
            { key: 'Motor', value: 'Mio / Soul' },
          ],
          stock: 3,
          minStock: 5,
          price: 175000,
        },
        {
          id: 'sample_kampas_honda_beat',
          barcodeCode: 'KMP-HND-BEAT1',
          name: 'Kampas Rem Depan',
          category: 'Sparepart Motor',
          baseType: 'Honda',
          customSpecs: [{ key: 'Kompatibel', value: 'Beat / Vario' }],
          stock: 32,
          minStock: 10,
          price: 38000,
        },
        {
          id: 'sample_oli_matic_08l',
          barcodeCode: 'OLI-MTC-0800M',
          name: 'Oli Mesin Matic Full Synthetic',
          category: 'Oli & Cairan',
          baseType: 'Universal Matic',
          customSpecs: [
            { key: 'Volume', value: '800ml' },
            { key: 'SAE', value: '10W-30' },
          ],
          stock: 0,
          minStock: 6,
          price: 52000,
        },
      ];

      for (const p of sampleProducts) {
        batch.set(storeProductDocRef(storeId, p.id), {
          barcodeCode: p.barcodeCode,
          name: p.name,
          nama_lower: p.name.toLowerCase(),
          category: p.category,
          baseType: p.baseType,
          customSpecs: p.customSpecs,
          stock: p.stock,
          minStock: p.minStock,
          isLowStock: p.stock <= p.minStock,
          price: p.price,
          createdByUid: userProfile.uid,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }

      let writeCount = sampleProducts.length;
      if (storeProfile?.features?.absensi) {
        const sampleEmployees = [
          {
            id: 'sample_emp_1001',
            employeeCode: 'KRY-1001',
            name: 'Budi Santoso',
            position: 'Staff Packing',
            department: 'Gudang Packing',
          },
          {
            id: 'sample_emp_1002',
            employeeCode: 'KRY-1002',
            name: 'Siti Aminah',
            position: 'Admin Operasional',
            department: 'Kantor',
          },
        ];

        for (const emp of sampleEmployees) {
          batch.set(storeEmployeeDocRef(storeId, emp.id), {
            employeeCode: emp.employeeCode,
            name: emp.name,
            position: emp.position,
            department: emp.department,
            isActive: true,
            createdByUid: userProfile.uid,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }

        batch.set(storeAttendanceConfigDocRef(storeId), {
          workStartTime: '07:00',
          workEndTime: '16:00',
          overtimeRatePerHour: 25000,
          graceMinutes: 15,
          updatedByUid: userProfile.uid,
          updatedAt: serverTimestamp(),
        });
        writeCount += sampleEmployees.length + 1;
      }

      applyMetricsToBatch(batch, {
        writes: writeCount,
        productsDelta: sampleProducts.length,
      });

      await batch.commit();
      await loadDashboardData(true);
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, 'batch_seed');
    } finally {
      setSeedingSample(false);
    }
  };

  const prevMonthKey = getPreviousMonthKey();
  const prevMonthNeedsBackup = !getMonthBackupTimestamp(prevMonthKey, storeId || 'default');
  const maxChartRevenue = Math.max(1, ...weeklyRows.map((r) => r.revenue));

  if (loading) {
    return (
      <div className="space-y-6">
        <div className="h-14 bg-white border border-slate-200 rounded-xl animate-pulse" />
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
          {[1, 2, 3, 4].map((i) => (
            <div
              key={i}
              className="h-28 bg-white border border-slate-200 rounded-xl p-5 animate-pulse"
            >
              <div className="h-3 w-24 bg-slate-200 rounded" />
              <div className="h-7 w-32 bg-slate-200 rounded mt-4" />
            </div>
          ))}
        </div>
        <div className="h-72 bg-white border border-slate-200 rounded-xl animate-pulse" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {!isSuperAdmin && storeProfile?.name && (
        <div className="bg-white border border-slate-200 rounded-xl px-5 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h2 className="text-lg sm:text-xl font-bold text-slate-900 tracking-tight">
              Halo Admin <span className="text-orange-600">{storeProfile.name}</span>
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Selamat datang di workspace operasional toko {storeProfile.name}.
            </p>
          </div>
          <span className="text-xs font-medium text-slate-500 whitespace-nowrap">
            {userProfile?.displayName}
          </span>
        </div>
      )}

      {/* Dynamic Period Selector Bar (Default: Hari Ini, Optional: Bulan Ini / Maks 3 Bulan) */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <p className="text-xs font-semibold text-slate-900">
            Periode Ringkasan Performa
          </p>
          <p className="text-xs text-slate-500">
            Menampilkan agregasi server langsung untuk <strong className="text-slate-700">{activeRange.label}</strong> (hemat kuota Spark Plan)
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
            <button
              type="button"
              onClick={() => setPeriodMode('today')}
              className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                periodMode === 'today'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Hari Ini
            </button>
            <button
              type="button"
              onClick={() => setPeriodMode('month')}
              className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                periodMode === 'month'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Per Bulan (Maks 3 Bln)
            </button>
          </div>

          {periodMode === 'month' && (
            <select
              value={selectedMonthKey}
              onChange={(e) => setSelectedMonthKey(e.target.value)}
              aria-label="Pilih bulan laporan"
              className="px-3 py-1.5 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
            >
              {availableMonths.map((m) => (
                <option key={m.monthKey} value={m.monthKey}>
                  {m.label}
                </option>
              ))}
            </select>
          )}

          <button
            type="button"
            disabled={refreshing}
            onClick={() => void loadDashboardData(true)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
      </div>

      {/* Monthly Excel Backup Alert */}
      {prevMonthNeedsBackup && (
        <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-3">
            <FileSpreadsheet className="w-5 h-5 text-amber-700 shrink-0 mt-0.5" />
            <div>
              <p className="text-xs font-bold text-amber-900">
                Pengingat Backup Excel Bulanan ({prevMonthKey})
              </p>
              <p className="text-xs text-amber-800 mt-0.5">
                Arsip penjualan &amp; mutasi stok bulan {prevMonthKey} belum diekspor ke Excel (.xlsx). Simpan backup rutin agar data tetap aman dalam batas 3 bulan aktif.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onNavigateReports}
            className="px-3.5 py-2 text-xs font-semibold text-white bg-amber-600 rounded-lg hover:bg-amber-700 whitespace-nowrap shrink-0 cursor-pointer"
          >
            Export Excel Sekarang
          </button>
        </div>
      )}

      {/* Collapsible Quota Monitor Widget exclusively for Superadmin (username === 'admin') */}
      {isSuperAdmin && (
        <QuotaMonitorPanel
          mode="widget"
          onOpenFullMonitor={onNavigateQuotaMonitor}
        />
      )}

      {totalSku === 0 && (
        <div className="bg-white border border-orange-200 rounded-xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Database Firestore Masih Kosong
            </h2>
            <p className="text-xs text-slate-600 mt-0.5">
              Klik tombol di samping untuk mengisi 4 contoh barang, 2 data karyawan QR, dan jadwal lembur awal ke Firestore.
            </p>
          </div>
          <button
            type="button"
            disabled={seedingSample}
            onClick={() => void handleSeedSampleData()}
            className="px-4 py-2 text-sm font-semibold text-white bg-orange-600 rounded-lg hover:bg-orange-700 disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
          >
            {seedingSample ? 'Mengisi Database...' : 'Isi Data Contoh UMKM'}
          </button>
        </div>
      )}

      {/* KPI Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>
              {periodMode === 'today'
                ? 'Penjualan Hari Ini'
                : 'Penjualan Bulanan'}
            </span>
            <TrendingUp className="w-4 h-4 text-orange-600" />
          </div>
          <p className="mt-3 text-2xl font-bold text-slate-900 font-mono tabular-nums">
            {formatRupiah(periodRevenue)}
          </p>
          <p className="mt-1 text-xs text-slate-500 tabular-nums">
            {periodPackages.toLocaleString('id-ID')} resi keluar ·{' '}
            {periodOutUnits.toLocaleString('id-ID')} unit terjual
          </p>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>
              {periodMode === 'today'
                ? 'Pergerakan Stok Hari Ini'
                : 'Pergerakan Stok Bulanan'}
            </span>
            <PackageCheck className="w-4 h-4 text-slate-500" />
          </div>
          <div className="mt-3 flex items-baseline gap-4">
            <span className="text-2xl font-bold text-emerald-700 font-mono tabular-nums">
              +{periodInUnits.toLocaleString('id-ID')}
            </span>
            <span className="text-2xl font-bold text-slate-900 font-mono tabular-nums">
              -{periodOutUnits.toLocaleString('id-ID')}
            </span>
          </div>
          <p className="mt-1 text-xs text-slate-500">
            Unit masuk · Unit keluar packing
          </p>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>Total Inventaris Gudang</span>
            <Boxes className="w-4 h-4 text-slate-500" />
          </div>
          <p className="mt-3 text-2xl font-bold text-slate-900 font-mono tabular-nums">
            {totalStockUnits.toLocaleString('id-ID')}
          </p>
          <p className="mt-1 text-xs text-slate-500 tabular-nums">
            Dari {totalSku.toLocaleString('id-ID')} varian SKU aktif
          </p>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>Notifikasi Stok Menipis</span>
            <AlertTriangle
              className={`w-4 h-4 ${
                lowStockCount > 0 ? 'text-red-600' : 'text-emerald-600'
              }`}
            />
          </div>
          <p
            className={`mt-3 text-2xl font-bold font-mono tabular-nums ${
              lowStockCount > 0 ? 'text-red-600' : 'text-emerald-700'
            }`}
          >
            {lowStockCount.toLocaleString('id-ID')}
          </p>
          <p className="mt-1 text-xs text-slate-500">
            {lowStockCount > 0
              ? 'Produk di bawah batas minimum'
              : 'Semua stok dalam batas aman'}
          </p>
        </div>
      </div>

      {/* Main Split: 7-Day Real-time Sales Chart & Automatic Low-Stock Alert Panel */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
        <div className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-5 flex flex-col justify-between">
          <div className="flex items-center justify-between gap-4 border-b border-slate-100 pb-4">
            <div>
              <h2 className="text-base font-semibold text-slate-900">
                Performa Penjualan (7 Hari Terakhir)
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Agregasi omzet langsung dari server berdasarkan resi keluar
              </p>
            </div>
            <span className="text-xs font-mono text-slate-500 tabular-nums">
              Total 7h:{' '}
              {formatRupiah(weeklyRows.reduce((sum, r) => sum + r.revenue, 0))}
            </span>
          </div>

          <div className="mt-6 grid grid-cols-7 gap-2 sm:gap-4 items-end h-52 pt-4">
            {weeklyRows.map((day) => {
              const pct = Math.max(
                6,
                Math.round((day.revenue / maxChartRevenue) * 100),
              );
              const isToday = day.dateKey === todayKey;
              return (
                <div
                  key={day.dateKey}
                  className="flex flex-col items-center h-full justify-end group"
                >
                  <div className="text-[11px] font-mono text-slate-600 tabular-nums mb-1.5 text-center truncate w-full">
                    {day.packages > 0 ? `${day.packages} pkt` : '-'}
                  </div>
                  <div className="w-full flex-1 flex items-end justify-center">
                    <div
                      style={{ height: `${day.revenue > 0 ? pct : 4}%` }}
                      title={`${day.label}: ${formatRupiah(day.revenue)} (${day.packages} resi)`}
                      className={`w-full max-w-[38px] rounded-t-md transition-all ${
                        day.revenue === 0
                          ? 'bg-slate-100'
                          : isToday
                            ? 'bg-orange-600'
                            : 'bg-slate-800 group-hover:bg-orange-500'
                      }`}
                    />
                  </div>
                  <span
                    className={`mt-2 text-xs font-mono tabular-nums ${
                      isToday ? 'font-bold text-orange-600' : 'text-slate-500'
                    }`}
                  >
                    {day.label}
                  </span>
                </div>
              );
            })}
          </div>
        </div>

        {/* Low Stock Notification Panel */}
        <div className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-5 flex flex-col">
          <div className="flex items-center justify-between gap-2 border-b border-slate-100 pb-4">
            <div>
              <h2 className="text-base font-semibold text-slate-900">
                Peringatan Stok Menipis Otomatis
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Menampilkan maks. 25 SKU terendah (&le; batas minimum)
              </p>
            </div>
            <button
              type="button"
              onClick={onNavigateProducts}
              className="text-xs font-medium text-orange-600 hover:text-orange-700 whitespace-nowrap cursor-pointer"
            >
              Kelola Master
            </button>
          </div>

          {lowStockProducts.length === 0 ? (
            <div className="flex-1 flex flex-col items-center justify-center py-10 text-center">
              <PackageCheck className="w-9 h-9 text-emerald-600 mb-2" />
              <p className="text-sm font-medium text-slate-800">
                Tidak ada stok yang menipis
              </p>
              <p className="text-xs text-slate-500 mt-1 max-w-xs">
                Semua produk di Master Barang memiliki persediaan di atas batas minimum.
              </p>
            </div>
          ) : (
            <div className="mt-3 divide-y divide-slate-100 overflow-y-auto max-h-64">
              {lowStockProducts.map((item) => {
                const isEmpty = item.stock === 0;
                return (
                  <div
                    key={item.id}
                    className="py-3 flex items-center justify-between gap-3"
                  >
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-slate-900 truncate">
                        {item.name}
                      </p>
                      <p className="text-xs text-slate-500 truncate">
                        {formatProductTypeSummary(item)} ·{' '}
                        <span className="font-mono font-semibold text-slate-700">
                          {item.barcodeCode}
                        </span>
                      </p>
                    </div>
                    <div className="flex items-center gap-3 shrink-0">
                      <div className="text-right">
                        <p
                          className={`text-sm font-bold font-mono tabular-nums ${
                            isEmpty ? 'text-red-600' : 'text-amber-600'
                          }`}
                        >
                          {item.stock} / {item.minStock}
                        </p>
                        <p
                          className={`text-[11px] font-medium ${
                            isEmpty ? 'text-red-600' : 'text-amber-700'
                          }`}
                        >
                          {isEmpty ? 'Stok Habis' : 'Menipis'}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => onNavigateRestock(item.barcodeCode)}
                        className="px-3 py-1.5 text-xs font-medium text-white bg-slate-900 rounded-lg hover:bg-slate-800 transition-colors whitespace-nowrap cursor-pointer"
                      >
                        Restok
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Top 10 Best-Selling Products Horizontal Bar Chart (from dailySummaries) */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-100 pb-4">
          <div className="flex items-start gap-2.5">
            <BarChart2 className="w-5 h-5 text-orange-600 shrink-0 mt-0.5" />
            <div>
              <h2 className="text-base font-semibold text-slate-900">
                Top 10 Produk Terlaris ({topPeriodRange.label})
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Dihitung langsung dari agregasi rekap harian tanpa memindai ribuan dokumen transaksi
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg self-start">
            <button
              type="button"
              onClick={() => setTopPeriod('today')}
              className={`px-3 py-1 text-xs font-semibold rounded-md cursor-pointer whitespace-nowrap ${
                topPeriod === 'today'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Hari Ini
            </button>
            <button
              type="button"
              onClick={() => setTopPeriod('7d')}
              className={`px-3 py-1 text-xs font-semibold rounded-md cursor-pointer whitespace-nowrap ${
                topPeriod === '7d'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              7 Hari Terakhir
            </button>
            <button
              type="button"
              onClick={() => setTopPeriod('month')}
              className={`px-3 py-1 text-xs font-semibold rounded-md cursor-pointer whitespace-nowrap ${
                topPeriod === 'month'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Bulan Ini
            </button>
          </div>
        </div>

        {loadingTopProducts ? (
          <div className="space-y-2.5 py-2">
            {[1, 2, 3, 4].map((i) => (
              <div key={i} className="h-9 bg-slate-100 rounded-lg animate-pulse" />
            ))}
          </div>
        ) : topProducts.length === 0 ? (
          <div className="py-8 text-center text-xs text-slate-500">
            Belum ada catatan produk terjual pada periode {topPeriodRange.label}.
          </div>
        ) : (
          <div className="space-y-3">
            {topProducts.map((item, idx) => {
              const barPct = Math.max(4, Math.round((item.qty / maxTopQty) * 100));
              const isTop3 = idx < 3;
              return (
                <div key={item.id} className="space-y-1">
                  <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
                    <div className="flex items-baseline gap-2 min-w-0">
                      <span
                        className={`font-mono font-bold tabular-nums shrink-0 ${
                          isTop3 ? 'text-orange-600' : 'text-slate-400'
                        }`}
                      >
                        #{idx + 1}
                      </span>
                      <span className="font-semibold text-slate-900 truncate">
                        {item.name}
                      </span>
                      <span className="font-mono text-[11px] text-slate-400 shrink-0">
                        {item.sku}
                      </span>
                    </div>
                    <div className="flex items-baseline gap-3 shrink-0 font-mono tabular-nums">
                      <span className="font-bold text-slate-900">
                        {item.qty.toLocaleString('id-ID')} unit
                      </span>
                      <span className="text-slate-600">
                        {formatRupiah(item.revenue)}
                      </span>
                      {userProfile?.role === 'admin' && (
                        <span
                          className={`text-[11px] font-semibold ${
                            item.profit >= 0 ? 'text-emerald-700' : 'text-red-600'
                          }`}
                        >
                          Profit: {formatRupiah(item.profit)}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="w-full h-2.5 bg-slate-100 rounded-full overflow-hidden">
                    <div
                      style={{ width: `${barPct}%` }}
                      className={`h-full rounded-full transition-all duration-300 ${
                        isTop3 ? 'bg-orange-600' : 'bg-slate-700'
                      }`}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Recent Stock Movements Table */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Aktivitas Stok Terbaru ({activeRange.label})
            </h2>
            <p className="text-xs text-slate-500">
              Dibatasi 15 transaksi terbaru pada periode terpilih untuk menjaga kuota baca
            </p>
          </div>
          <button
            type="button"
            onClick={onNavigateReports}
            className="text-xs font-semibold text-orange-600 hover:text-orange-700 whitespace-nowrap cursor-pointer"
          >
            Lihat Laporan Lengkap
          </button>
        </div>

        {recentMovements.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-500">
            Belum ada transaksi stok masuk atau keluar pada periode {activeRange.label}.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-600">
                  <th className="py-2.5 px-4">Tanggal</th>
                  <th className="py-2.5 px-4">Jenis</th>
                  <th className="py-2.5 px-4">Produk &amp; Type</th>
                  <th className="py-2.5 px-4">Resi</th>
                  <th className="py-2.5 px-4 text-right">Qty</th>
                  <th className="py-2.5 px-4 text-right">Nominal</th>
                  <th className="py-2.5 px-4">Operator</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {recentMovements.map((mov) => (
                  <tr key={mov.id} className="hover:bg-slate-50/80">
                    <td className="py-2.5 px-4 font-mono text-xs text-slate-600 tabular-nums whitespace-nowrap">
                      {mov.dateKey}
                    </td>
                    <td className="py-2.5 px-4 whitespace-nowrap">
                      {mov.type === 'in' ? (
                        <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-700">
                          <ArrowDownLeft className="w-3.5 h-3.5" />
                          Stok Masuk
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-xs font-medium text-orange-700">
                          <ArrowUpRight className="w-3.5 h-3.5" />
                          Keluar
                        </span>
                      )}
                    </td>
                    <td className="py-2.5 px-4">
                      <p className="font-medium text-slate-900">{mov.productName}</p>
                      <p className="text-xs text-slate-500">{mov.typeSummary}</p>
                    </td>
                    <td className="py-2.5 px-4 font-mono text-xs text-slate-700 whitespace-nowrap">
                      {mov.shopeeResi || '—'}
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono font-semibold tabular-nums">
                      {mov.type === 'in' ? `+${mov.qty}` : `-${mov.qty}`}
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono text-slate-700 tabular-nums whitespace-nowrap">
                      {mov.type === 'out' ? formatRupiah(mov.totalAmount) : '—'}
                    </td>
                    <td className="py-2.5 px-4 text-xs text-slate-600 whitespace-nowrap">
                      {mov.operatorName}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
