import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  count,
  db,
  getAggregateFromServer,
  getCountFromServer,
  getDocs,
  handleFirestoreError,
  limit,
  query,
  runTransaction,
  serverTimestamp,
  sum,
  where,
} from '../lib/db';
import { auth } from '../lib/mysqlAuth';
import {
  AlertCircle,
  CheckCircle2,
  RefreshCw,
  Search,
  Wallet,
  X,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { subscribeStoreProducts } from '../lib/masterDataCache';
import {
  applyMetricsToTransaction,
  flushPendingReads,
  trackReads,
} from '../lib/quotaTracker';
import {
  storeMovementDocRef,
  storeMovementsCol,
  storeProductDocRef,
  storeProductsCol,
} from '../lib/storeRefs';
import { formatRupiah } from '../lib/utils';
import {
  OperationType,
  type Product,
  type StockDebtStatus,
  type StockMovement,
} from '../types';

interface StockDebtViewProps {
  initialProductFilter?: { id: string; name: string } | null;
  onClearProductFilter?: () => void;
}

type DebtTabFilter = 'active' | 'paid' | 'all';

export function StockDebtView({
  initialProductFilter = null,
  onClearProductFilter,
}: StockDebtViewProps) {
  const { userProfile } = useAuth();
  const storeId = userProfile?.storeId || '';
  const isStoreAdmin = userProfile?.role === 'admin';

  const [tabFilter, setTabFilter] = useState<DebtTabFilter>('active');
  const [searchKeyword, setSearchKeyword] = useState('');
  const [movements, setMovements] = useState<StockMovement[]>([]);
  const [activeDebtSnapshot, setActiveDebtSnapshot] = useState<StockMovement[] | null>(
    null,
  );
  const [cachedProducts, setCachedProducts] = useState<Product[]>([]);
  const [productsLoaded, setProductsLoaded] = useState(false);
  const [loading, setLoading] = useState(true);

  const [kpi, setKpi] = useState({
    totalDebtUnits: 0,
    indebtedSkuCount: 0,
    activeDebtNotes: 0,
    paidDebtNotes: 0,
  });

  // Settlement Modal State
  const [selectedMov, setSelectedMov] = useState<StockMovement | null>(null);
  const [settleMode, setSettleMode] = useState<'full' | 'partial'>('full');
  const [payUnitsInput, setPayUnitsInput] = useState('1');
  const [noteInput, setNoteInput] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);
  const [banner, setBanner] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  useEffect(() => {
    if (!storeId || !isStoreAdmin) {
      setCachedProducts([]);
      setProductsLoaded(false);
      return;
    }
    return subscribeStoreProducts(
      storeId,
      (list, isLoading) => {
        setCachedProducts(list);
        setProductsLoaded(!isLoading);
      },
      (error) => {
        if (!auth.currentUser) return;
        handleFirestoreError(error, OperationType.LIST, `stores/${storeId}/products`);
      },
    );
  }, [storeId, isStoreAdmin]);

  const productCostMap = useMemo(() => {
    const map = new Map<string, number>();
    for (const p of cachedProducts) {
      map.set(p.id, Math.max(0, Number(p.costPrice) || 0));
    }
    return map;
  }, [cachedProducts]);

  const getMovementUnitHpp = useCallback(
    (m: StockMovement): number => {
      if (productCostMap.has(m.productId)) {
        return productCostMap.get(m.productId) || 0;
      }
      if (!productsLoaded) {
        return 0;
      }
      const recorded = Number(m.unitPrice || 0);
      return Number.isFinite(recorded) && recorded > 0 ? recorded : 0;
    },
    [productCostMap, productsLoaded],
  );

  const fetchDebtData = useCallback(
    async (options?: { manualRefresh?: boolean }) => {
      if (!auth.currentUser || !storeId || !isStoreAdmin) return;
      if (options?.manualRefresh) {
        await flushPendingReads(true);
      }
      setLoading(true);
      try {
        const movCol = storeMovementsCol(storeId);
        const prodCol = storeProductsCol(storeId);

        const movQuery = initialProductFilter?.id
          ? query(movCol, where('productId', '==', initialProductFilter.id), limit(100))
          : tabFilter === 'active'
            ? query(movCol, where('debtStatus', 'in', ['debt', 'partial']), limit(100))
            : tabFilter === 'paid'
              ? query(movCol, where('debtStatus', '==', 'paid'), limit(100))
              : query(
                  movCol,
                  where('debtStatus', 'in', ['debt', 'partial', 'paid']),
                  limit(100),
                );

        const [prodAggSnap, activeCountSnap, paidCountSnap, movSnap] =
          await Promise.all([
            getAggregateFromServer(query(prodCol, where('debtStockQty', '>', 0)), {
              totalDebtUnits: sum('debtStockQty'),
              indebtedSkuCount: count(),
            }),
            getCountFromServer(
              query(movCol, where('debtStatus', 'in', ['debt', 'partial'])),
            ),
            getCountFromServer(query(movCol, where('debtStatus', '==', 'paid'))),
            getDocs(movQuery),
          ]);

        if (!auth.currentUser) return;

        const nextActiveCount = activeCountSnap.data().count || 0;
        setKpi({
          totalDebtUnits: prodAggSnap.data().totalDebtUnits || 0,
          indebtedSkuCount: prodAggSnap.data().indebtedSkuCount || 0,
          activeDebtNotes: nextActiveCount,
          paidDebtNotes: paidCountSnap.data().count || 0,
        });

        let rows = movSnap.docs.map(
          (d) => ({ id: d.id, ...d.data() }) as StockMovement,
        );

        if (!initialProductFilter?.id) {
          if (tabFilter === 'active' && rows.length >= nextActiveCount) {
            setActiveDebtSnapshot(rows);
          } else if (tabFilter === 'all' && movSnap.docs.length < 100) {
            setActiveDebtSnapshot(
              rows.filter((r) => r.debtStatus === 'debt' || r.debtStatus === 'partial'),
            );
          }
        }

        if (initialProductFilter?.id) {
          rows = rows.filter((r) => {
            if (r.type !== 'in' || !r.debtStatus) return false;
            if (tabFilter === 'active') {
              return r.debtStatus === 'debt' || r.debtStatus === 'partial';
            }
            if (tabFilter === 'paid') {
              return r.debtStatus === 'paid';
            }
            return true;
          });
        }

        rows.sort((a, b) => {
          const rank = (s?: StockDebtStatus) =>
            s === 'debt' ? 0 : s === 'partial' ? 1 : 2;
          const rDiff = rank(a.debtStatus) - rank(b.debtStatus);
          if (tabFilter === 'all' && rDiff !== 0) return rDiff;
          const ta = a.createdAt?.toMillis?.() || 0;
          const tb = b.createdAt?.toMillis?.() || 0;
          return tb - ta;
        });

        setMovements(rows);
        trackReads(3 + Math.max(1, movSnap.docs.length));
      } catch (error) {
        if (!auth.currentUser) return;
        handleFirestoreError(error, OperationType.LIST, `stores/${storeId}/stockMovements`);
      } finally {
        setLoading(false);
      }
    },
    [storeId, isStoreAdmin, tabFilter, initialProductFilter],
  );

  useEffect(() => {
    void fetchDebtData();
  }, [fetchDebtData]);

  const visibleMovements = useMemo(() => {
    const kw = searchKeyword.trim().toLowerCase();
    if (!kw) return movements;
    return movements.filter(
      (m) =>
        m.productName.toLowerCase().includes(kw) ||
        m.barcodeCode.toLowerCase().includes(kw) ||
        (m.debtNote || '').toLowerCase().includes(kw) ||
        m.dateKey.includes(kw),
    );
  }, [movements, searchKeyword]);

  const debtHppSummary = useMemo(() => {
    let totalValue = 0;
    let missingHppUnits = 0;

    if (activeDebtSnapshot) {
      for (const m of activeDebtSnapshot) {
        const paid = Math.min(m.qty, Number(m.debtPaidQty || 0));
        const remaining = Math.max(0, m.qty - paid);
        if (remaining <= 0) continue;
        const unitHpp = getMovementUnitHpp(m);
        if (unitHpp > 0) {
          totalValue += remaining * unitHpp;
        } else {
          missingHppUnits += remaining;
        }
      }
      return { totalValue, missingHppUnits };
    }

    for (const p of cachedProducts) {
      const debtQty = Math.max(0, Number(p.debtStockQty || 0));
      if (debtQty <= 0) continue;
      const cost = Math.max(0, Number(p.costPrice || 0));
      if (cost > 0) {
        totalValue += debtQty * cost;
      } else {
        missingHppUnits += debtQty;
      }
    }
    return { totalValue, missingHppUnits };
  }, [activeDebtSnapshot, cachedProducts, getMovementUnitHpp]);

  const filteredRemainingHpp = useMemo(() => {
    let total = 0;
    for (const m of visibleMovements) {
      const paid = Math.min(m.qty, Number(m.debtPaidQty || 0));
      const remaining = Math.max(0, m.qty - paid);
      if (remaining <= 0) continue;
      total += remaining * getMovementUnitHpp(m);
    }
    return total;
  }, [visibleMovements, getMovementUnitHpp]);

  const openSettleModal = (mov: StockMovement) => {
    const paid = Math.min(mov.qty, Number(mov.debtPaidQty || 0));
    const remaining = Math.max(0, mov.qty - paid);
    if (remaining <= 0) return;
    setSelectedMov(mov);
    setSettleMode('full');
    setPayUnitsInput(String(remaining));
    setNoteInput(mov.debtNote || '');
    setModalError(null);
  };

  const handleConfirmSettle = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!storeId || !isStoreAdmin || !selectedMov) return;

    const currentPaid = Math.min(selectedMov.qty, Number(selectedMov.debtPaidQty || 0));
    const currentRemaining = Math.max(0, selectedMov.qty - currentPaid);
    const requestedUnits =
      settleMode === 'full'
        ? currentRemaining
        : Math.floor(Number(payUnitsInput) || 0);

    if (requestedUnits < 1 || requestedUnits > currentRemaining) {
      setModalError(
        `Masukkan jumlah unit pelunasan antara 1 hingga ${currentRemaining} unit.`,
      );
      return;
    }

    const cleanNote = noteInput.trim().slice(0, 160);
    setSubmitting(true);
    setModalError(null);

    try {
      const result = await runTransaction(db, async (tx) => {
        const movRef = storeMovementDocRef(storeId, selectedMov.id);
        const prodRef = storeProductDocRef(storeId, selectedMov.productId);

        const [movSnap, prodSnap] = await Promise.all([
          tx.get(movRef),
          tx.get(prodRef),
        ]);

        if (!movSnap.exists()) {
          throw new Error('Data stok masuk ini tidak ditemukan lagi.');
        }

        const movData = movSnap.data() as StockMovement;
        if (movData.type !== 'in') {
          throw new Error('Hanya transaksi stok masuk yang dapat dilunasi.');
        }

        const prevPaid = Math.min(movData.qty, Number(movData.debtPaidQty || 0));
        const actualRemaining = Math.max(0, movData.qty - prevPaid);
        if (actualRemaining <= 0) {
          throw new Error('Nota stok masuk ini sudah berstatus Lunas.');
        }

        const appliedPay =
          settleMode === 'full'
            ? actualRemaining
            : Math.min(actualRemaining, requestedUnits);
        const nextPaid = prevPaid + appliedPay;
        const nextRemaining = movData.qty - nextPaid;
        const nextStatus: StockDebtStatus =
          nextRemaining === 0 ? 'paid' : 'partial';

        tx.update(movRef, {
          debtStatus: nextStatus,
          debtPaidQty: nextPaid,
          debtNote: cleanNote,
          debtUpdatedAt: serverTimestamp(),
        });

        let writesCount = 1;
        if (prodSnap.exists()) {
          const prevProdDebt = Number(
            (prodSnap.data() as { debtStockQty?: number }).debtStockQty || 0,
          );
          const nextProdDebt = Math.max(0, prevProdDebt - appliedPay);
          tx.update(prodRef, {
            debtStockQty: nextProdDebt,
            updatedAt: serverTimestamp(),
          });
          writesCount = 2;
        }

        applyMetricsToTransaction(tx, { writes: writesCount });
        return {
          productName: movData.productName,
          appliedPay,
          nextRemaining,
          nextStatus,
        };
      });

      trackReads(2);
      setSelectedMov(null);
      setBanner({
        type: 'success',
        message:
          result.nextStatus === 'paid'
            ? `${result.productName}: pelunasan ${result.appliedPay} unit berhasil. Status sekarang Sudah Lunas.`
            : `${result.productName}: cicilan ${result.appliedPay} unit dicatat. Sisa hutang ${result.nextRemaining} unit.`,
      });
      await fetchDebtData({ manualRefresh: true });
    } catch (error) {
      const msg =
        error instanceof Error
          ? error.message
          : 'Gagal menyimpan pelunasan hutang stok.';
      setModalError(msg);
      if (!(error instanceof Error)) {
        handleFirestoreError(
          error,
          OperationType.UPDATE,
          `stores/${storeId}/stockMovements/${selectedMov.id}`,
        );
      }
    } finally {
      setSubmitting(false);
    }
  };

  if (!isStoreAdmin) return null;

  const modalPaid = selectedMov
    ? Math.min(selectedMov.qty, Number(selectedMov.debtPaidQty || 0))
    : 0;
  const modalRemaining = selectedMov ? Math.max(0, selectedMov.qty - modalPaid) : 0;
  const modalUnitHpp = selectedMov ? getMovementUnitHpp(selectedMov) : 0;
  const parsedPartialPay = Math.max(
    0,
    Math.min(modalRemaining, Math.floor(Number(payUnitsInput) || 0)),
  );
  const previewRemainingAfterPay =
    settleMode === 'full'
      ? 0
      : Math.max(0, modalRemaining - parsedPartialPay);
  const previewPayUnits =
    settleMode === 'full' ? modalRemaining : parsedPartialPay;

  return (
    <div className="space-y-6">
      {/* KPI Strip (Server-aggregated, Admin Toko only) */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <p className="text-xs font-medium text-slate-500">
            Total Nilai Hutang (HPP)
          </p>
          <p className="mt-2 text-2xl font-bold font-mono text-red-600 tabular-nums">
            {formatRupiah(debtHppSummary.totalValue)}
          </p>
          <p className="mt-1 text-xs text-slate-500 tabular-nums">
            {debtHppSummary.missingHppUnits > 0
              ? `Ada ${debtHppSummary.missingHppUnits.toLocaleString('id-ID')} unit belum ada HPP`
              : `Nilai modal dari ${kpi.totalDebtUnits.toLocaleString('id-ID')} unit hutang`}
          </p>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <p className="text-xs font-medium text-slate-500">
            Total Unit Masih Hutang
          </p>
          <p className="mt-2 text-2xl font-bold font-mono text-slate-900 tabular-nums">
            {kpi.totalDebtUnits.toLocaleString('id-ID')} unit
          </p>
          <p className="mt-1 text-xs text-slate-500 tabular-nums">
            Tersebar di {kpi.indebtedSkuCount.toLocaleString('id-ID')} jenis barang
          </p>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <p className="text-xs font-medium text-slate-500">
            Nota Masuk Belum Lunas
          </p>
          <p className="mt-2 text-2xl font-bold font-mono text-orange-600 tabular-nums">
            {kpi.activeDebtNotes.toLocaleString('id-ID')} nota
          </p>
          <p className="mt-1 text-xs text-slate-500">
            Termasuk nota cicilan sebagian
          </p>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <p className="text-xs font-medium text-slate-500">
            Nota Masuk Sudah Lunas
          </p>
          <p className="mt-2 text-2xl font-bold font-mono text-emerald-700 tabular-nums">
            {kpi.paidDebtNotes.toLocaleString('id-ID')} nota
          </p>
          <p className="mt-1 text-xs text-slate-500">
            Tidak ada tanggungan unit lagi
          </p>
        </div>
      </div>

      {/* Product Filter Notice when jumped from Master Barang */}
      {initialProductFilter && (
        <div className="bg-orange-50 border border-orange-200 rounded-xl px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <p className="text-xs font-medium text-orange-900">
            Menampilkan riwayat hutang stok khusus untuk barang:{' '}
            <strong className="font-bold">{initialProductFilter.name}</strong>
          </p>
          {onClearProductFilter && (
            <button
              type="button"
              onClick={onClearProductFilter}
              className="px-3 py-1.5 text-xs font-semibold text-orange-800 bg-white border border-orange-200 rounded-lg hover:bg-orange-100 whitespace-nowrap shrink-0 cursor-pointer"
            >
              Tampilkan Semua Barang
            </button>
          )}
        </div>
      )}

      {banner && (
        <div
          className={`flex items-start gap-2.5 p-4 rounded-xl border text-xs font-medium ${
            banner.type === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
              : 'bg-red-50 border-red-200 text-red-900'
          }`}
        >
          {banner.type === 'success' ? (
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
          ) : (
            <AlertCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
          )}
          <span>{banner.message}</span>
        </div>
      )}

      {/* Filter Tabs + Search Toolbar */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg w-fit">
          <button
            type="button"
            onClick={() => setTabFilter('active')}
            className={`px-3.5 py-2 text-xs font-semibold rounded-md transition-colors cursor-pointer whitespace-nowrap ${
              tabFilter === 'active'
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Belum Lunas
          </button>
          <button
            type="button"
            onClick={() => setTabFilter('paid')}
            className={`px-3.5 py-2 text-xs font-semibold rounded-md transition-colors cursor-pointer whitespace-nowrap ${
              tabFilter === 'paid'
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Sudah Lunas
          </button>
          <button
            type="button"
            onClick={() => setTabFilter('all')}
            className={`px-3.5 py-2 text-xs font-semibold rounded-md transition-colors cursor-pointer whitespace-nowrap ${
              tabFilter === 'all'
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Semua Nota Masuk
          </button>
        </div>

        <div className="flex items-center gap-2 flex-1 lg:max-w-md">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchKeyword}
              onChange={(e) => setSearchKeyword(e.target.value)}
              placeholder="Cari nama barang, barcode, atau catatan..."
              className="w-full pl-9 pr-3 py-2 text-xs sm:text-sm bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500 focus:bg-white"
            />
          </div>
          <button
            type="button"
            onClick={() => void fetchDebtData({ manualRefresh: true })}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
      </div>

      {/* Debt Ledger Table */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h3 className="text-base font-semibold text-slate-900">
              Daftar Hutang &amp; Pelunasan Stok Masuk
            </h3>
            <p className="text-xs text-slate-500">
              Menampilkan hingga 100 nota restok terbaru sesuai filter · Khusus Admin Toko
            </p>
          </div>
          {(searchKeyword.trim() || initialProductFilter) && visibleMovements.length > 0 && (
            <div className="text-xs font-mono font-semibold text-red-600 tabular-nums">
              Sisa hutang tampil: {formatRupiah(filteredRemainingHpp)}
            </div>
          )}
        </div>

        {loading ? (
          <div className="p-6 space-y-3">
            {[1, 2, 3, 4].map((i) => (
              <div key={i} className="h-12 bg-slate-100 rounded animate-pulse" />
            ))}
          </div>
        ) : visibleMovements.length === 0 ? (
          <div className="p-10 text-center">
            <p className="text-sm font-semibold text-slate-800">
              {tabFilter === 'active'
                ? 'Tidak ada stok masuk yang sedang berstatus hutang'
                : 'Belum ada data nota stok masuk yang sesuai filter'}
            </p>
            <p className="text-xs text-slate-500 mt-1">
              Saat input Barang Masuk, pilih status &ldquo;Hutang Stok&rdquo; agar tercatat di sini.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-600">
                  <th className="py-3 px-4">Tanggal Masuk</th>
                  <th className="py-3 px-4">Barang &amp; Barcode</th>
                  <th className="py-3 px-4 text-right">Qty Masuk</th>
                  <th className="py-3 px-4">Progres Pelunasan</th>
                  <th className="py-3 px-4 text-right">Nominal Hutang (HPP)</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4">Catatan Supplier / No Faktur</th>
                  <th className="py-3 px-4 text-right">Aksi</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {visibleMovements.map((m) => {
                  const paid = Math.min(m.qty, Number(m.debtPaidQty || 0));
                  const remaining = Math.max(0, m.qty - paid);
                  const status: StockDebtStatus =
                    m.debtStatus || (remaining === 0 ? 'paid' : 'debt');
                  const unitHpp = getMovementUnitHpp(m);
                  const remainingHpp = remaining * unitHpp;
                  const totalHpp = m.qty * unitHpp;

                  return (
                    <tr key={m.id} className="hover:bg-slate-50/70">
                      <td className="py-3 px-4 font-mono text-xs text-slate-600 whitespace-nowrap tabular-nums">
                        {m.dateKey}
                      </td>
                      <td className="py-3 px-4">
                        <p className="font-semibold text-slate-900">{m.productName}</p>
                        <p className="text-xs text-slate-500">
                          <span className="font-mono font-semibold text-slate-700">
                            {m.barcodeCode}
                          </span>{' '}
                          · {m.typeSummary}
                        </p>
                      </td>
                      <td className="py-3 px-4 text-right font-mono font-bold text-slate-900 tabular-nums whitespace-nowrap">
                        +{m.qty} unit
                      </td>
                      <td className="py-3 px-4 whitespace-nowrap">
                        {status === 'paid' ? (
                          <p className="text-xs font-mono font-medium text-emerald-700 tabular-nums">
                            {m.qty} / {m.qty} unit lunas
                          </p>
                        ) : (
                          <p className="text-xs font-mono font-semibold text-slate-800 tabular-nums">
                            {paid} / {m.qty} lunas ·{' '}
                            <span className="text-red-600">Sisa {remaining} unit</span>
                          </p>
                        )}
                      </td>
                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        {unitHpp > 0 ? (
                          status === 'paid' ? (
                            <div>
                              <p className="font-mono text-xs font-semibold text-emerald-700 tabular-nums">
                                Lunas ({formatRupiah(totalHpp)})
                              </p>
                              <p className="font-mono text-[11px] text-slate-400 tabular-nums">
                                @ {formatRupiah(unitHpp)}/unit
                              </p>
                            </div>
                          ) : (
                            <div>
                              <p className="font-mono text-sm font-bold text-red-600 tabular-nums">
                                {formatRupiah(remainingHpp)}
                              </p>
                              <p className="font-mono text-[11px] text-slate-500 tabular-nums">
                                @ {formatRupiah(unitHpp)}/unit
                                {paid > 0 ? ` · Total ${formatRupiah(totalHpp)}` : ''}
                              </p>
                            </div>
                          )
                        ) : (
                          <span className="text-xs text-slate-400">HPP belum diisi</span>
                        )}
                      </td>
                      <td className="py-3 px-4 text-xs font-semibold whitespace-nowrap">
                        {status === 'debt' ? (
                          <span className="text-red-600">Hutang (Belum Lunas)</span>
                        ) : status === 'partial' ? (
                          <span className="text-amber-600">Cicil Sebagian</span>
                        ) : (
                          <span className="text-emerald-700">Sudah Lunas</span>
                        )}
                      </td>
                      <td className="py-3 px-4 text-xs text-slate-600 max-w-xs">
                        {m.debtNote ? m.debtNote : <span className="text-slate-400">—</span>}
                      </td>
                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        {remaining > 0 ? (
                          <button
                            type="button"
                            onClick={() => openSettleModal(m)}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-orange-600 rounded-lg hover:bg-orange-700 cursor-pointer"
                          >
                            <Wallet className="w-3.5 h-3.5" />
                            Bayar / Lunasi
                          </button>
                        ) : (
                          <span className="text-xs text-slate-400 font-medium">
                            Selesai
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Settlement Modal (Cicil Bertahap atau Tandai Lunas Semua) */}
      {selectedMov && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4 overflow-y-auto"
          role="dialog"
          aria-modal="true"
        >
          <div className="bg-white border border-slate-200 rounded-xl max-w-lg w-full my-8 overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between gap-3">
              <div>
                <h3 className="text-base font-bold text-slate-900">
                  Pelunasan Hutang Stok
                </h3>
                <p className="text-xs text-slate-500">
                  Catat cicilan per unit atau langsung tandai lunas seluruh sisa stok.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedMov(null)}
                className="p-2 text-slate-400 hover:text-slate-700 rounded-lg cursor-pointer"
                aria-label="Tutup modal pelunasan"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={(e) => void handleConfirmSettle(e)} className="p-6 space-y-5">
              {/* Item Summary */}
              <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-2">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <p className="text-sm font-bold text-slate-900">
                      {selectedMov.productName}
                    </p>
                    <p className="text-xs text-slate-500">
                      <span className="font-mono font-semibold text-slate-700">
                        {selectedMov.barcodeCode}
                      </span>{' '}
                      · Masuk {selectedMov.dateKey}
                    </p>
                  </div>
                  <span className="text-xs font-mono font-bold text-red-600 tabular-nums shrink-0">
                    Sisa {modalRemaining} unit
                  </span>
                </div>
                <div className="pt-2 border-t border-slate-200 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600 font-mono tabular-nums">
                  <span>Total Masuk: {selectedMov.qty} unit</span>
                  <span>Sudah Lunas: {modalPaid} unit</span>
                  {modalUnitHpp > 0 && (
                    <span className="font-semibold text-red-600">
                      Sisa HPP: {formatRupiah(modalRemaining * modalUnitHpp)} (@{' '}
                      {formatRupiah(modalUnitHpp)})
                    </span>
                  )}
                </div>
              </div>

              {/* Settlement Mode Choice */}
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-2">
                  Metode Pelunasan
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    onClick={() => {
                      setSettleMode('full');
                      setPayUnitsInput(String(modalRemaining));
                      setModalError(null);
                    }}
                    className={`p-3 rounded-lg border text-left transition-colors cursor-pointer ${
                      settleMode === 'full'
                        ? 'bg-emerald-50 border-emerald-500 text-emerald-900'
                        : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    <p className="text-xs font-bold">Tandai Lunas Semua</p>
                    <p className="text-[11px] opacity-80 font-mono tabular-nums mt-0.5">
                      Lunasi sekaligus {modalRemaining} unit
                      {modalUnitHpp > 0
                        ? ` (${formatRupiah(modalRemaining * modalUnitHpp)})`
                        : ''}
                    </p>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setSettleMode('partial');
                      setPayUnitsInput(
                        String(modalRemaining > 1 ? Math.ceil(modalRemaining / 2) : 1),
                      );
                      setModalError(null);
                    }}
                    className={`p-3 rounded-lg border text-left transition-colors cursor-pointer ${
                      settleMode === 'partial'
                        ? 'bg-orange-50 border-orange-500 text-orange-900'
                        : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    <p className="text-xs font-bold">Cicil Bertahap</p>
                    <p className="text-[11px] opacity-80 mt-0.5">
                      Bayar sebagian unit dulu
                    </p>
                  </button>
                </div>
              </div>

              {/* Partial Quantity Input */}
              {settleMode === 'partial' && (
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Jumlah Unit yang Dibayar Sekarang (Maks {modalRemaining})
                  </label>
                  <input
                    type="number"
                    min="1"
                    max={modalRemaining}
                    required
                    value={payUnitsInput}
                    onChange={(e) => setPayUnitsInput(e.target.value)}
                    className="w-full px-3.5 py-2.5 text-sm font-mono font-bold tabular-nums border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
                  />
                  <p className="text-[11px] text-slate-500 mt-1.5 font-mono tabular-nums">
                    {modalUnitHpp > 0 && (
                      <>
                        Nominal dibayar:{' '}
                        <strong className="text-slate-800">
                          {formatRupiah(previewPayUnits * modalUnitHpp)}
                        </strong>{' '}
                        ·{' '}
                      </>
                    )}
                    Sisa hutang setelah bayar:{' '}
                    <strong
                      className={
                        previewRemainingAfterPay === 0
                          ? 'text-emerald-700'
                          : 'text-red-600'
                      }
                    >
                      {previewRemainingAfterPay} unit
                      {modalUnitHpp > 0
                        ? ` (${formatRupiah(previewRemainingAfterPay * modalUnitHpp)})`
                        : ''}{' '}
                      ({previewRemainingAfterPay === 0 ? 'Lunas' : 'Cicil Sebagian'})
                    </strong>
                  </p>
                </div>
              )}

              {/* Supplier / Payment Note */}
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Catatan Supplier / Pelunasan (Opsional)
                </label>
                <input
                  type="text"
                  maxLength={160}
                  value={noteInput}
                  onChange={(e) => setNoteInput(e.target.value)}
                  placeholder="Misal: Cicil 10 unit ke Supplier A, sisa minggu depan"
                  className="w-full px-3.5 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
                />
              </div>

              {modalError && (
                <p className="text-xs font-medium text-red-600">{modalError}</p>
              )}

              <div className="pt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setSelectedMov(null)}
                  className="px-4 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 cursor-pointer"
                >
                  Batal
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className={`px-5 py-2 text-sm font-semibold text-white rounded-lg disabled:opacity-60 cursor-pointer ${
                    settleMode === 'full' || previewRemainingAfterPay === 0
                      ? 'bg-emerald-700 hover:bg-emerald-800'
                      : 'bg-orange-600 hover:bg-orange-700'
                  }`}
                >
                  {submitting
                    ? 'Menyimpan...'
                    : settleMode === 'full' || previewRemainingAfterPay === 0
                      ? 'Konfirmasi Lunas'
                      : 'Simpan Cicilan'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
