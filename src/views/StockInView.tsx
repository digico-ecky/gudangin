import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  db,
  doc,
  getDocs,
  handleFirestoreError,
  increment,
  limit,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  where,
} from '../lib/db';
import {
  ArrowDownLeft,
  Camera,
  CheckCircle2,
  PackagePlus,
  Search,
  Undo2,
  X,
  XCircle,
} from 'lucide-react';
import { CameraScannerModal } from '../components/CameraScannerModal';
import { useAuth } from '../context/AuthContext';
import { subscribeStoreProducts } from '../lib/masterDataCache';
import { applyMetricsToTransaction, trackReads } from '../lib/quotaTracker';
import { voidInboundMovement } from '../lib/stockVoid';
import {
  storeDailySummaryDocRef,
  storeMovementsCol,
  storeProductDocRef,
  storeProductsCol,
} from '../lib/storeRefs';
import {
  formatProductTypeSummary,
  formatRupiah,
  getAvailableMonths,
  getLocalDateKey,
  getLocalMonthKey,
} from '../lib/utils';
import { OperationType, type Product, type StockMovement } from '../types';

interface StockInViewProps {
  prefillBarcode?: string;
  onClearPrefill?: () => void;
}

export function StockInView({
  prefillBarcode = '',
  onClearPrefill,
}: StockInViewProps) {
  const { userProfile } = useAuth();
  const storeId = userProfile?.storeId || '';
  const isStoreAdmin = userProfile?.role === 'admin';

  const [subTab, setSubTab] = useState<'in' | 'history'>('in');
  const [cachedProducts, setCachedProducts] = useState<Product[]>([]);
  const [loadingCatalog, setLoadingCatalog] = useState(true);
  const [catalogReachedLimit, setCatalogReachedLimit] = useState(false);

  // Inbound Form State
  const [searchInput, setSearchInput] = useState('');
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [highlightedIdx, setHighlightedIdx] = useState(0);
  const [matchedProduct, setMatchedProduct] = useState<Product | null>(null);
  const [inQty, setInQty] = useState('10');
  const [inCostPrice, setInCostPrice] = useState('0');
  const [inDebtMode, setInDebtMode] = useState<'paid' | 'debt'>('paid');
  const [inDebtNote, setInDebtNote] = useState('');
  const [processingIn, setProcessingIn] = useState(false);

  // History State (on-demand)
  const [historyPeriodMode, setHistoryPeriodMode] = useState<'today' | 'month'>('today');
  const [historyMonthKey, setHistoryMonthKey] = useState(getLocalMonthKey());
  const availableMonths = useMemo(() => getAvailableMonths(3), []);
  const [inboundLogs, setInboundLogs] = useState<StockMovement[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [voidTarget, setVoidTarget] = useState<StockMovement | null>(null);
  const [voiding, setVoiding] = useState(false);

  const [cameraOpen, setCameraOpen] = useState(false);
  const [feedback, setFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  const inputContainerRef = useRef<HTMLDivElement | null>(null);
  const barcodeInputRef = useRef<HTMLInputElement | null>(null);
  const todayKey = getLocalDateKey();

  useEffect(() => {
    if (!storeId) {
      setCachedProducts([]);
      setLoadingCatalog(false);
      return;
    }
    setLoadingCatalog(true);
    return subscribeStoreProducts(
      storeId,
      (list, isLoading, reachedLimit) => {
        setCachedProducts(list);
        setLoadingCatalog(isLoading);
        setCatalogReachedLimit(reachedLimit);
      },
      () => {
        setLoadingCatalog(false);
      },
    );
  }, [storeId]);

  const productByBarcode = useMemo(() => {
    const map = new Map<string, Product>();
    for (const p of cachedProducts) {
      map.set(p.barcodeCode.toUpperCase(), p);
    }
    return map;
  }, [cachedProducts]);

  const findProductByExactBarcode = useCallback(
    async (rawCode: string): Promise<Product | null> => {
      if (!storeId) return null;
      const code = rawCode.trim().toUpperCase();
      if (!code) return null;

      const local = productByBarcode.get(code);
      if (local) return local;

      if (!catalogReachedLimit && cachedProducts.length > 0) {
        return null;
      }

      const snap = await getDocs(
        query(storeProductsCol(storeId), where('barcodeCode', '==', code), limit(1)),
      );
      trackReads(Math.max(1, snap.docs.length));
      if (snap.empty) return null;
      return { id: snap.docs[0].id, ...snap.docs[0].data() } as Product;
    },
    [storeId, productByBarcode, catalogReachedLimit, cachedProducts.length],
  );

  const selectProductForRestock = useCallback(
    (product: Product) => {
      setMatchedProduct(product);
      setSearchInput(product.barcodeCode);
      setDropdownOpen(false);
      if (isStoreAdmin) {
        setInCostPrice(
          product.costPrice !== undefined && product.costPrice > 0
            ? String(product.costPrice)
            : '0',
        );
      }
      setFeedback(null);
    },
    [isStoreAdmin],
  );

  // Prefill from Dashboard low-stock Restok shortcut
  useEffect(() => {
    if (!prefillBarcode) return;
    setSubTab('in');
    setSearchInput(prefillBarcode);
    void findProductByExactBarcode(prefillBarcode).then((p) => {
      if (p) {
        selectProductForRestock(p);
      }
    });
    onClearPrefill?.();
  }, [prefillBarcode, onClearPrefill, findProductByExactBarcode, selectProductForRestock]);

  // Close autocomplete on outside click
  useEffect(() => {
    const handleOutsideClick = (e: MouseEvent) => {
      if (
        inputContainerRef.current &&
        !inputContainerRef.current.contains(e.target as Node)
      ) {
        setDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, []);

  const autocompleteMatches = useMemo(() => {
    const trimmed = searchInput.trim();
    if (!trimmed) {
      return cachedProducts.slice(0, 12);
    }
    const lower = trimmed.toLowerCase();
    const upper = trimmed.toUpperCase();
    const tokens = lower.match(/[a-z0-9]+/g) || [];
    return cachedProducts
      .filter((p) => {
        if (p.barcodeCode.toUpperCase().includes(upper)) return true;
        const kw = Array.isArray(p.keywords) ? p.keywords : [];
        const hay = `${p.name} ${p.category} ${p.baseType} ${p.barcodeCode}`.toLowerCase();
        if (tokens.length > 0) {
          return tokens.every((tok) => kw.includes(tok) || hay.includes(tok));
        }
        return hay.includes(lower);
      })
      .slice(0, 12);
  }, [cachedProducts, searchInput]);

  useEffect(() => {
    setHighlightedIdx(0);
  }, [autocompleteMatches.length, searchInput]);

  const handleBarcodeOrSearchSubmit = async (rawValue: string) => {
    const trimmed = rawValue.trim();
    if (!trimmed) return;
    const exact = await findProductByExactBarcode(trimmed);
    if (exact) {
      selectProductForRestock(exact);
      return;
    }
    if (autocompleteMatches.length > 0) {
      const target =
        autocompleteMatches[highlightedIdx] || autocompleteMatches[0];
      if (target) {
        selectProductForRestock(target);
        return;
      }
    }
    setFeedback({
      type: 'error',
      message: `Produk atau barcode "${trimmed}" tidak ditemukan di Master Barang.`,
    });
  };

  const handleConfirmStockIn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!userProfile || !storeId) return;
    if (!matchedProduct) {
      setFeedback({
        type: 'error',
        message: 'Pilih atau pindai barang yang akan direstok terlebih dahulu.',
      });
      return;
    }
    const qtyNum = Math.floor(Number(inQty) || 0);
    if (qtyNum < 1) {
      setFeedback({ type: 'error', message: 'Jumlah barang masuk minimal 1 unit.' });
      return;
    }

    const hppNum = isStoreAdmin ? Math.max(0, Number(inCostPrice) || 0) : 0;

    setProcessingIn(true);
    setFeedback(null);
    const dateKey = getLocalDateKey();

    try {
      const pRef = storeProductDocRef(storeId, matchedProduct.id);
      const isDebtRestock = isStoreAdmin && inDebtMode === 'debt';
      const cleanDebtNote = isDebtRestock ? inDebtNote.trim().slice(0, 160) : '';

      await runTransaction(db, async (transaction) => {
        const pSnap = await transaction.get(pRef);
        trackReads(1);
        if (!pSnap.exists()) {
          throw new Error('Produk tidak ditemukan di database.');
        }
        const current = pSnap.data() as Product;
        const nextStock = current.stock + qtyNum;
        const isLowStock = nextStock <= current.minStock;
        const nextDebtStockQty =
          (current.debtStockQty || 0) + (isDebtRestock ? qtyNum : 0);

        const effectiveHpp = isStoreAdmin
          ? hppNum
          : Math.max(0, Number(current.costPrice) || 0);

        transaction.update(pRef, {
          stock: nextStock,
          isLowStock,
          ...(isDebtRestock ? { debtStockQty: nextDebtStockQty } : {}),
          ...(isStoreAdmin ? { costPrice: hppNum } : {}),
          nama_lower: current.nama_lower || current.name.toLowerCase(),
          updatedAt: serverTimestamp(),
        });

        const movRef = doc(storeMovementsCol(storeId));
        transaction.set(movRef, {
          type: 'in',
          productId: matchedProduct.id,
          barcodeCode: current.barcodeCode,
          productName: current.name,
          typeSummary: formatProductTypeSummary(current),
          qty: qtyNum,
          inQty: qtyNum,
          unitPrice: effectiveHpp,
          totalAmount: effectiveHpp * qtyNum,
          shopeeResi: '',
          debtStatus: isDebtRestock ? 'debt' : 'paid',
          debtPaidQty: isDebtRestock ? 0 : qtyNum,
          ...(cleanDebtNote ? { debtNote: cleanDebtNote } : {}),
          dateKey,
          operatorUid: userProfile.uid,
          operatorName: userProfile.displayName,
          createdAt: serverTimestamp(),
        });

        transaction.set(
          storeDailySummaryDocRef(storeId, dateKey),
          {
            dateKey,
            totalItemsIn: increment(qtyNum),
            updatedAt: serverTimestamp(),
          },
          { merge: true },
        );

        applyMetricsToTransaction(transaction, {
          writes: 3,
          transactionsDelta: 1,
        });
      });

      setFeedback({
        type: 'success',
        message: isStoreAdmin
          ? isDebtRestock
            ? `Stok masuk +${qtyNum} unit ${matchedProduct.name} tersimpan (Hutang Stok · HPP ${formatRupiah(hppNum)}).`
            : `Stok masuk +${qtyNum} unit ${matchedProduct.name} tersimpan (Lunas · HPP ${formatRupiah(hppNum)}).`
          : `Stok masuk +${qtyNum} unit ${matchedProduct.name} berhasil ditambahkan.`,
      });
      setSearchInput('');
      setMatchedProduct(null);
      setInQty('10');
      setInCostPrice('0');
      setInDebtMode('paid');
      setInDebtNote('');
      barcodeInputRef.current?.focus();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes('permission') || msg.includes('PERMISSION_DENIED')) {
        handleFirestoreError(
          error,
          OperationType.WRITE,
          `stores/${storeId}/products/${matchedProduct.id}`,
        );
      }
      setFeedback({ type: 'error', message: msg });
    } finally {
      setProcessingIn(false);
    }
  };

  const loadHistory = useCallback(async () => {
    if (!storeId) return;
    setLoadingHistory(true);
    try {
      const range =
        historyPeriodMode === 'today'
          ? { startDate: todayKey, endDate: todayKey }
          : availableMonths.find((m) => m.monthKey === historyMonthKey) ||
            availableMonths[0];

      const snap = await getDocs(
        query(
          storeMovementsCol(storeId),
          where('dateKey', '>=', range.startDate),
          where('dateKey', '<=', range.endDate),
          orderBy('dateKey', 'desc'),
          limit(60),
        ),
      );
      trackReads(Math.max(1, snap.docs.length));
      const items = snap.docs
        .map((d) => ({ id: d.id, ...d.data() }) as StockMovement)
        .filter((m) => m.type === 'in')
        .sort((a, b) => (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0))
        .slice(0, 30);
      setInboundLogs(items);
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, `stores/${storeId}/stockMovements`);
    } finally {
      setLoadingHistory(false);
    }
  }, [storeId, todayKey, historyPeriodMode, historyMonthKey, availableMonths]);

  useEffect(() => {
    if (subTab === 'history') {
      void loadHistory();
    }
  }, [subTab, loadHistory]);

  const handleConfirmVoid = async () => {
    if (!storeId || !isStoreAdmin || !voidTarget || voiding) return;
    setVoiding(true);
    setFeedback(null);
    try {
      const res = await voidInboundMovement({
        storeId,
        movementId: voidTarget.id,
      });
      setFeedback({
        type: 'success',
        message: `Restok "${res.productName}" (+${res.revertedQty} unit) berhasil dibatalkan (Void) & rekap harian dikoreksi.`,
      });
      setVoidTarget(null);
      await loadHistory();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes('permission') || msg.includes('PERMISSION_DENIED')) {
        handleFirestoreError(error, OperationType.WRITE, `stores/${storeId}/dailySummaries`);
      }
      setFeedback({ type: 'error', message: msg });
      setVoidTarget(null);
    } finally {
      setVoiding(false);
    }
  };

  const qtyNumPreview = Math.max(0, Math.floor(Number(inQty) || 0));
  const hppNumPreview = Math.max(0, Number(inCostPrice) || 0);

  return (
    <div className="space-y-5">
      {/* Sub-tab Switcher */}
      <div className="bg-white border border-slate-200 rounded-xl p-2 inline-flex flex-wrap gap-1 w-full sm:w-auto">
        <button
          type="button"
          onClick={() => {
            setSubTab('in');
            setFeedback(null);
          }}
          className={`flex-1 sm:flex-none inline-flex items-center justify-center gap-2 px-4 py-2 text-sm font-semibold rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
            subTab === 'in'
              ? 'bg-slate-900 text-white'
              : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
          }`}
        >
          <PackagePlus className="w-4 h-4" />
          Input Barang Masuk
        </button>

        <button
          type="button"
          onClick={() => setSubTab('history')}
          className={`flex-1 sm:flex-none inline-flex items-center justify-center gap-2 px-4 py-2 text-sm font-semibold rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
            subTab === 'history'
              ? 'bg-slate-900 text-white'
              : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
          }`}
        >
          <ArrowDownLeft className="w-4 h-4" />
          Riwayat Barang Masuk
        </button>
      </div>

      {feedback && (
        <div
          className={`p-4 rounded-xl border flex items-center gap-3 ${
            feedback.type === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
              : 'bg-red-50 border-red-200 text-red-900'
          }`}
        >
          {feedback.type === 'success' ? (
            <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0" />
          ) : (
            <XCircle className="w-5 h-5 text-red-600 shrink-0" />
          )}
          <p className="text-sm font-medium">{feedback.message}</p>
        </div>
      )}

      {subTab === 'in' && (
        <form
          onSubmit={(e) => void handleConfirmStockIn(e)}
          className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6 max-w-3xl space-y-5"
        >
          <div>
            <h3 className="text-base font-semibold text-slate-900">
              Barang Masuk &amp; Kulakan Gudang
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Pindai barcode atau ketik nama/SKU barang untuk menambah stok secara atomik
              {isStoreAdmin
                ? ' sekaligus memperbarui Harga Modal (HPP) dan status pembayaran supplier.'
                : '.'}
            </p>
          </div>

          {/* Hybrid Search & Barcode Input */}
          <div ref={inputContainerRef} className="relative">
            <label className="block text-xs font-semibold text-slate-700 mb-1.5">
              Cari Barang atau Pindai Barcode (SKU / Nama)
            </label>
            <div className="flex gap-2">
              <div className="relative flex-1">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  ref={barcodeInputRef}
                  type="text"
                  value={searchInput}
                  onFocus={() => setDropdownOpen(true)}
                  onChange={(e) => {
                    setSearchInput(e.target.value);
                    setDropdownOpen(true);
                    if (
                      matchedProduct &&
                      e.target.value.trim().toUpperCase() !==
                        matchedProduct.barcodeCode.toUpperCase()
                    ) {
                      setMatchedProduct(null);
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'ArrowDown') {
                      e.preventDefault();
                      setDropdownOpen(true);
                      setHighlightedIdx((prev) =>
                        autocompleteMatches.length === 0
                          ? 0
                          : (prev + 1) % autocompleteMatches.length,
                      );
                    } else if (e.key === 'ArrowUp') {
                      e.preventDefault();
                      setDropdownOpen(true);
                      setHighlightedIdx((prev) =>
                        autocompleteMatches.length === 0
                          ? 0
                          : (prev - 1 + autocompleteMatches.length) %
                            autocompleteMatches.length,
                      );
                    } else if (e.key === 'Escape') {
                      setDropdownOpen(false);
                    } else if (e.key === 'Enter') {
                      e.preventDefault();
                      void handleBarcodeOrSearchSubmit(searchInput);
                    }
                  }}
                  placeholder="Scan barcode atau ketik nama barang / kode SKU..."
                  className="w-full pl-9 pr-8 py-2.5 text-sm font-medium bg-slate-50 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500 focus:bg-white"
                />
                {searchInput && (
                  <button
                    type="button"
                    onClick={() => {
                      setSearchInput('');
                      setMatchedProduct(null);
                      setDropdownOpen(true);
                      barcodeInputRef.current?.focus();
                    }}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 cursor-pointer"
                    aria-label="Hapus pencarian"
                  >
                    <X className="w-4 h-4" />
                  </button>
                )}
              </div>
              <button
                type="button"
                onClick={() => setCameraOpen(true)}
                className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 shrink-0 cursor-pointer"
              >
                <Camera className="w-4 h-4 text-orange-600" />
                <span className="hidden sm:inline">Scan Kamera</span>
              </button>
            </div>

            {/* Instant Autocomplete Dropdown (0 extra server reads) */}
            {dropdownOpen && !matchedProduct && (
              <div className="absolute z-20 left-0 right-0 mt-1.5 bg-white border border-slate-200 rounded-xl shadow-lg max-h-64 overflow-y-auto divide-y divide-slate-100">
                {loadingCatalog && cachedProducts.length === 0 ? (
                  <div className="p-4 text-center text-xs text-slate-500">
                    Menyiapkan daftar barang...
                  </div>
                ) : autocompleteMatches.length === 0 ? (
                  <div className="p-4 text-center text-xs text-slate-500">
                    Tidak ada barang yang cocok dengan &ldquo;{searchInput}&rdquo;.
                  </div>
                ) : (
                  autocompleteMatches.map((p, idx) => (
                    <button
                      key={p.id}
                      type="button"
                      onMouseEnter={() => setHighlightedIdx(idx)}
                      onClick={() => selectProductForRestock(p)}
                      className={`w-full px-3.5 py-2.5 flex items-center justify-between gap-3 text-left transition-colors cursor-pointer ${
                        idx === highlightedIdx ? 'bg-orange-50' : 'hover:bg-slate-50'
                      }`}
                    >
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-slate-900 truncate">
                          {p.name}
                        </p>
                        <p className="text-xs text-slate-500 truncate">
                          <span className="font-mono font-semibold text-slate-700">
                            {p.barcodeCode}
                          </span>{' '}
                          · {formatProductTypeSummary(p)}
                        </p>
                      </div>
                      <div className="text-right shrink-0">
                        <p className="text-xs font-mono font-semibold text-slate-700 tabular-nums">
                          Stok: {p.stock}
                        </p>
                        {isStoreAdmin && (
                          <p className="text-[11px] font-mono text-slate-500 tabular-nums">
                            HPP: {formatRupiah(Number(p.costPrice || 0))}
                          </p>
                        )}
                      </div>
                    </button>
                  ))
                )}
              </div>
            )}
          </div>

          {/* Selected Product Card */}
          {matchedProduct && (
            <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 flex items-center justify-between gap-4">
              <div className="min-w-0">
                <p className="text-sm font-bold text-slate-900 truncate">
                  {matchedProduct.name}
                </p>
                <p className="text-xs text-slate-600 mt-0.5 truncate">
                  {formatProductTypeSummary(matchedProduct)} ·{' '}
                  <span className="font-mono font-semibold">
                    {matchedProduct.barcodeCode}
                  </span>
                </p>
                {isStoreAdmin && (
                  <p className="text-xs text-slate-500 mt-1 font-mono tabular-nums">
                    HPP Saat Ini: {formatRupiah(Number(matchedProduct.costPrice || 0))} ·
                    Harga Jual: {formatRupiah(matchedProduct.price)}
                  </p>
                )}
              </div>
              <div className="text-right shrink-0">
                <p className="text-[11px] text-slate-500">Stok Gudang</p>
                <p className="text-lg font-mono font-bold text-slate-900 tabular-nums">
                  {matchedProduct.stock}
                </p>
              </div>
            </div>
          )}

          {/* Qty & Admin-only HPP Modal */}
          <div
            className={`grid grid-cols-1 ${
              isStoreAdmin ? 'sm:grid-cols-2' : ''
            } gap-4`}
          >
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                Jumlah Barang Masuk (Unit)
              </label>
              <input
                type="number"
                min="1"
                required
                value={inQty}
                onChange={(e) => setInQty(e.target.value)}
                className="w-full px-3.5 py-2.5 text-sm font-mono font-semibold border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
              />
            </div>

            {isStoreAdmin && (
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                  Harga Modal / HPP Terbaru per Unit (Rp)
                </label>
                <input
                  type="number"
                  min="0"
                  value={inCostPrice}
                  onChange={(e) => setInCostPrice(e.target.value)}
                  className="w-full px-3.5 py-2.5 text-sm font-mono font-semibold border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
                />
                <p className="text-[11px] text-slate-500 mt-1 font-mono tabular-nums">
                  Total modal kulakan: {formatRupiah(hppNumPreview * qtyNumPreview)} (otomatis update HPP Master)
                </p>
              </div>
            )}
          </div>

          {/* Admin-only Payment Status */}
          {isStoreAdmin && (
            <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-3">
              <div>
                <p className="text-xs font-semibold text-slate-800">
                  Status Pembayaran Stok Masuk
                </p>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  Pilih Hutang Stok bila kulakan diambil tempo dari supplier dan belum lunas.
                </p>
              </div>
              <div className="inline-flex items-center gap-1 p-1 bg-slate-200/70 rounded-lg">
                <button
                  type="button"
                  onClick={() => setInDebtMode('paid')}
                  className={`px-3.5 py-1.5 text-xs font-semibold rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                    inDebtMode === 'paid'
                      ? 'bg-white text-emerald-700 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Lunas (Tidak Hutang)
                </button>
                <button
                  type="button"
                  onClick={() => setInDebtMode('debt')}
                  className={`px-3.5 py-1.5 text-xs font-semibold rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                    inDebtMode === 'debt'
                      ? 'bg-white text-red-600 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Hutang Stok (Belum Lunas)
                </button>
              </div>

              {inDebtMode === 'debt' && (
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Catatan Supplier / No Faktur (Opsional)
                  </label>
                  <input
                    type="text"
                    maxLength={160}
                    value={inDebtNote}
                    onChange={(e) => setInDebtNote(e.target.value)}
                    placeholder="Contoh: Supplier Jaya · Tempo 2 minggu"
                    className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
                  />
                </div>
              )}
            </div>
          )}

          <button
            type="submit"
            disabled={processingIn || !matchedProduct}
            className="px-5 py-2.5 text-sm font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50 transition-colors cursor-pointer"
          >
            {processingIn ? 'Menyimpan...' : 'Simpan Barang Masuk'}
          </button>
        </form>
      )}

      {/* Inbound History Table */}
      {subTab === 'history' && (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h3 className="text-base font-semibold text-slate-900">
                Riwayat Barang Masuk (Maks 30 Terbaru)
              </h3>
              <p className="text-xs text-slate-500">
                {historyPeriodMode === 'today'
                  ? `Menampilkan barang masuk hari ini (${todayKey})`
                  : `Menampilkan bulan ${historyMonthKey} (maks 3 bulan terakhir)`}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
                <button
                  type="button"
                  onClick={() => setHistoryPeriodMode('today')}
                  className={`px-2.5 py-1 text-xs font-semibold rounded-md cursor-pointer ${
                    historyPeriodMode === 'today'
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-600'
                  }`}
                >
                  Hari Ini
                </button>
                <button
                  type="button"
                  onClick={() => setHistoryPeriodMode('month')}
                  className={`px-2.5 py-1 text-xs font-semibold rounded-md cursor-pointer ${
                    historyPeriodMode === 'month'
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-600'
                  }`}
                >
                  Per Bulan
                </button>
              </div>
              {historyPeriodMode === 'month' && (
                <select
                  value={historyMonthKey}
                  onChange={(e) => setHistoryMonthKey(e.target.value)}
                  className="px-2.5 py-1.5 text-xs font-medium border border-slate-300 rounded-lg bg-white"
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
                onClick={() => void loadHistory()}
                className="text-xs font-semibold text-orange-600 hover:text-orange-700 cursor-pointer px-2"
              >
                Muat Ulang
              </button>
            </div>
          </div>

          {loadingHistory ? (
            <div className="p-8 text-center text-sm text-slate-500">
              Memuat riwayat barang masuk...
            </div>
          ) : inboundLogs.length === 0 ? (
            <div className="p-8 text-center text-sm text-slate-500">
              Belum ada barang masuk pada periode ini.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-600">
                    <th className="py-2.5 px-4">Tanggal</th>
                    <th className="py-2.5 px-4">Barang &amp; SKU</th>
                    <th className="py-2.5 px-4 text-right">Qty Masuk</th>
                    {isStoreAdmin && <th className="py-2.5 px-4 text-right">HPP / Total</th>}
                    {isStoreAdmin && <th className="py-2.5 px-4">Status Pembayaran</th>}
                    <th className="py-2.5 px-4">Operator</th>
                    {isStoreAdmin && <th className="py-2.5 px-4 text-right">Aksi</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-sm">
                  {inboundLogs.map((m) => {
                    const paidQty = m.debtPaidQty ?? (m.debtStatus === 'debt' ? 0 : m.qty);
                    const remainingDebt = Math.max(0, m.qty - paidQty);
                    return (
                      <tr key={m.id}>
                        <td className="py-2.5 px-4 font-mono text-xs text-slate-600 whitespace-nowrap">
                          {m.dateKey}
                        </td>
                        <td className="py-2.5 px-4">
                          <p className="font-medium text-slate-900">{m.productName}</p>
                          <p className="text-xs text-slate-500">
                            <span className="font-mono">{m.barcodeCode}</span> · {m.typeSummary}
                          </p>
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono font-bold text-emerald-700 tabular-nums">
                          +{m.qty}
                        </td>
                        {isStoreAdmin && (
                          <td className="py-2.5 px-4 text-right whitespace-nowrap">
                            <p className="font-mono text-xs text-slate-800 tabular-nums">
                              {formatRupiah(m.unitPrice)} / unit
                            </p>
                            <p className="font-mono text-[11px] text-slate-500 tabular-nums">
                              Total: {formatRupiah(m.totalAmount)}
                            </p>
                          </td>
                        )}
                        {isStoreAdmin && (
                          <td className="py-2.5 px-4 text-xs whitespace-nowrap">
                            {m.debtStatus === 'debt' ? (
                              <span className="font-semibold text-red-600 tabular-nums">
                                Hutang ({remainingDebt} unit)
                              </span>
                            ) : m.debtStatus === 'partial' && remainingDebt > 0 ? (
                              <span className="font-semibold text-amber-700 tabular-nums">
                                Cicil ({paidQty}/{m.qty} · Sisa {remainingDebt})
                              </span>
                            ) : (
                              <span className="font-semibold text-emerald-700">Lunas</span>
                            )}
                            {m.debtNote && (
                              <p className="text-[11px] text-slate-500 truncate max-w-[180px]">
                                {m.debtNote}
                              </p>
                            )}
                          </td>
                        )}
                        <td className="py-2.5 px-4 text-xs text-slate-600 whitespace-nowrap">
                          {m.operatorName}
                        </td>
                        {isStoreAdmin && (
                          <td className="py-2.5 px-4 text-right whitespace-nowrap">
                            <button
                              type="button"
                              onClick={() => setVoidTarget(m)}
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
        </div>
      )}

      <CameraScannerModal
        isOpen={cameraOpen}
        title="Pindai Barcode Barang Masuk"
        subtitle="Gunakan kamera perangkat untuk memilih barang restok"
        onDetected={(decoded) => {
          setCameraOpen(false);
          void handleBarcodeOrSearchSubmit(decoded);
        }}
        onClose={() => setCameraOpen(false)}
      />

      {voidTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-2xl max-w-md w-full p-5 space-y-4 shadow-xl">
            <div className="flex items-start gap-3">
              <div className="p-2.5 rounded-xl bg-red-50 text-red-700 shrink-0">
                <Undo2 className="w-5 h-5" />
              </div>
              <div>
                <h3 className="text-base font-bold text-slate-900">
                  Batalkan Stok Masuk Salah Scan (Void)?
                </h3>
                <p className="text-xs text-slate-600 mt-1">
                  Catatan restok{' '}
                  <span className="font-semibold text-slate-900">
                    {voidTarget.productName} (+{voidTarget.qty} unit)
                  </span>{' '}
                  pada {voidTarget.dateKey} akan dihapus, stok fisik dikurangi kembali, dan rekap harian otomatis dikoreksi.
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
                {voiding ? 'Memproses Void...' : 'Ya, Batalkan & Koreksi'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
