import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  db,
  doc,
  getDoc,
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
  ArrowUpRight,
  Camera,
  CheckCircle2,
  Minus,
  PackageCheck,
  Plus,
  Search,
  ShoppingCart,
  Trash2,
  Undo2,
  X,
  XCircle,
} from 'lucide-react';
import { CameraScannerModal } from '../components/CameraScannerModal';
import { useAuth } from '../context/AuthContext';
import {
  subscribeStoreProducts,
  subscribeStoreResellers,
} from '../lib/masterDataCache';
import { applyMetricsToTransaction, trackReads } from '../lib/quotaTracker';
import {
  type CachedResellerItem,
  getActiveResellersCached,
} from '../lib/resellerCache';
import { voidSalesOrder } from '../lib/stockVoid';
import {
  storeDailySummaryDocRef,
  storeMovementsCol,
  storeProductDocRef,
  storeProductsCol,
  storeSalesOrderDocRef,
  storeSalesOrdersCol,
} from '../lib/storeRefs';
import {
  formatProductTypeSummary,
  formatRupiah,
  getAvailableMonths,
  getEffectiveResellerPrice,
  getLocalDateKey,
  getLocalMonthKey,
  sanitizeId,
} from '../lib/utils';
import { OperationType, type Product, type SalesOrder } from '../types';

interface PackCartItem {
  product: Product;
  qty: number;
  unitPrice: number;
  isCustomPrice: boolean;
}

