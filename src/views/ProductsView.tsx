import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  db,
  doc,
  type DocumentData,
  getCountFromServer,
  getDoc,
  getDocs,
  handleFirestoreError,
  increment,
  limit,
  orderBy,
  query,
  type QueryConstraint,
  type QueryDocumentSnapshot,
  runTransaction,
  serverTimestamp,
  startAfter,
  where,
  writeBatch,
} from '../lib/db';
import {
  ChevronLeft,
  ChevronRight,
  Edit2,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { Barcode1D } from '../components/Barcode1D';
import { useAuth } from '../context/AuthContext';
import { subscribeStoreProducts } from '../lib/masterDataCache';
import {
  applyMetricsToBatch,
  applyMetricsToTransaction,
  flushPendingReads,
  trackReads,
} from '../lib/quotaTracker';
import {
  storeCountersDocRef,
  storeProductDocRef,
  storeProductsCol,
} from '../lib/storeRefs';
import {
  buildBarcodePrefix,
  formatProductTypeSummary,
  formatRupiah,
  formatSequentialBarcode,
  generateProductBarcodeCode,
  generateProductKeywords,
} from '../lib/utils';
import { OperationType, type Product, type ProductSpec } from '../types';

const PAGE_SIZE = 25;

interface ProductsViewProps {
  onManageDebt?: (product: Product) => void;
}

export function ProductsView({ onManageDebt }: ProductsViewProps = {}) {
  const { userProfile } = useAuth();
  const storeId = userProfile?.storeId || '';
  const isStoreAdmin = userProfile?.role === 'admin';

  // Session-shared onSnapshot Cache State
  const [cachedProducts, setCachedProducts] = useState<Product[]>([]);
  const [cacheLoading, setCacheLoading] = useState(true);
  const [catalogReachedLimit, setCatalogReachedLimit] = useState(false);

  // Server Fallback State (only used when catalog >= 300 SKU and active search/filter)
  const [serverProducts, setServerProducts] = useState<Product[] | null>(null);
  const [serverLoading, setServerLoading] = useState(false);
  const [totalSkuCount, setTotalSkuCount] = useState(0);
  const [hasNextPageServer, setHasNextPageServer] = useState(false);
  const [pageCursors, setPageCursors] = useState<
    Array<QueryDocumentSnapshot<DocumentData> | null>
  >([null]);
  const [pageIndex, setPageIndex] = useState(0);

  // Search & Filter States
  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [filterCategory, setFilterCategory] = useState('all');
  const [filterBaseType, setFilterBaseType] = useState('all');
  const [filterStockStatus, setFilterStockStatus] = useState<'all' | 'low' | 'empty'>('all');
  const [filterDebtStatus, setFilterDebtStatus] = useState<'all' | 'debt' | 'paid'>('all');

  // Form Modal State
  const [modalOpen, setModalOpen] = useState(false);
  const [editingProduct, setEditingProduct] = useState<Product | null>(null);
  const [name, setName] = useState('');
  const [category, setCategory] = useState('');
  const [baseType, setBaseType] = useState('');
  const [customSpecs, setCustomSpecs] = useState<ProductSpec[]>([
    { key: 'Ukuran', value: '' },
  ]);
  const [barcodeCode, setBarcodeCode] = useState('');
  const [useAtomicBarcode, setUseAtomicBarcode] = useState(true);
  const [stock, setStock] = useState('0');
  const [minStock, setMinStock] = useState('5');
  const [costPrice, setCostPrice] = useState('0');
  const [price, setPrice] = useState('0');
  const [resellerPrice, setResellerPrice] = useState('');
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const patchedLegacyRef = useRef<string>('');

  useEffect(() => {
    if (!storeId) {
      setCachedProducts([]);
      setCacheLoading(false);
      return;
    }
    return subscribeStoreProducts(
      storeId,
      (list, isLoading, reachedLimit) => {
        setCachedProducts(list);
        setCacheLoading(isLoading);
        setCatalogReachedLimit(reachedLimit);
        if (!reachedLimit) {
          setTotalSkuCount(list.length);
        }
      },
      (error) => {
        handleFirestoreError(error, OperationType.LIST, `stores/${storeId}/products`);
      },
    );
  }, [storeId]);

  // One-time lightweight check per session to ensure legacy docs have nama_lower, keywords & isLowStock (0 extra reads on small/medium stores)
  useEffect(() => {
    if (!storeId || cacheLoading || patchedLegacyRef.current === storeId) return;
    const sessionKey = `gudangin_idx_checked_${storeId}`;
    try {
      if (window.sessionStorage.getItem(sessionKey) === '1') {
        patchedLegacyRef.current = storeId;
        return;
      }
    } catch {
      // Ignore storage errors
    }

    patchedLegacyRef.current = storeId;
    const runOneTimeCheck = async () => {
      try {
        if (catalogReachedLimit) {
          const totalSnap = await getCountFromServer(storeProductsCol(storeId));
          trackReads(1);
          setTotalSkuCount(totalSnap.data().count || cachedProducts.length);
        }

        const unindexed = cachedProducts.filter(
          (data) =>
            !data.nama_lower ||
            data.isLowStock === undefined ||
            !Array.isArray(data.keywords) ||
            data.keywords.length === 0,
        );
        if (unindexed.length > 0) {
          const batch = writeBatch(db);
          let patched = 0;
          for (const data of unindexed.slice(0, 50)) {
            const expectedLower = (data.name || '').trim().toLowerCase();
            const expectedLow = (data.stock ?? 0) <= (data.minStock ?? 0);
            const expectedKeywords = generateProductKeywords(
              data.name || 'produk',
              data.category || 'umum',
              data.baseType || 'standar',
              data.customSpecs || [],
            );
            batch.update(storeProductDocRef(storeId, data.id), {
              nama_lower: expectedLower || 'produk',
              keywords: expectedKeywords,
              isLowStock: expectedLow,
              updatedAt: serverTimestamp(),
            });
            patched += 1;
          }
          if (patched > 0) {
            applyMetricsToBatch(batch, { writes: patched });
            await batch.commit();
          }
        }
        try {
          window.sessionStorage.setItem(sessionKey, '1');
        } catch {
          // Ignore storage errors
        }
      } catch {
        // Non-fatal
      }
    };
    void runOneTimeCheck();
  }, [storeId, cacheLoading, catalogReachedLimit, cachedProducts]);

  const hasActiveServerFilter =
    Boolean(appliedSearch.trim()) ||
    filterCategory !== 'all' ||
    filterBaseType !== 'all' ||
    filterStockStatus !== 'all' ||
    (isStoreAdmin && filterDebtStatus === 'debt');

  const useServerQuery = catalogReachedLimit && hasActiveServerFilter;
  const fetchServerProductsPage = useCallback(
    async (
      targetIndex: number,
      cursor: QueryDocumentSnapshot<DocumentData> | null,
      options?: { manualRefresh?: boolean },
    ) => {
      if (!userProfile || !storeId) return;
      if (options?.manualRefresh) {
        await flushPendingReads(true);
      }
      setServerLoading(true);
      try {
        const productsCol = storeProductsCol(storeId);
        const trimmedSearch = appliedSearch.trim();
        const lowerSearch = trimmedSearch.toLowerCase();
        const upperCodeSearch = trimmedSearch.toUpperCase();

        // Exact barcode lookup shortcut (max 1 read) when user searches a code
        if (trimmedSearch && /^[A-Z0-9_-]{4,}$/i.test(trimmedSearch) && targetIndex === 0) {
          const exactSnap = await getDocs(
            query(productsCol, where('barcodeCode', '==', upperCodeSearch), limit(1)),
          );
          trackReads(Math.max(1, exactSnap.docs.length));
          if (!exactSnap.empty) {
            const exactItems = exactSnap.docs.map(
              (d) => ({ id: d.id, ...d.data() }) as Product,
            );
            setServerProducts(exactItems);
            setHasNextPageServer(false);
            return;
          }
        }

        const constraints: QueryConstraint[] = [];
        const searchTokens = lowerSearch.match(/[a-z0-9]+/g) || [];
        const primaryToken =
          searchTokens.length > 0
            ? searchTokens.reduce((a, b) => (b.length > a.length ? b : a), '')
            : '';

        if (primaryToken) {
          // Middle-word search via single-field array-contains index (zero composite index)
          constraints.push(where('keywords', 'array-contains', primaryToken));
        } else if (isStoreAdmin && filterDebtStatus === 'debt') {
          constraints.push(where('debtStockQty', '>', 0));
          constraints.push(orderBy('debtStockQty', 'desc'));
        } else if (filterStockStatus === 'low') {
          constraints.push(where('isLowStock', '==', true));
        } else if (filterStockStatus === 'empty') {
          constraints.push(where('stock', '==', 0));
        } else if (filterCategory !== 'all') {
          constraints.push(where('category', '==', filterCategory));
        } else if (filterBaseType !== 'all') {
          constraints.push(where('baseType', '==', filterBaseType));
        } else {
          constraints.push(orderBy('nama_lower'));
        }

        if (cursor) {
          constraints.push(startAfter(cursor));
        }
        constraints.push(limit(PAGE_SIZE + 1));

        const snap = await getDocs(query(productsCol, ...constraints));
        trackReads(Math.max(1, snap.docs.length));

        const hasMore = snap.docs.length > PAGE_SIZE;
        const pageDocs = hasMore ? snap.docs.slice(0, PAGE_SIZE) : snap.docs;
        const loadedItems = pageDocs.map(
          (d) => ({ id: d.id, ...d.data() }) as Product,
        );
        if (primaryToken) {
          loadedItems.sort((a, b) => a.name.localeCompare(b.name, 'id'));
        }

        setServerProducts(loadedItems);
        setHasNextPageServer(hasMore);

        if (hasMore && pageDocs.length > 0) {
          const lastSnap = pageDocs[pageDocs.length - 1];
          setPageCursors((prev) => {
            const next = [...prev];
            next[targetIndex + 1] = lastSnap;
            return next;
          });
        }
      } catch (error) {
        handleFirestoreError(error, OperationType.LIST, `stores/${storeId}/products`);
      } finally {
        setServerLoading(false);
      }
    },
    [
      userProfile,
      storeId,
      isStoreAdmin,
      appliedSearch,
      filterDebtStatus,
      filterStockStatus,
      filterCategory,
      filterBaseType,
    ],
  );

  useEffect(() => {
    if (!useServerQuery) {
      setServerProducts(null);
      setHasNextPageServer(false);
      return;
    }
    void fetchServerProductsPage(0, null);
  }, [useServerQuery, fetchServerProductsPage]);

  const handleApplySearch = (e?: React.FormEvent) => {
    e?.preventDefault();
    setPageIndex(0);
    setPageCursors([null]);
    setAppliedSearch(searchInput);
  };

  const handleResetFilters = () => {
    setSearchInput('');
    setAppliedSearch('');
    setFilterCategory('all');
    setFilterBaseType('all');
    setFilterStockStatus('all');
    setFilterDebtStatus('all');
    setPageIndex(0);
    setPageCursors([null]);
  };

  // Extract distinct filter options from session cache (0 extra reads)
  const filterOptions = useMemo(() => {
    const source = cachedProducts.length > 0 ? cachedProducts : serverProducts || [];
    const categories = Array.from(new Set(source.map((p) => p.category))).sort();
    const baseTypes = Array.from(new Set(source.map((p) => p.baseType))).sort();
    return { categories, baseTypes };
  }, [cachedProducts, serverProducts]);

  const matchesProductFilters = useCallback(
    (p: Product) => {
      const trimmed = appliedSearch.trim();
      if (trimmed) {
        const lower = trimmed.toLowerCase();
        const tokens = lower.match(/[a-z0-9]+/g) || [];
        const kw = Array.isArray(p.keywords) ? p.keywords : [];
        const haystack = `${p.name} ${p.category} ${p.baseType} ${p.barcodeCode}`.toLowerCase();
        if (tokens.length > 0) {
          const allMatch = tokens.every(
            (tok) => kw.includes(tok) || haystack.includes(tok),
          );
          if (!allMatch) return false;
        } else if (!haystack.includes(lower)) {
          return false;
        }
      }
      if (filterCategory !== 'all' && p.category !== filterCategory) return false;
      if (filterBaseType !== 'all' && p.baseType !== filterBaseType) return false;
      if (filterStockStatus === 'low' && p.stock > p.minStock) return false;
      if (filterStockStatus === 'empty' && p.stock !== 0) return false;
      if (isStoreAdmin && filterDebtStatus === 'debt' && (p.debtStockQty || 0) <= 0) return false;
      if (isStoreAdmin && filterDebtStatus === 'paid' && (p.debtStockQty || 0) > 0) return false;
      return true;
    },
    [
      appliedSearch,
      filterCategory,
      filterBaseType,
      filterStockStatus,
      isStoreAdmin,
      filterDebtStatus,
    ],
  );

  const filteredLocalProducts = useMemo(() => {
    if (useServerQuery) return [];
    return cachedProducts.filter(matchesProductFilters);
  }, [useServerQuery, cachedProducts, matchesProductFilters]);

  const visibleProducts = useMemo(() => {
    if (useServerQuery) {
      return (serverProducts || []).filter(matchesProductFilters);
    }
    const start = pageIndex * PAGE_SIZE;
    return filteredLocalProducts.slice(start, start + PAGE_SIZE);
  }, [useServerQuery, serverProducts, filteredLocalProducts, pageIndex, matchesProductFilters]);

  const loading = useServerQuery ? serverLoading : cacheLoading;
  const hasNextPage = useServerQuery
    ? hasNextPageServer
    : (pageIndex + 1) * PAGE_SIZE < filteredLocalProducts.length;


  const openCreateModal = () => {
    setEditingProduct(null);
    setName('');
    setCategory('Sparepart Motor');
    setBaseType('');
    setCustomSpecs([{ key: 'Ukuran / Varian', value: '' }]);
    setBarcodeCode('');
    setUseAtomicBarcode(true);
    setStock('10');
    setMinStock('5');
    setCostPrice('0');
    setPrice('0');
    setResellerPrice('');
    setFormError(null);
    setModalOpen(true);
  };

  const openEditModal = (p: Product) => {
    setEditingProduct(p);
    setName(p.name);
    setCategory(p.category);
    setBaseType(p.baseType);
    setCustomSpecs(
      p.customSpecs && p.customSpecs.length > 0
        ? p.customSpecs.map((s) => ({ ...s }))
        : [{ key: 'Ukuran / Varian', value: '' }],
    );
    setBarcodeCode(p.barcodeCode);
    setUseAtomicBarcode(false);
    setStock(String(p.stock));
    setMinStock(String(p.minStock));
    setCostPrice(p.costPrice !== undefined && p.costPrice > 0 ? String(p.costPrice) : '0');
    setPrice(String(p.price));
    setResellerPrice(p.resellerPrice && p.resellerPrice > 0 ? String(p.resellerPrice) : '');
    setFormError(null);
    setModalOpen(true);
  };

  const handleAddSpecRow = () => {
    if (customSpecs.length >= 10) return;
    setCustomSpecs((prev) => [...prev, { key: '', value: '' }]);
  };

  const handleRemoveSpecRow = (index: number) => {
    setCustomSpecs((prev) => prev.filter((_, idx) => idx !== index));
  };

  const handleSpecChange = (index: number, field: 'key' | 'value', val: string) => {
    setCustomSpecs((prev) =>
      prev.map((item, idx) => (idx === index ? { ...item, [field]: val } : item)),
    );
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!userProfile) return;
    setFormError(null);

    const cleanName = name.trim().slice(0, 160);
    const cleanCategory = category.trim().slice(0, 80);
    const cleanBaseType = baseType.trim().slice(0, 80);
    const cleanSpecs = customSpecs
      .map((s) => ({
        key: s.key.trim().slice(0, 40),
        value: s.value.trim().slice(0, 80),
      }))
      .filter((s) => s.key.length > 0 && s.value.length > 0)
      .slice(0, 10);

    const stockNum = Math.max(0, Math.floor(Number(stock) || 0));
    const minStockNum = Math.max(0, Math.floor(Number(minStock) || 0));
    const costPriceNum = isStoreAdmin
      ? Math.max(0, Number(costPrice) || 0)
      : Math.max(0, Number(editingProduct?.costPrice || 0));
    const priceNum = Math.max(0, Number(price) || 0);
    const resellerPriceNum = Math.max(0, Number(resellerPrice) || 0);

    if (!cleanName || !cleanCategory || !cleanBaseType) {
      setFormError('Nama barang, kategori, dan type utama wajib diisi.');
      return;
    }

    const manualBarcode = barcodeCode
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9_-]/g, '-');
    const keywords = generateProductKeywords(
      cleanName,
      cleanCategory,
      cleanBaseType,
      cleanSpecs,
    );

    if (!userProfile || !storeId) return;
    setSaving(true);
    try {
      if (editingProduct) {
        const finalBarcode =
          manualBarcode || generateProductBarcodeCode(cleanName, cleanBaseType);
        const batch = writeBatch(db);
        const ref = storeProductDocRef(storeId, editingProduct.id);
        batch.update(ref, {
          barcodeCode: finalBarcode,
          name: cleanName,
          nama_lower: cleanName.toLowerCase(),
          keywords,
          category: cleanCategory,
          baseType: cleanBaseType,
          customSpecs: cleanSpecs,
          stock: stockNum,
          minStock: minStockNum,
          isLowStock: stockNum <= minStockNum,
          ...(isStoreAdmin ? { costPrice: costPriceNum } : {}),
          price: priceNum,
          resellerPrice: resellerPriceNum,
          updatedAt: serverTimestamp(),
        });
        applyMetricsToBatch(batch, { writes: 1 });
        await batch.commit();
      } else if (useAtomicBarcode || !manualBarcode) {
        const prefix = buildBarcodePrefix(cleanName, cleanBaseType);
        const countersRef = storeCountersDocRef(storeId);
        const newProductRef = doc(storeProductsCol(storeId));

        await runTransaction(db, async (transaction) => {
          const countersSnap = await transaction.get(countersRef);
          trackReads(1);
          const existingMap = countersSnap.exists()
            ? (countersSnap.data()?.barcodeSeq as Record<string, number> | undefined)
            : undefined;
          const currentSeq = Number(existingMap?.[prefix] || 0);
          const nextSeq = currentSeq + 1;
          const atomicBarcode = formatSequentialBarcode(prefix, nextSeq);

          transaction.set(
            countersRef,
            {
              barcodeSeq: {
                ...(existingMap || {}),
                [prefix]: increment(1),
              },
              updatedByUid: userProfile.uid,
              updatedAt: serverTimestamp(),
            },
            { merge: true },
          );

          transaction.set(newProductRef, {
            barcodeCode: atomicBarcode,
            name: cleanName,
            nama_lower: cleanName.toLowerCase(),
            keywords,
            category: cleanCategory,
            baseType: cleanBaseType,
            customSpecs: cleanSpecs,
            stock: stockNum,
            minStock: minStockNum,
            isLowStock: stockNum <= minStockNum,
            debtStockQty: 0,
            ...(isStoreAdmin ? { costPrice: costPriceNum } : {}),
            price: priceNum,
            resellerPrice: resellerPriceNum,
            createdByUid: userProfile.uid,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });

          applyMetricsToTransaction(transaction, { writes: 2, productsDelta: 1 });
        });
      } else {
        const batch = writeBatch(db);
        const ref = doc(storeProductsCol(storeId));
        batch.set(ref, {
          barcodeCode: manualBarcode,
          name: cleanName,
          nama_lower: cleanName.toLowerCase(),
          keywords,
          category: cleanCategory,
          baseType: cleanBaseType,
          customSpecs: cleanSpecs,
          stock: stockNum,
          minStock: minStockNum,
          isLowStock: stockNum <= minStockNum,
          debtStockQty: 0,
          ...(isStoreAdmin ? { costPrice: costPriceNum } : {}),
          price: priceNum,
          resellerPrice: resellerPriceNum,
          createdByUid: userProfile.uid,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        applyMetricsToBatch(batch, { writes: 1, productsDelta: 1 });
        await batch.commit();
      }
      setModalOpen(false);
      if (useServerQuery) {
        await fetchServerProductsPage(pageIndex, pageCursors[pageIndex] || null);
      }
    } catch (error) {
      handleFirestoreError(
        error,
        editingProduct ? OperationType.UPDATE : OperationType.CREATE,
        editingProduct ? `stores/${storeId}/products/${editingProduct.id}` : `stores/${storeId}/products`,
      );
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id: string) => {
    if (!storeId) return;
    try {
      const storageSnap = await getDoc(doc(db, 'system_metrics', 'storage_summary'));
      trackReads(1);
      const existingProdDocs = storageSnap.exists()
        ? Number((storageSnap.data() as { total_docs_produk?: number }).total_docs_produk || 0)
        : 0;

      const batch = writeBatch(db);
      batch.delete(storeProductDocRef(storeId, id));
      applyMetricsToBatch(batch, {
        deletes: 1,
        productsDelta: existingProdDocs > 0 ? -1 : 0,
      });
      await batch.commit();
      setConfirmDeleteId(null);
      setPageIndex(0);
      if (useServerQuery) {
        await fetchServerProductsPage(0, null);
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, `stores/${storeId}/products/${id}`);
    }
  };

  const handleNextPage = () => {
    if (!hasNextPage) return;
    const nextIdx = pageIndex + 1;
    const cursor = pageCursors[nextIdx] || null;
    setPageIndex(nextIdx);
    if (useServerQuery) {
      void fetchServerProductsPage(nextIdx, cursor);
    }
  };

  const handlePrevPage = () => {
    if (pageIndex === 0) return;
    const prevIdx = pageIndex - 1;
    const cursor = pageCursors[prevIdx] || null;
    setPageIndex(prevIdx);
    if (useServerQuery) {
      void fetchServerProductsPage(prevIdx, cursor);
    }
  };

  return (
    <div className="space-y-5">
      {/* Toolbar & Server-Side Prefix Search + Filters */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
        <form
          onSubmit={handleApplySearch}
          className="flex flex-col sm:flex-row sm:items-center justify-between gap-3"
        >
          <div className="relative flex-1 flex gap-2">
            <div className="relative flex-1">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="Cari kata kunci nama/kategori/type (bebas posisi kata) atau barcode..."
                className="w-full pl-9 pr-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500 focus:bg-white"
              />
            </div>
            <button
              type="submit"
              className="px-4 py-2 text-sm font-medium text-slate-800 bg-slate-100 border border-slate-200 rounded-lg hover:bg-slate-200 whitespace-nowrap shrink-0 cursor-pointer"
            >
              Cari
            </button>
          </div>

          <div className="flex items-center gap-2">
            {useServerQuery ? (
              <button
                type="button"
                onClick={() =>
                  void fetchServerProductsPage(pageIndex, pageCursors[pageIndex] || null, {
                    manualRefresh: true,
                  })
                }
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
                Refresh
              </button>
            ) : (
              <span className="hidden md:inline text-[11px] font-medium text-emerald-700 bg-emerald-50 border border-emerald-200 px-2.5 py-1.5 rounded-lg whitespace-nowrap">
                Cache Real-Time Aktif
              </span>
            )}

            <button
              type="button"
              onClick={openCreateModal}
              className="inline-flex items-center justify-center gap-2 px-4 py-2 text-sm font-semibold text-white bg-orange-600 rounded-lg hover:bg-orange-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              Tambah Barang Baru
            </button>
          </div>
        </form>

        {/* Category, Type, Stock & Debt Filters */}
        <div
          className={`grid grid-cols-1 sm:grid-cols-2 ${
            isStoreAdmin ? 'lg:grid-cols-5' : 'lg:grid-cols-4'
          } gap-2.5 pt-2 border-t border-slate-100`}
        >
          <select
            value={filterCategory}
            onChange={(e) => {
              setFilterCategory(e.target.value);
              setPageIndex(0);
              setPageCursors([null]);
            }}
            aria-label="Filter kategori"
            className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
          >
            <option value="all">Semua Kategori</option>
            {filterOptions.categories.map((cat) => (
              <option key={cat} value={cat}>
                Kategori: {cat}
              </option>
            ))}
          </select>

          <select
            value={filterBaseType}
            onChange={(e) => {
              setFilterBaseType(e.target.value);
              setPageIndex(0);
              setPageCursors([null]);
            }}
            aria-label="Filter type utama"
            className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
          >
            <option value="all">Semua Type Utama</option>
            {filterOptions.baseTypes.map((bt) => (
              <option key={bt} value={bt}>
                Type: {bt}
              </option>
            ))}
          </select>

          <select
            value={filterStockStatus}
            onChange={(e) => {
              setFilterStockStatus(e.target.value as 'all' | 'low' | 'empty');
              setPageIndex(0);
              setPageCursors([null]);
            }}
            aria-label="Filter status stok"
            className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
          >
            <option value="all">Semua Status Stok</option>
            <option value="low">Stok Menipis (&le; Min)</option>
            <option value="empty">Stok Habis (0)</option>
          </select>

          {isStoreAdmin && (
            <select
              value={filterDebtStatus}
              onChange={(e) => {
                setFilterDebtStatus(e.target.value as 'all' | 'debt' | 'paid');
                setPageIndex(0);
                setPageCursors([null]);
              }}
              aria-label="Filter status hutang stok"
              className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
            >
              <option value="all">Semua Status Hutang</option>
              <option value="debt">Masih Hutang Stok</option>
              <option value="paid">Sudah Lunas (Tidak Hutang)</option>
            </select>
          )}

          <button
            type="button"
            onClick={handleResetFilters}
            className="px-3 py-2 text-xs font-medium text-slate-600 bg-slate-50 border border-slate-200 rounded-lg hover:bg-slate-100 cursor-pointer"
          >
            Reset Filter (Total {totalSkuCount.toLocaleString('id-ID')} SKU)
          </button>
        </div>
      </div>

      {/* Product Table (Paginated limit 25) */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        {loading ? (
          <div className="p-6 space-y-3">
            {[1, 2, 3, 4].map((i) => (
              <div key={i} className="h-12 bg-slate-100 rounded animate-pulse" />
            ))}
          </div>
        ) : visibleProducts.length === 0 ? (
          <div className="p-10 text-center">
            <p className="text-sm font-semibold text-slate-800">
              {totalSkuCount === 0
                ? 'Master Barang masih kosong'
                : 'Tidak ada produk yang sesuai pencarian/filter'}
            </p>
            <p className="text-xs text-slate-500 mt-1">
              {totalSkuCount === 0
                ? 'Tambahkan barang pertama Anda. Kode barcode 1D otomatis dibuat setiap produk disimpan.'
                : 'Coba ubah awalan nama barang, barcode tepat, atau reset filter.'}
            </p>
            {totalSkuCount === 0 && (
              <button
                type="button"
                onClick={openCreateModal}
                className="mt-4 inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-orange-600 rounded-lg hover:bg-orange-700 cursor-pointer"
              >
                <Plus className="w-4 h-4" />
                Tambah Barang Pertama
              </button>
            )}
          </div>
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-600">
                    <th className="py-3 px-4">Barcode Otomatis</th>
                    <th className="py-3 px-4">Nama Barang &amp; Kategori</th>
                    <th className="py-3 px-4">Type &amp; Spesifikasi Dinamis</th>
                    {isStoreAdmin && <th className="py-3 px-4 text-right">HPP Modal</th>}
                    {isStoreAdmin && <th className="py-3 px-4 text-right">Harga Jual</th>}
                    <th className="py-3 px-4 text-right">Stok</th>
                    {isStoreAdmin && <th className="py-3 px-4">Status Hutang</th>}
                    <th className="py-3 px-4 text-right">Aksi</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-sm">
                  {visibleProducts.map((p) => {
                    const isOut = p.stock === 0;
                    const isLow = p.stock > 0 && p.stock <= p.minStock;
                    const debtQty = p.debtStockQty || 0;
                    const hpp = Number(p.costPrice || 0);
                    const estMargin = p.price - hpp;
                    return (
                      <tr key={p.id} className="hover:bg-slate-50/70">
                        <td className="py-3 px-4 whitespace-nowrap">
                          <div className="inline-block bg-white border border-slate-200 rounded px-2 py-1">
                            <Barcode1D
                              value={p.barcodeCode}
                              height={28}
                              width={1.2}
                              fontSize={10}
                            />
                            <p className="text-[11px] font-mono font-semibold text-slate-700 text-center mt-0.5">
                              {p.barcodeCode}
                            </p>
                          </div>
                        </td>
                        <td className="py-3 px-4">
                          <p className="font-semibold text-slate-900">{p.name}</p>
                          <p className="text-xs text-slate-500">{p.category}</p>
                        </td>
                        <td className="py-3 px-4">
                          <p className="text-sm font-medium text-slate-800">{p.baseType}</p>
                          <p className="text-xs text-slate-500">
                            {p.customSpecs && p.customSpecs.length > 0
                              ? formatProductTypeSummary({
                                  baseType: '',
                                  customSpecs: p.customSpecs,
                                }).replace(/^ · /, '')
                              : 'Tanpa spesifikasi tambahan'}
                          </p>
                        </td>
                        {isStoreAdmin && (
                          <td className="py-3 px-4 text-right whitespace-nowrap">
                            <p className="font-mono tabular-nums text-slate-800">
                              {hpp > 0 ? formatRupiah(hpp) : 'Rp 0'}
                            </p>
                            <p
                              className={`text-[11px] font-mono tabular-nums ${
                                estMargin >= 0 ? 'text-emerald-700' : 'text-red-600'
                              }`}
                            >
                              Margin: {formatRupiah(estMargin)}
                            </p>
                          </td>
                        )}
                        {isStoreAdmin && (
                          <td className="py-3 px-4 text-right whitespace-nowrap">
                            <p className="font-mono tabular-nums text-slate-800">
                              {formatRupiah(p.price)}
                            </p>
                            <p className="text-[11px] font-mono text-slate-500 tabular-nums">
                              {p.resellerPrice && p.resellerPrice > 0
                                ? `Channel: ${formatRupiah(p.resellerPrice)}`
                                : 'Channel: Sama Umum'}
                            </p>
                          </td>
                        )}
                        <td className="py-3 px-4 text-right whitespace-nowrap">
                          <p
                            className={`font-mono font-bold tabular-nums ${
                              isOut
                                ? 'text-red-600'
                                : isLow
                                  ? 'text-amber-600'
                                  : 'text-emerald-700'
                            }`}
                          >
                            {p.stock}
                          </p>
                          <p className="text-[11px] text-slate-500 tabular-nums">
                            {isOut ? 'Habis' : isLow ? 'Menipis' : 'Aman'} · Min {p.minStock}
                          </p>
                        </td>
                        {isStoreAdmin && (
                          <td className="py-3 px-4 whitespace-nowrap">
                            {debtQty > 0 ? (
                              <div className="space-y-0.5">
                                <p className="text-xs font-mono font-bold text-red-600 tabular-nums">
                                  Hutang {debtQty} unit
                                </p>
                                <p className="text-[11px] font-mono text-slate-600 tabular-nums">
                                  {hpp > 0
                                    ? `HPP: ${formatRupiah(debtQty * hpp)}`
                                    : 'HPP belum diisi'}
                                </p>
                                {onManageDebt && (
                                  <button
                                    type="button"
                                    onClick={() => onManageDebt(p)}
                                    className="text-[11px] font-semibold text-orange-600 hover:text-orange-700 underline underline-offset-2 cursor-pointer"
                                  >
                                    Bayar / Lunasi
                                  </button>
                                )}
                              </div>
                            ) : (
                              <div>
                                <p className="text-xs font-semibold text-emerald-700">
                                  Sudah Lunas
                                </p>
                                <p className="text-[11px] text-slate-400">Tidak hutang</p>
                              </div>
                            )}
                          </td>
                        )}
                        <td className="py-3 px-4 text-right whitespace-nowrap">
                          {confirmDeleteId === p.id ? (
                            <div className="inline-flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => void handleDelete(p.id)}
                                className="px-2.5 py-1 text-xs font-medium text-white bg-red-600 rounded hover:bg-red-700 cursor-pointer"
                              >
                                Hapus
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(null)}
                                className="px-2.5 py-1 text-xs font-medium text-slate-600 bg-slate-100 rounded hover:bg-slate-200 cursor-pointer"
                              >
                                Batal
                              </button>
                            </div>
                          ) : (
                            <div className="inline-flex items-center gap-1">
                              <button
                                type="button"
                                onClick={() => openEditModal(p)}
                                className="p-2 text-slate-500 hover:text-slate-900 rounded-lg hover:bg-slate-100 cursor-pointer"
                                title="Edit produk"
                              >
                                <Edit2 className="w-4 h-4" />
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(p.id)}
                                className="p-2 text-slate-500 hover:text-red-600 rounded-lg hover:bg-red-50 cursor-pointer"
                                title="Hapus produk"
                              >
                                <Trash2 className="w-4 h-4" />
                              </button>
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Cursor Pagination Footer */}
            <div className="px-4 py-3 border-t border-slate-200 bg-slate-50 flex items-center justify-between gap-3">
              <p className="text-xs font-mono text-slate-600 tabular-nums">
                Halaman {pageIndex + 1} · Menampilkan {visibleProducts.length} barang (maks {PAGE_SIZE}/halaman)
              </p>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={pageIndex === 0 || loading}
                  onClick={handlePrevPage}
                  className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                  Sebelumnya
                </button>
                <button
                  type="button"
                  disabled={!hasNextPage || loading}
                  onClick={handleNextPage}
                  className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
                >
                  Berikutnya
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          </>
        )}
      </div>

      {/* Add / Edit Modal */}
      {modalOpen && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4 overflow-y-auto"
          role="dialog"
          aria-modal="true"
        >
          <div className="bg-white border border-slate-200 rounded-xl max-w-2xl w-full my-8 overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <div>
                <h3 className="text-lg font-semibold text-slate-900">
                  {editingProduct ? 'Edit Master Barang' : 'Tambah Barang Baru'}
                </h3>
                <p className="text-xs text-slate-500">
                  Kode barcode 1D otomatis dibuat dan dapat ditambahkan type/spesifikasi dinamis.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="p-2 text-slate-400 hover:text-slate-700 rounded-lg cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form
              onSubmit={(e) => void handleSave(e)}
              className="p-6 space-y-5 max-h-[80vh] overflow-y-auto"
            >
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Nama Barang
                  </label>
                  <input
                    type="text"
                    required
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="Contoh: Knalpot"
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Kategori
                  </label>
                  <input
                    type="text"
                    required
                    value={category}
                    onChange={(e) => setCategory(e.target.value)}
                    placeholder="Contoh: Sparepart Motor"
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Type Utama
                  </label>
                  <input
                    type="text"
                    required
                    value={baseType}
                    onChange={(e) => setBaseType(e.target.value)}
                    placeholder="Contoh: Honda"
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
                  />
                </div>

                {isStoreAdmin && (
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      Harga Modal / HPP (Rp)
                    </label>
                    <input
                      type="number"
                      min="0"
                      value={costPrice}
                      onChange={(e) => setCostPrice(e.target.value)}
                      placeholder="0"
                      className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
                    />
                    <p className="text-[11px] text-slate-500 mt-1">
                      Hanya terlihat oleh Admin untuk menghitung margin laba.
                    </p>
                  </div>
                )}

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Harga Jual Umum (Rp)
                  </label>
                  <input
                    type="number"
                    min="0"
                    required
                    value={price}
                    onChange={(e) => setPrice(e.target.value)}
                    className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Harga Reseller / Channel (Rp) — Opsional
                  </label>
                  <input
                    type="number"
                    min="0"
                    value={resellerPrice}
                    onChange={(e) => setResellerPrice(e.target.value)}
                    placeholder="Kosongkan = ikut Harga Umum"
                    className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
                  />
                  <p className="text-[11px] text-slate-500 mt-1">
                    Jika kosong atau 0, otomatis memakai Harga Jual Umum.
                  </p>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Stok Saat Ini
                  </label>
                  <input
                    type="number"
                    min="0"
                    required
                    value={stock}
                    onChange={(e) => setStock(e.target.value)}
                    className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Batas Minimum Stok (Notifikasi Otomatis)
                  </label>
                  <input
                    type="number"
                    min="0"
                    required
                    value={minStock}
                    onChange={(e) => setMinStock(e.target.value)}
                    className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
                  />
                </div>
              </div>

              {/* Dynamic Type / Specifications Section */}
              <div className="pt-4 border-t border-slate-200">
                <div className="flex items-center justify-between mb-2">
                  <div>
                    <p className="text-xs font-semibold text-slate-800">
                      Type Tambahan &amp; Spesifikasi Dinamis
                    </p>
                    <p className="text-xs text-slate-500">
                      Tambahkan variasi tipe/ukuran/model (misal Ukuran: 150cc, Varian: Racing).
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={customSpecs.length >= 10}
                    onClick={handleAddSpecRow}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-orange-700 bg-orange-50 border border-orange-200 rounded-lg hover:bg-orange-100 disabled:opacity-50 cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    Tambah Type Lagi
                  </button>
                </div>

                <div className="space-y-2">
                  {customSpecs.map((spec, idx) => (
                    <div key={idx} className="flex items-center gap-2">
                      <input
                        type="text"
                        value={spec.key}
                        onChange={(e) => handleSpecChange(idx, 'key', e.target.value)}
                        placeholder="Atribut (mis. Ukuran)"
                        className="w-2/5 px-3 py-2 text-xs border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
                      />
                      <input
                        type="text"
                        value={spec.value}
                        onChange={(e) => handleSpecChange(idx, 'value', e.target.value)}
                        placeholder="Nilai (mis. 150cc / Beat FI)"
                        className="flex-1 px-3 py-2 text-xs border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
                      />
                      <button
                        type="button"
                        onClick={() => handleRemoveSpecRow(idx)}
                        className="p-2 text-slate-400 hover:text-red-600 rounded-lg cursor-pointer"
                        aria-label="Hapus baris type"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  ))}
                </div>
              </div>

              {/* Auto-generated Atomic Barcode Preview */}
              <div className="pt-4 border-t border-slate-200">
                <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                  <label className="text-xs font-semibold text-slate-800">
                    Kode Barcode 1D Otomatis (Code128 · Anti-Duplikat Atomik)
                  </label>
                  <div className="flex items-center gap-3">
                    {!editingProduct && !useAtomicBarcode && (
                      <button
                        type="button"
                        onClick={() => {
                          setUseAtomicBarcode(true);
                          setBarcodeCode('');
                        }}
                        className="text-xs font-semibold text-orange-600 hover:text-orange-700 cursor-pointer"
                      >
                        Pakai Nomor Urut Atomik
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setUseAtomicBarcode(false);
                        setBarcodeCode(
                          generateProductBarcodeCode(name || 'PRD', baseType || 'GEN'),
                        );
                      }}
                      className="inline-flex items-center gap-1 text-xs font-medium text-slate-600 hover:text-slate-900 cursor-pointer"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      Buat Kode Acak
                    </button>
                  </div>
                </div>
                <div className="flex flex-col sm:flex-row items-center gap-4 p-3 bg-slate-50 border border-slate-200 rounded-lg">
                  <input
                    type="text"
                    value={barcodeCode}
                    onChange={(e) => {
                      const clean = e.target.value.toUpperCase().replace(/[^A-Z0-9_-]/g, '-');
                      setBarcodeCode(clean);
                      if (!editingProduct) {
                        setUseAtomicBarcode(clean.trim() === '');
                      }
                    }}
                    placeholder={
                      !editingProduct && useAtomicBarcode
                        ? `Otomatis: ${buildBarcodePrefix(name || 'PRD', baseType || 'GEN')}-XXXX`
                        : 'Masukkan kode barcode'
                    }
                    className="w-full sm:w-64 px-3 py-2 text-sm font-mono font-semibold bg-white border border-slate-300 rounded-lg"
                  />
                  <div className="bg-white border border-slate-200 rounded px-3 py-1.5">
                    <Barcode1D
                      value={
                        barcodeCode ||
                        formatSequentialBarcode(
                          buildBarcodePrefix(name || 'PRD', baseType || 'GEN'),
                          1,
                        )
                      }
                      height={36}
                      width={1.5}
                    />
                  </div>
                </div>
                {!editingProduct && useAtomicBarcode && (
                  <p className="mt-1.5 text-[11px] text-slate-500">
                    Nomor urut akhir (<span className="font-mono">0001, 0002, ...</span>) dialokasikan otomatis &amp; atomik saat tombol Simpan ditekan agar tidak pernah bentrok meski produk lama dihapus.
                  </p>
                )}
              </div>

              {formError && (
                <p className="text-xs text-red-600 font-medium">{formError}</p>
              )}

              <div className="pt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setModalOpen(false)}
                  className="px-4 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 cursor-pointer"
                >
                  Batal
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-5 py-2 text-sm font-semibold text-white bg-orange-600 rounded-lg hover:bg-orange-700 disabled:opacity-60 cursor-pointer"
                >
                  {saving ? 'Menyimpan...' : 'Simpan Barang'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