export function SalesEntryView() {
  const { userProfile } = useAuth();
  const storeId = userProfile?.storeId || '';
  const isStoreAdmin = userProfile?.role === 'admin';

  const [subTab, setSubTab] = useState<'entry' | 'history'>('entry');

  // Session-shared cache (0 extra reads for autocomplete)
  const [cachedProducts, setCachedProducts] = useState<Product[]>([]);
  const [loadingCatalog, setLoadingCatalog] = useState(true);
  const [catalogReachedLimit, setCatalogReachedLimit] = useState(false);

  // Order source (Toko Utama or Reseller/Channel)
  const [activeResellers, setActiveResellers] = useState<CachedResellerItem[]>([]);
  const [loadingResellers, setLoadingResellers] = useState(false);
  const [selectedOrderSource, setSelectedOrderSource] = useState<string>('main');

  // Resi & Hybrid Product Input
  const [resiInput, setResiInput] = useState('');
  const [resiAlreadyUsed, setResiAlreadyUsed] = useState(false);
  const [itemSearchInput, setItemSearchInput] = useState('');
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [highlightedIdx, setHighlightedIdx] = useState(0);
  const [packCart, setPackCart] = useState<PackCartItem[]>([]);
  const [processingSale, setProcessingSale] = useState(false);

  // Outbound Sales History (on-demand)
  const [historyPeriodMode, setHistoryPeriodMode] = useState<'today' | 'month'>('today');
  const [historyMonthKey, setHistoryMonthKey] = useState(getLocalMonthKey());
  const availableMonths = useMemo(() => getAvailableMonths(3), []);
  const [salesHistory, setSalesHistory] = useState<SalesOrder[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [voidTarget, setVoidTarget] = useState<SalesOrder | null>(null);
  const [voiding, setVoiding] = useState(false);

  const [cameraTarget, setCameraTarget] = useState<'resi' | 'item' | null>(null);
  const [feedback, setFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  const outBarcodeRef = useRef<HTMLInputElement | null>(null);
  const autocompleteBoxRef = useRef<HTMLDivElement | null>(null);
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

  useEffect(() => {
    if (!storeId) {
      setActiveResellers([]);
      setLoadingResellers(false);
      return;
    }
    setLoadingResellers(true);
    return subscribeStoreResellers(
      storeId,
      (list, isLoading) => {
        setActiveResellers(
          list
            .filter((r) => r.isActive)
            .map((r) => ({
              id: r.id,
              name: r.name,
              phone: r.phone || '',
              isActive: Boolean(r.isActive),
            })),
        );
        setLoadingResellers(isLoading);
      },
      () => {
        setLoadingResellers(false);
      },
    );
  }, [storeId]);

  useEffect(() => {
    const handleOutsideClick = (e: MouseEvent) => {
      if (
        autocompleteBoxRef.current &&
        !autocompleteBoxRef.current.contains(e.target as Node)
      ) {
        setDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, []);

  const selectedReseller =
    selectedOrderSource !== 'main'
      ? activeResellers.find((r) => r.id === selectedOrderSource) || null
      : null;

  const getDefaultUnitPrice = useCallback(
    (p: Product): number =>
      selectedReseller ? getEffectiveResellerPrice(p) : p.price,
    [selectedReseller],
  );

  // Sync cart default prices when order source changes (only for non-manually-edited rows)
  const handleOrderSourceChange = (nextSource: string) => {
    setSelectedOrderSource(nextSource);
    const nextReseller =
      nextSource !== 'main'
        ? activeResellers.find((r) => r.id === nextSource) || null
        : null;
    setPackCart((prev) =>
      prev.map((item) =>
        item.isCustomPrice
          ? item
          : {
              ...item,
              unitPrice: nextReseller
                ? getEffectiveResellerPrice(item.product)
                : item.product.price,
            },
      ),
    );
  };

  const loadActiveResellers = async (forceRefresh = false) => {
    if (!storeId) return;
    setLoadingResellers(true);
    try {
      const list = await getActiveResellersCached(storeId, forceRefresh);
      setActiveResellers(list);
    } catch {
      // Ignore transient error
    } finally {
      setLoadingResellers(false);
    }
  };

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

  // Instant autocomplete filtering from session cache (0 extra server reads)
  const autocompleteMatches = useMemo(() => {
    const trimmed = itemSearchInput.trim();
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
  }, [cachedProducts, itemSearchInput]);

  useEffect(() => {
    setHighlightedIdx(0);
  }, [autocompleteMatches.length, itemSearchInput]);

  const normalizedResi = sanitizeId(resiInput);

  const checkResiAvailability = async (rawResi: string) => {
    const norm = sanitizeId(rawResi);
    if (!storeId || norm.length < 4) {
      setResiAlreadyUsed(false);
      return;
    }
    try {
      const snap = await getDoc(storeSalesOrderDocRef(storeId, norm));
      trackReads(1);
      setResiAlreadyUsed(snap.exists());
    } catch {
      setResiAlreadyUsed(false);
    }
  };

  const addProductObjectToCart = useCallback(
    (found: Product) => {
      if (found.stock < 1) {
        setFeedback({
          type: 'error',
          message: `Stok ${found.name} sedang habis (0 unit).`,
        });
        return;
      }

      setPackCart((prev) => {
        const existingIdx = prev.findIndex((i) => i.product.id === found.id);
        if (existingIdx >= 0) {
          const currentQty = prev[existingIdx].qty;
          if (currentQty + 1 > found.stock) {
            setFeedback({
              type: 'error',
              message: `Stok ${found.name} tersisa ${found.stock} unit.`,
            });
            return prev;
          }
          setFeedback(null);
          return prev.map((item, idx) =>
            idx === existingIdx ? { ...item, qty: item.qty + 1 } : item,
          );
        }
        setFeedback(null);
        return [
          ...prev,
          {
            product: found,
            qty: 1,
            unitPrice: getDefaultUnitPrice(found),
            isCustomPrice: false,
          },
        ];
      });
      setItemSearchInput('');
      setDropdownOpen(false);
      outBarcodeRef.current?.focus();
    },
    [getDefaultUnitPrice],
  );

  const handleHybridItemSubmit = async (rawInput: string) => {
    const trimmed = rawInput.trim();
    if (!trimmed) return;

    // 1. Exact barcode match (instant from cache or 1 read on >300 SKU stores)
    const exact = await findProductByExactBarcode(trimmed);
    if (exact) {
      addProductObjectToCart(exact);
      return;
    }

    // 2. Highlighted autocomplete suggestion when typing name / partial SKU
    if (autocompleteMatches.length > 0) {
      const selected =
        autocompleteMatches[highlightedIdx] || autocompleteMatches[0];
      if (selected) {
        addProductObjectToCart(selected);
        return;
      }
    }

    setFeedback({
      type: 'error',
      message: `Barang atau barcode "${trimmed}" tidak ditemukan di Master Barang.`,
    });
  };

  const updateCartQty = (productId: string, delta: number) => {
    setPackCart((prev) =>
      prev
        .map((item) => {
          if (item.product.id !== productId) return item;
          const next = item.qty + delta;
          if (next <= 0) return null;
          if (next > item.product.stock) return item;
          return { ...item, qty: next };
        })
        .filter((x): x is PackCartItem => x !== null),
    );
  };

  const updateCartUnitPrice = (productId: string, rawVal: string) => {
    if (!isStoreAdmin) return;
    const numeric = Math.max(0, Number(rawVal) || 0);
    setPackCart((prev) =>
      prev.map((item) =>
        item.product.id === productId
          ? { ...item, unitPrice: numeric, isCustomPrice: true }
          : item,
      ),
    );
  };

  const resetCartItemPrice = (productId: string) => {
    if (!isStoreAdmin) return;
    setPackCart((prev) =>
      prev.map((item) =>
        item.product.id === productId
          ? {
              ...item,
              unitPrice: getDefaultUnitPrice(item.product),
              isCustomPrice: false,
            }
          : item,
      ),
    );
  };

  const handleConfirmSale = async () => {
    if (!userProfile || !storeId) return;
    if (normalizedResi.length < 4) {
      setFeedback({
        type: 'error',
        message: 'Masukkan atau pindai Nomor Resi minimal 4 karakter.',
      });
      return;
    }
    if (packCart.length === 0) {
      setFeedback({
        type: 'error',
        message: 'Tambahkan minimal 1 barang ke daftar penjualan.',
      });
      return;
    }

    setProcessingSale(true);
    setFeedback(null);

    const isResellerOrder = Boolean(selectedReseller);
    const activeChannelName = selectedReseller
      ? selectedReseller.name
      : 'Toko Utama';

    try {
      const orderRef = storeSalesOrderDocRef(storeId, normalizedResi);
      const dateKey = getLocalDateKey();

      await runTransaction(db, async (transaction) => {
        const orderCheck = await transaction.get(orderRef);
        trackReads(1);
        if (orderCheck.exists()) {
          throw new Error(`Resi ${normalizedResi} sudah tercatat di database.`);
        }

        const productSnaps = [];
        for (const item of packCart) {
          const pRef = storeProductDocRef(storeId, item.product.id);
          const pSnap = await transaction.get(pRef);
          trackReads(1);
          if (!pSnap.exists()) {
            throw new Error(`Produk ${item.product.name} tidak ditemukan.`);
          }
          const latestData = pSnap.data() as Product;
          if (latestData.stock < item.qty) {
            throw new Error(
              `Stok ${latestData.name} tidak mencukupi (tersisa ${latestData.stock}).`,
            );
          }
          productSnaps.push({ pRef, latestData, item });
        }

        const orderItems = [];
        const productSalesPatch: Record<string, Record<string, unknown>> = {};
        let totalQty = 0;
        let totalRevenue = 0;
        let totalCost = 0;

        for (const { pRef, latestData, item } of productSnaps) {
          const nextStock = latestData.stock - item.qty;
          const isLowStock = nextStock <= latestData.minStock;

          transaction.update(pRef, {
            stock: nextStock,
            isLowStock,
            nama_lower: latestData.nama_lower || latestData.name.toLowerCase(),
            updatedAt: serverTimestamp(),
          });

          const effectiveUnitPrice = isStoreAdmin
            ? Math.max(0, Number(item.unitPrice) || 0)
            : isResellerOrder
              ? getEffectiveResellerPrice(latestData)
              : latestData.price;
          const costPriceSnapshot = Math.max(0, Number(latestData.costPrice || 0));
          const subtotalRevenue = effectiveUnitPrice * item.qty;
          const subtotalCost = costPriceSnapshot * item.qty;
          const itemProfit = subtotalRevenue - subtotalCost;

          totalQty += item.qty;
          totalRevenue += subtotalRevenue;
          totalCost += subtotalCost;

          orderItems.push({
            productId: item.product.id,
            productName: latestData.name,
            barcodeCode: latestData.barcodeCode,
            qty: item.qty,
            unitPrice: effectiveUnitPrice,
            costPrice: costPriceSnapshot,
            subtotalRevenue,
            subtotalCost,
            profit: itemProfit,
          });

          productSalesPatch[item.product.id] = {
            name: latestData.name,
            sku: latestData.barcodeCode,
            qty: increment(item.qty),
            revenue: increment(subtotalRevenue),
            profit: increment(itemProfit),
          };

          const movRef = doc(storeMovementsCol(storeId));
          transaction.set(movRef, {
            type: 'out',
            productId: item.product.id,
            barcodeCode: latestData.barcodeCode,
            productName: latestData.name,
            typeSummary: formatProductTypeSummary(latestData),
            qty: item.qty,
            inQty: 0,
            unitPrice: effectiveUnitPrice,
            totalAmount: subtotalRevenue,
            shopeeResi: normalizedResi,
            orderSource: isResellerOrder ? 'reseller' : 'main',
            ...(selectedReseller
              ? {
                  resellerId: selectedReseller.id,
                  resellerName: selectedReseller.name,
                }
              : {}),
            dateKey,
            operatorUid: userProfile.uid,
            operatorName: userProfile.displayName,
            createdAt: serverTimestamp(),
          });
        }

        const totalProfit = totalRevenue - totalCost;

        transaction.set(orderRef, {
          resiNumber: normalizedResi,
          items: orderItems,
          totalQty,
          totalRevenue,
          totalCost,
          totalProfit,
          orderSource: isResellerOrder ? 'reseller' : 'main',
          ...(selectedReseller
            ? {
                resellerId: selectedReseller.id,
                resellerName: selectedReseller.name,
              }
            : {}),
          dateKey,
          packedByUid: userProfile.uid,
          packedByName: userProfile.displayName,
          createdAt: serverTimestamp(),
        });

        const dailySummaryRef = storeDailySummaryDocRef(storeId, dateKey);
        const dailySummaryPayload: Record<string, unknown> = {
          dateKey,
          totalOrders: increment(1),
          totalRevenue: increment(totalRevenue),
          totalCost: increment(totalCost),
          totalProfit: increment(totalProfit),
          totalItemsOut: increment(totalQty),
          productSales: productSalesPatch,
          updatedAt: serverTimestamp(),
        };

        if (selectedReseller) {
          dailySummaryPayload.resellers = {
            [selectedReseller.id]: {
              name: selectedReseller.name,
              orders: increment(1),
              items: increment(totalQty),
              revenue: increment(totalRevenue),
              cost: increment(totalCost),
              profit: increment(totalProfit),
            },
          };
        } else {
          dailySummaryPayload.mainStore = {
            name: 'Toko Utama',
            orders: increment(1),
            items: increment(totalQty),
            revenue: increment(totalRevenue),
            cost: increment(totalCost),
            profit: increment(totalProfit),
          };
        }

        transaction.set(dailySummaryRef, dailySummaryPayload, { merge: true });

        applyMetricsToTransaction(transaction, {
          writes: productSnaps.length * 2 + 2,
          transactionsDelta: productSnaps.length + 1,
        });
      });

      setFeedback({
        type: 'success',
        message: selectedReseller
          ? `Penjualan resi ${normalizedResi} (${activeChannelName}) berhasil disimpan.`
          : `Penjualan resi ${normalizedResi} (${activeChannelName}) berhasil disimpan.`,
      });
      setResiInput('');
      setResiAlreadyUsed(false);
      setPackCart([]);
      setSelectedOrderSource('main');
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes('permission') || msg.includes('PERMISSION_DENIED')) {
        handleFirestoreError(
          error,
          OperationType.WRITE,
          `stores/${storeId}/salesOrders/${normalizedResi}`,
        );
      }
      setFeedback({ type: 'error', message: msg });
    } finally {
      setProcessingSale(false);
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
          storeSalesOrdersCol(storeId),
          where('dateKey', '>=', range.startDate),
          where('dateKey', '<=', range.endDate),
          orderBy('dateKey', 'desc'),
          limit(30),
        ),
      );
      trackReads(Math.max(1, snap.docs.length));
      const items = snap.docs
        .map((d) => ({ id: d.id, ...d.data() }) as SalesOrder)
        .sort((a, b) => (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0));
      setSalesHistory(items);
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, `stores/${storeId}/salesOrders`);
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
      const res = await voidSalesOrder({
        storeId,
        resiNumber: voidTarget.resiNumber,
      });
      setFeedback({
        type: 'success',
        message: `Resi ${res.resiNumber} berhasil dibatalkan (Void). ${res.restoredUnits} unit stok dikembalikan & rekap harian dikoreksi.`,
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

  const totalCartUnits = packCart.reduce((sum, i) => sum + i.qty, 0);
  const cartTotalRevenue = packCart.reduce(
    (sum, i) => sum + i.unitPrice * i.qty,
    0,
  );
  const cartTotalCost = packCart.reduce(
    (sum, i) => sum + Number(i.product.costPrice || 0) * i.qty,
    0,
  );
  const cartTotalProfit = cartTotalRevenue - cartTotalCost;

  return (
    <div className="space-y-5">
      {/* Sub-tab Switcher */}
      <div className="bg-white border border-slate-200 rounded-xl p-2 inline-flex flex-wrap gap-1 w-full sm:w-auto">
        <button
          type="button"
          onClick={() => {
            setSubTab('entry');
            setFeedback(null);
          }}
          className={`flex-1 sm:flex-none inline-flex items-center justify-center gap-2 px-4 py-2 text-sm font-semibold rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
            subTab === 'entry'
              ? 'bg-orange-600 text-white'
              : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
          }`}
        >
          <ShoppingCart className="w-4 h-4" />
          Input Penjualan &amp; Packing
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
          <ArrowUpRight className="w-4 h-4" />
          Riwayat Penjualan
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

      {subTab === 'entry' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Left Panel: Channel, Resi, Hybrid Barcode + Autocomplete */}
          <div className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-5 space-y-5">
            {/* Order Source Selector */}
            <div>
              <div className="flex items-center justify-between gap-2 mb-1.5">
                <label className="block text-xs font-semibold text-slate-700">
                  Sumber Order / Toko Channel
                </label>
                <button
                  type="button"
                  disabled={loadingResellers}
                  onClick={() => void loadActiveResellers(true)}
                  className="text-[11px] font-semibold text-orange-600 hover:text-orange-700 disabled:opacity-50 cursor-pointer"
                >
                  {loadingResellers ? 'Memuat...' : 'Muat Ulang Channel'}
                </button>
              </div>
              <select
                value={selectedOrderSource}
                onChange={(e) => handleOrderSourceChange(e.target.value)}
                aria-label="Pilih sumber order atau toko channel"
                className="w-full px-3.5 py-2.5 text-sm font-medium bg-slate-50 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500 focus:bg-white"
              >
                <option value="main">Toko Utama (Harga Umum)</option>
                {activeResellers.map((r) => (
                  <option key={r.id} value={r.id}>
                    Channel / Reseller: {r.name}
                  </option>
                ))}
              </select>
              {selectedReseller && (
                <p className="mt-1 text-[11px] font-medium text-orange-700">
                  {isStoreAdmin
                    ? `Channel "${selectedReseller.name}" aktif — harga default otomatis memakai Harga Reseller/Channel dan dapat diedit manual per item.`
                    : `Sumber Order: ${selectedReseller.name}.`}
                </p>
              )}
            </div>

            {/* Step 1: Nomor Resi */}
            <div className="pt-4 border-t border-slate-200">
              <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                1. Scan atau Masukkan Nomor Resi
              </label>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={resiInput}
                  onChange={(e) => {
                    setResiInput(e.target.value);
                    setResiAlreadyUsed(false);
                  }}
                  onBlur={() => void checkResiAvailability(resiInput)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void checkResiAvailability(resiInput);
                      outBarcodeRef.current?.focus();
                    }
                  }}
                  placeholder="Contoh: SPXID04918273612A"
                  className="flex-1 px-3.5 py-2.5 text-sm font-mono font-semibold uppercase tracking-wide bg-slate-50 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500 focus:bg-white"
                />
                <button
                  type="button"
                  onClick={() => setCameraTarget('resi')}
                  className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 shrink-0 cursor-pointer"
                >
                  <Camera className="w-4 h-4 text-orange-600" />
                  <span className="hidden sm:inline">Scan</span>
                </button>
              </div>
              {resiAlreadyUsed && (
                <p className="mt-1.5 text-xs font-semibold text-red-600">
                  Peringatan: Nomor resi {normalizedResi} sudah pernah dipacking sebelumnya!
                </p>
              )}
            </div>

            {/* Step 2: Hybrid Barcode + Autocomplete Manual Input */}
            <div ref={autocompleteBoxRef} className="pt-4 border-t border-slate-200 relative">
              <div className="flex items-center justify-between gap-2 mb-1.5">
                <label className="block text-xs font-semibold text-slate-700">
                  2. Input Barang Keluar Hybrid (Barcode Scanner atau Ketik Nama/SKU)
                </label>
                <span className="text-[11px] font-medium text-emerald-700">
                  Autocomplete Instan (0 Read)
                </span>
              </div>

              <div className="flex gap-2">
                <div className="relative flex-1">
                  <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    ref={outBarcodeRef}
                    type="text"
                    value={itemSearchInput}
                    onFocus={() => setDropdownOpen(true)}
                    onChange={(e) => {
                      setItemSearchInput(e.target.value);
                      setDropdownOpen(true);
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
                        void handleHybridItemSubmit(itemSearchInput);
                      }
                    }}
                    placeholder="Tembak barcode atau ketik nama barang / kode SKU..."
                    className="w-full pl-9 pr-8 py-2.5 text-sm font-medium bg-slate-50 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500 focus:bg-white"
                  />
                  {itemSearchInput && (
                    <button
                      type="button"
                      onClick={() => {
                        setItemSearchInput('');
                        setDropdownOpen(true);
                        outBarcodeRef.current?.focus();
                      }}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 cursor-pointer"
                      aria-label="Hapus kata kunci"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => void handleHybridItemSubmit(itemSearchInput)}
                  className="px-4 py-2.5 text-sm font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 shrink-0 cursor-pointer"
                >
                  Tambah
                </button>
                <button
                  type="button"
                  onClick={() => setCameraTarget('item')}
                  className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 shrink-0 cursor-pointer"
                >
                  <Camera className="w-4 h-4 text-orange-600" />
                  <span className="hidden sm:inline">Scan</span>
                </button>
              </div>

              {/* Autocomplete Dropdown */}
              {dropdownOpen && (
                <div className="mt-2 border border-slate-200 rounded-xl bg-white shadow-lg max-h-64 overflow-y-auto divide-y divide-slate-100">
                  {loadingCatalog && cachedProducts.length === 0 ? (
                    <div className="p-4 text-center text-xs text-slate-500">
                      Memuat katalog sesi...
                    </div>
                  ) : autocompleteMatches.length === 0 ? (
                    <div className="p-4 text-center text-xs text-slate-500">
                      Tidak ditemukan barang untuk &ldquo;{itemSearchInput}&rdquo;.
                    </div>
                  ) : (
                    autocompleteMatches.map((p, idx) => {
                      const isEmpty = p.stock <= 0;
                      const isHighlighted = idx === highlightedIdx;
                      return (
                        <button
                          key={p.id}
                          type="button"
                          disabled={isEmpty}
                          onMouseEnter={() => setHighlightedIdx(idx)}
                          onClick={() => addProductObjectToCart(p)}
                          className={`w-full px-3.5 py-2.5 flex items-center justify-between gap-3 text-left transition-colors disabled:opacity-45 cursor-pointer ${
                            isHighlighted ? 'bg-orange-50' : 'hover:bg-slate-50'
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
                            <p
                              className={`text-xs font-mono font-semibold tabular-nums ${
                                isEmpty ? 'text-red-600' : 'text-slate-700'
                              }`}
                            >
                              Stok: {p.stock}
                            </p>
                            {isStoreAdmin && (
                              <p className="text-[11px] font-mono text-slate-500 tabular-nums">
                                {formatRupiah(getDefaultUnitPrice(p))}
                              </p>
                            )}
                          </div>
                        </button>
                      );
                    })
                  )}
                </div>
              )}

              <p className="mt-2 text-[11px] text-slate-500">
                Tips: Gunakan tombol panah Atas/Bawah + Enter untuk memilih cepat dari saran, atau tembak langsung dengan scanner USB/kamera.
              </p>
            </div>
          </div>

          {/* Right Panel: Cart & Manual Price Override (Admin Only) */}
          <div className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-5 flex flex-col justify-between">
            <div>
              <div className="flex items-center justify-between border-b border-slate-200 pb-3">
                <div>
                  <h3 className="text-base font-semibold text-slate-900">
                    Daftar Packing Penjualan
                  </h3>
                  <p className="text-xs font-mono text-slate-500 mt-0.5">
                    Resi: {normalizedResi || 'Belum diisi'}
                  </p>
                  <p className="text-xs text-slate-600 mt-0.5">
                    Channel:{' '}
                    <span className="font-semibold text-slate-800">
                      {selectedReseller ? selectedReseller.name : 'Toko Utama'}
                    </span>
                  </p>
                </div>
                <PackageCheck className="w-5 h-5 text-orange-600" />
              </div>

              {packCart.length === 0 ? (
                <div className="py-10 text-center text-xs text-slate-500">
                  Belum ada barang yang ditambahkan ke paket ini.
                </div>
              ) : (
                <div className="divide-y divide-slate-100 my-2 max-h-96 overflow-y-auto">
                  {packCart.map((item) => {
                    const hpp = Number(item.product.costPrice || 0);
                    const subRev = item.unitPrice * item.qty;
                    const subMargin = (item.unitPrice - hpp) * item.qty;
                    return (
                      <div key={item.product.id} className="py-3 space-y-2">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="text-sm font-semibold text-slate-900 truncate">
                              {item.product.name}
                            </p>
                            <p className="text-xs text-slate-500 truncate">
                              <span className="font-mono">{item.product.barcodeCode}</span> ·{' '}
                              {item.product.baseType}
                            </p>
                          </div>

                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              onClick={() => updateCartQty(item.product.id, -1)}
                              className="w-8 h-8 flex items-center justify-center border border-slate-200 rounded-lg hover:bg-slate-100 cursor-pointer"
                            >
                              <Minus className="w-3.5 h-3.5" />
                            </button>
                            <span className="w-8 text-center font-mono text-sm font-bold tabular-nums">
                              {item.qty}
                            </span>
                            <button
                              type="button"
                              onClick={() => updateCartQty(item.product.id, 1)}
                              className="w-8 h-8 flex items-center justify-center border border-slate-200 rounded-lg hover:bg-slate-100 cursor-pointer"
                            >
                              <Plus className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                setPackCart((prev) =>
                                  prev.filter((i) => i.product.id !== item.product.id),
                                )
                              }
                              className="p-2 text-slate-400 hover:text-red-600 cursor-pointer"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          </div>
                        </div>

                        {isStoreAdmin && (
                          <div className="flex flex-wrap items-center justify-between gap-2 pl-2 border-l-2 border-slate-200">
                            <div className="flex items-center gap-2">
                              <label className="text-[11px] font-medium text-slate-500">
                                Harga Jual:
                              </label>
                              <input
                                type="number"
                                min="0"
                                value={item.unitPrice}
                                onChange={(e) =>
                                  updateCartUnitPrice(item.product.id, e.target.value)
                                }
                                aria-label={`Harga satuan ${item.product.name}`}
                                className="w-28 px-2 py-1 text-xs font-mono font-semibold text-slate-900 bg-slate-50 border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-orange-500 focus:bg-white tabular-nums"
                              />
                              {item.isCustomPrice && (
                                <button
                                  type="button"
                                  onClick={() => resetCartItemPrice(item.product.id)}
                                  className="text-[11px] font-semibold text-orange-600 hover:text-orange-700 cursor-pointer"
                                >
                                  Reset
                                </button>
                              )}
                            </div>
                            <div className="text-right">
                              <p className="text-xs font-mono font-semibold text-slate-800 tabular-nums">
                                {formatRupiah(subRev)}
                              </p>
                              <p
                                className={`text-[11px] font-mono tabular-nums ${
                                  subMargin >= 0 ? 'text-emerald-700' : 'text-red-600'
                                }`}
                              >
                                Margin: {formatRupiah(subMargin)}
                              </p>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="pt-4 border-t border-slate-200 space-y-2.5 mt-4">
              {isStoreAdmin ? (
                <>
                  <div className="flex items-center justify-between text-xs text-slate-500">
                    <span>Total HPP Modal ({totalCartUnits} unit)</span>
                    <span className="font-mono tabular-nums">
                      {formatRupiah(cartTotalCost)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between text-sm">
                    <span className="text-slate-700 font-medium">
                      {selectedReseller
                        ? `Total Tagihan (${selectedReseller.name})`
                        : 'Total Omzet Paket'}
                    </span>
                    <span className="font-mono font-bold text-slate-900 tabular-nums">
                      {formatRupiah(cartTotalRevenue)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between text-xs pt-1 border-t border-slate-100">
                    <span className="font-semibold text-slate-600">
                      Estimasi Margin / Profit
                    </span>
                    <span
                      className={`font-mono font-bold tabular-nums ${
                        cartTotalProfit >= 0 ? 'text-emerald-700' : 'text-red-600'
                      }`}
                    >
                      {formatRupiah(cartTotalProfit)}
                    </span>
                  </div>
                </>
              ) : (
                <div className="flex items-center justify-between text-sm">
                  <span className="text-slate-600">Total Unit Dikemas</span>
                  <span className="font-mono font-bold text-slate-900 tabular-nums">
                    {totalCartUnits} unit
                  </span>
                </div>
              )}

              <button
                type="button"
                disabled={
                  processingSale ||
                  resiAlreadyUsed ||
                  normalizedResi.length < 4 ||
                  packCart.length === 0
                }
                onClick={() => void handleConfirmSale()}
                className="w-full py-3 px-4 text-sm font-semibold text-white bg-orange-600 rounded-lg hover:bg-orange-700 disabled:opacity-50 transition-colors cursor-pointer"
              >
                {processingSale
                  ? 'Menyimpan Penjualan...'
                  : 'Simpan Penjualan & Kurangi Stok'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Outbound Sales History */}
      {subTab === 'history' && (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h3 className="text-base font-semibold text-slate-900">
                Riwayat Penjualan &amp; Packing Resi (Maks 30 Terbaru)
              </h3>
              <p className="text-xs text-slate-500">
                {historyPeriodMode === 'today'
                  ? `Menampilkan transaksi penjualan hari ini (${todayKey})`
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
              Memuat riwayat penjualan...
            </div>
          ) : salesHistory.length === 0 ? (
            <div className="p-8 text-center text-sm text-slate-500">
              Belum ada resi penjualan pada periode ini.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-600">
                    <th className="py-2.5 px-4">Tanggal</th>
                    <th className="py-2.5 px-4">Nomor Resi</th>
                    <th className="py-2.5 px-4">Channel</th>
                    <th className="py-2.5 px-4">Rincian Barang</th>
                    <th className="py-2.5 px-4 text-right">Qty</th>
                    {isStoreAdmin && <th className="py-2.5 px-4 text-right">Omzet &amp; Profit</th>}
                    <th className="py-2.5 px-4">Operator</th>
                    {isStoreAdmin && <th className="py-2.5 px-4 text-right">Aksi</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-sm">
                  {salesHistory.map((order) => {
                    const orderProfit =
                      order.totalProfit !== undefined
                        ? order.totalProfit
                        : order.totalCost !== undefined
                          ? order.totalRevenue - order.totalCost
                          : null;
                    return (
                      <tr key={order.id}>
                        <td className="py-2.5 px-4 font-mono text-xs text-slate-600 whitespace-nowrap">
                          {order.dateKey}
                        </td>
                        <td className="py-2.5 px-4 font-mono font-semibold text-slate-900 whitespace-nowrap">
                          {order.resiNumber}
                        </td>
                        <td className="py-2.5 px-4 text-xs whitespace-nowrap">
                          {order.orderSource === 'reseller' ? (
                            <span className="font-semibold text-orange-700">
                              {order.resellerName || 'Reseller'}
                            </span>
                          ) : (
                            <span className="text-slate-600">Toko Utama</span>
                          )}
                        </td>
                        <td className="py-2.5 px-4 text-xs text-slate-700">
                          {order.items
                            .map((i) => `${i.productName} (${i.qty}x)`)
                            .join(' · ')}
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono font-bold tabular-nums">
                          {order.totalQty}
                        </td>
                        {isStoreAdmin && (
                          <td className="py-2.5 px-4 text-right whitespace-nowrap">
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
                        )}
                        <td className="py-2.5 px-4 text-xs text-slate-600 whitespace-nowrap">
                          {order.packedByName}
                        </td>
                        {isStoreAdmin && (
                          <td className="py-2.5 px-4 text-right whitespace-nowrap">
                            <button
                              type="button"
                              onClick={() => setVoidTarget(order)}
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
        isOpen={cameraTarget !== null}
        title={
          cameraTarget === 'resi' ? 'Pindai Nomor Resi' : 'Pindai Barcode Barang'
        }
        subtitle="Gunakan kamera perangkat untuk scan cepat"
        onDetected={(decoded) => {
          const target = cameraTarget;
          setCameraTarget(null);
          if (target === 'resi') {
            setResiInput(decoded);
            void checkResiAvailability(decoded);
          } else if (target === 'item') {
            void handleHybridItemSubmit(decoded);
          }
        }}
        onClose={() => setCameraTarget(null)}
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
                  Batalkan Resi Salah Scan (Void)?
                </h3>
                <p className="text-xs text-slate-600 mt-1">
                  Resi{' '}
                  <span className="font-mono font-bold text-slate-900">
                    {voidTarget.resiNumber}
                  </span>{' '}
                  ({voidTarget.totalQty} unit, {formatRupiah(voidTarget.totalRevenue)}) akan dihapus. Stok fisik seluruh barang dikembalikan dan rekap harian {voidTarget.dateKey} otomatis dikoreksi.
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
