import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  type DocumentData,
  getDocs,
  handleFirestoreError,
  limit,
  orderBy,
  query,
  type QueryConstraint,
  type QueryDocumentSnapshot,
  startAfter,
  where,
} from '../lib/db';
import { ChevronLeft, ChevronRight, HelpCircle, Printer, Search, X } from 'lucide-react';
import { Barcode1D } from '../components/Barcode1D';
import { useAuth } from '../context/AuthContext';
import { subscribeStoreProducts } from '../lib/masterDataCache';
import { trackReads } from '../lib/quotaTracker';
import { storeProductsCol } from '../lib/storeRefs';
import { formatProductTypeSummary, formatRupiah } from '../lib/utils';
import { OperationType, type Product } from '../types';

const PAGE_SIZE = 25;

export function BarcodePrintView() {
  const { userProfile } = useAuth();
  const storeId = userProfile?.storeId || '';
  const [cachedProducts, setCachedProducts] = useState<Product[]>([]);
  const [cacheLoading, setCacheLoading] = useState(true);
  const [catalogReachedLimit, setCatalogReachedLimit] = useState(false);

  const [serverProducts, setServerProducts] = useState<Product[] | null>(null);
  const [serverLoading, setServerLoading] = useState(false);
  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [pageIndex, setPageIndex] = useState(0);
  const [hasNextPageServer, setHasNextPageServer] = useState(false);
  const [pageCursors, setPageCursors] = useState<
    Array<QueryDocumentSnapshot<DocumentData> | null>
  >([null]);

  const [quantities, setQuantities] = useState<Record<string, number>>({});
  const [selectedProductsMap, setSelectedProductsMap] = useState<Record<string, Product>>({});
  const [paperMode, setPaperMode] = useState<'a4' | 'thermal'>('a4');
  const [showPrice, setShowPrice] = useState(true);
  const [guideOpen, setGuideOpen] = useState(false);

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
      },
      (error) => {
        handleFirestoreError(error, OperationType.LIST, `stores/${storeId}/products`);
      },
    );
  }, [storeId]);

  const useServerSearch = Boolean(appliedSearch.trim()) && catalogReachedLimit;

  const fetchServerSearchPage = useCallback(
    async (
      targetIndex: number,
      cursor: QueryDocumentSnapshot<DocumentData> | null,
    ) => {
      if (!storeId || !useServerSearch) {
        setServerProducts(null);
        setHasNextPageServer(false);
        return;
      }
      setServerLoading(true);
      try {
        const productsCol = storeProductsCol(storeId);
        const trimmed = appliedSearch.trim();
        const lower = trimmed.toLowerCase();

        if (trimmed && /^[A-Z0-9_-]{4,}$/i.test(trimmed) && targetIndex === 0) {
          const exactSnap = await getDocs(
            query(productsCol, where('barcodeCode', '==', trimmed.toUpperCase()), limit(1)),
          );
          trackReads(Math.max(1, exactSnap.docs.length));
          if (!exactSnap.empty) {
            setServerProducts(
              exactSnap.docs.map((d) => ({ id: d.id, ...d.data() }) as Product),
            );
            setHasNextPageServer(false);
            setServerLoading(false);
            return;
          }
        }

        const constraints: QueryConstraint[] = [];
        const searchTokens = lower.match(/[a-z0-9]+/g) || [];
        const primaryToken =
          searchTokens.length > 0
            ? searchTokens.reduce((a, b) => (b.length > a.length ? b : a), '')
            : '';

        if (primaryToken) {
          constraints.push(where('keywords', 'array-contains', primaryToken));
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
        const loaded = pageDocs
          .map((d) => ({ id: d.id, ...d.data() }) as Product)
          .filter((p) => {
            if (searchTokens.length <= 1) return true;
            const kw = Array.isArray(p.keywords) ? p.keywords : [];
            const hay = `${p.name} ${p.category} ${p.baseType} ${p.barcodeCode}`.toLowerCase();
            return searchTokens.every((tok) => kw.includes(tok) || hay.includes(tok));
          });
        if (primaryToken) {
          loaded.sort((a, b) => a.name.localeCompare(b.name, 'id'));
        }
        setServerProducts(loaded);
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
    [appliedSearch, storeId, useServerSearch],
  );

  useEffect(() => {
    if (useServerSearch) {
      void fetchServerSearchPage(0, null);
    } else {
      setServerProducts(null);
      setHasNextPageServer(false);
    }
  }, [useServerSearch, fetchServerSearchPage]);

  const localFilteredProducts = useMemo(() => {
    const trimmed = appliedSearch.trim();
    if (!trimmed) return cachedProducts;
    const lower = trimmed.toLowerCase();
    const tokens = lower.match(/[a-z0-9]+/g) || [];
    return cachedProducts.filter((p) => {
      if (p.barcodeCode.toUpperCase() === trimmed.toUpperCase()) return true;
      if (tokens.length === 0) return true;
      const kw = Array.isArray(p.keywords) ? p.keywords : [];
      const hay = `${p.name} ${p.category} ${p.baseType} ${p.barcodeCode}`.toLowerCase();
      return tokens.every((tok) => kw.includes(tok) || hay.includes(tok));
    });
  }, [cachedProducts, appliedSearch]);

  const products = useMemo(() => {
    if (useServerSearch && serverProducts !== null) return serverProducts;
    return localFilteredProducts.slice(
      pageIndex * PAGE_SIZE,
      (pageIndex + 1) * PAGE_SIZE,
    );
  }, [useServerSearch, serverProducts, localFilteredProducts, pageIndex]);

  const loading = useServerSearch ? serverLoading : cacheLoading;
  const hasNextPage = useServerSearch
    ? hasNextPageServer
    : (pageIndex + 1) * PAGE_SIZE < localFilteredProducts.length;

  const setQty = (product: Product, val: number) => {
    const cleanVal = Math.max(0, Math.min(100, val));
    setQuantities((prev) => ({
      ...prev,
      [product.id]: cleanVal,
    }));
    setSelectedProductsMap((prev) => ({
      ...prev,
      [product.id]: product,
    }));
  };

  const labelsToPrint = useMemo(() => {
    const list: Product[] = [];
    for (const [id, count] of Object.entries(quantities)) {
      const prod = selectedProductsMap[id];
      if (!prod || !count) continue;
      for (let i = 0; i < count; i += 1) {
        list.push(prod);
      }
    }
    return list;
  }, [quantities, selectedProductsMap]);

  return (
    <div className="space-y-6">
      {/* Controls (Hidden on Print) */}
      <div className="no-print bg-white border border-slate-200 rounded-xl p-5 space-y-4">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Cetak Stiker Barcode 1D (Code128)
            </h2>
            <p className="text-xs text-slate-500">
              Pilih jumlah stiker per barang (halaman 25 item/tarikan), lalu cetak langsung.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={paperMode}
              onChange={(e) => setPaperMode(e.target.value as 'a4' | 'thermal')}
              className="px-3 py-2 text-xs font-medium bg-white border border-slate-300 rounded-lg"
            >
              <option value="a4">Kertas Stiker A4 (3 Kolom)</option>
              <option value="thermal">Printer Label Thermal (1 Kolom)</option>
            </select>

            <label className="inline-flex items-center gap-2 px-3 py-2 text-xs font-medium bg-slate-50 border border-slate-200 rounded-lg cursor-pointer">
              <input
                type="checkbox"
                checked={showPrice}
                onChange={(e) => setShowPrice(e.target.checked)}
                className="accent-orange-600"
              />
              Tampilkan Harga
            </label>

            <button
              type="button"
              onClick={() => setGuideOpen(true)}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-slate-700 bg-slate-50 border border-slate-300 rounded-lg hover:bg-slate-100 cursor-pointer whitespace-nowrap"
            >
              <HelpCircle className="w-4 h-4 text-orange-600" />
              Panduan Setting Printer Thermal
            </button>

            <button
              type="button"
              disabled={labelsToPrint.length === 0}
              onClick={() => window.print()}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-semibold text-white bg-orange-600 rounded-lg hover:bg-orange-700 disabled:opacity-50 cursor-pointer"
            >
              <Printer className="w-4 h-4" />
              Cetak {labelsToPrint.length} Stiker
            </button>
          </div>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            setPageIndex(0);
            setPageCursors([null]);
            setAppliedSearch(searchInput);
          }}
          className="flex gap-2"
        >
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Cari kata kunci nama/type atau kode barcode untuk dicetak..."
              className="w-full pl-9 pr-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500 focus:bg-white"
            />
          </div>
          <button
            type="submit"
            className="px-4 py-2 text-sm font-medium text-slate-800 bg-slate-100 border border-slate-200 rounded-lg hover:bg-slate-200 cursor-pointer"
          >
            Cari
          </button>
        </form>

        <div className="max-h-72 overflow-y-auto border border-slate-200 rounded-lg divide-y divide-slate-100">
          {loading ? (
            <div className="p-6 text-center text-xs text-slate-500">
              Memuat daftar barang...
            </div>
          ) : products.length === 0 ? (
            <div className="p-6 text-center text-xs text-slate-500">
              Tidak ada produk ditemukan.
            </div>
          ) : (
            products.map((p) => {
              const count = quantities[p.id] || 0;
              return (
                <div
                  key={p.id}
                  className="px-4 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                >
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-slate-900 truncate">
                      {p.name}
                    </p>
                    <p className="text-xs text-slate-500 truncate">
                      {formatProductTypeSummary(p)} ·{' '}
                      <span className="font-mono">{p.barcodeCode}</span>
                    </p>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {[1, 5, 10].map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        onClick={() => setQty(p, count + preset)}
                        className="px-2.5 py-1 text-xs font-mono font-medium bg-slate-100 hover:bg-slate-200 text-slate-700 rounded cursor-pointer"
                      >
                        +{preset}
                      </button>
                    ))}
                    <input
                      type="number"
                      min="0"
                      max="100"
                      value={count}
                      onChange={(e) => setQty(p, Number(e.target.value) || 0)}
                      aria-label={`Jumlah stiker untuk ${p.name}`}
                      className="w-16 px-2 py-1 text-sm font-mono text-center border border-slate-300 rounded-lg"
                    />
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div className="flex items-center justify-between text-xs text-slate-500">
          <span className="font-mono tabular-nums">Halaman {pageIndex + 1}</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={pageIndex === 0 || loading}
              onClick={() => {
                const prevIdx = pageIndex - 1;
                setPageIndex(prevIdx);
                if (useServerSearch) {
                  void fetchServerSearchPage(prevIdx, pageCursors[prevIdx] || null);
                }
              }}
              className="inline-flex items-center gap-1 px-2.5 py-1 border border-slate-200 rounded hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
              Prev
            </button>
            <button
              type="button"
              disabled={!hasNextPage || loading}
              onClick={() => {
                const nextIdx = pageIndex + 1;
                setPageIndex(nextIdx);
                if (useServerSearch) {
                  void fetchServerSearchPage(nextIdx, pageCursors[nextIdx] || null);
                }
              }}
              className="inline-flex items-center gap-1 px-2.5 py-1 border border-slate-200 rounded hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
            >
              Next
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </div>

      {/* Print Preview & Printable Area */}
      <div className="print-only-area bg-white border border-slate-200 rounded-xl p-6">
        <div className="no-print mb-4 flex items-center justify-between">
          <p className="text-xs font-semibold text-slate-600">
            Pratinjau Stiker Siap Cetak ({labelsToPrint.length} label)
          </p>
          {labelsToPrint.length > 0 && (
            <button
              type="button"
              onClick={() => {
                setQuantities({});
                setSelectedProductsMap({});
              }}
              className="text-xs font-medium text-slate-500 hover:text-slate-900 cursor-pointer"
            >
              Reset Pilihan
            </button>
          )}
        </div>

        {labelsToPrint.length === 0 ? (
          <div className="py-12 text-center text-sm text-slate-500">
            Tentukan jumlah stiker pada daftar barang di atas untuk melihat pratinjau cetak.
          </div>
        ) : (
          <div
            className={
              paperMode === 'a4'
                ? 'grid grid-cols-2 sm:grid-cols-3 gap-3'
                : 'flex flex-col gap-3 max-w-[240px]'
            }
          >
            {labelsToPrint.map((item, idx) => (
              <div
                key={`${item.id}-${idx}`}
                className="border border-slate-300 rounded-md p-2.5 flex flex-col items-center justify-between text-center bg-white break-inside-avoid"
              >
                <div className="w-full">
                  <p className="text-xs font-bold text-slate-900 truncate">
                    {item.name}
                  </p>
                  <p className="text-[10px] text-slate-600 truncate">
                    {formatProductTypeSummary(item)}
                  </p>
                </div>
                <div className="my-1 flex justify-center">
                  <Barcode1D
                    value={item.barcodeCode}
                    height={36}
                    width={1.4}
                    fontSize={10}
                  />
                </div>
                {showPrice && (
                  <p className="text-[11px] font-mono font-bold text-slate-900 tabular-nums">
                    {formatRupiah(item.price)}
                  </p>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Thermal Printer Setup Guide Modal */}
      {guideOpen && (
        <div
          className="no-print fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="bg-white border border-slate-200 rounded-xl max-w-lg w-full overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
              <div>
                <h3 className="text-base font-semibold text-slate-900">
                  Panduan Setting Printer Thermal
                </h3>
                <p className="text-xs text-slate-500">
                  Agar hasil cetak stiker barcode Code128 presisi dan langsung terbaca scanner.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setGuideOpen(false)}
                className="p-1.5 text-slate-400 hover:text-slate-700 cursor-pointer"
                aria-label="Tutup panduan"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-5 space-y-3 text-xs text-slate-700">
              <div className="p-3.5 rounded-lg bg-slate-50 border border-slate-200 space-y-2">
                <p className="font-semibold text-slate-900">
                  1. Pilih Mode Tampilan di Halaman Ini
                </p>
                <p>
                  Ubah pilihan kertas ke <strong>Printer Label Thermal (1 Kolom)</strong> agar setiap stiker tercetak 1 label per baris.
                </p>
              </div>

              <div className="p-3.5 rounded-lg bg-slate-50 border border-slate-200 space-y-1.5">
                <p className="font-semibold text-slate-900">
                  2. Pengaturan Wajib di Dialog Print Browser (Chrome / Edge)
                </p>
                <ul className="list-disc list-inside space-y-1 text-slate-700">
                  <li>
                    <strong>Paper Size / Ukuran Kertas:</strong> Pilih{' '}
                    <span className="font-mono font-semibold text-slate-900">50x30mm</span> atau{' '}
                    <span className="font-mono font-semibold text-slate-900">40x30mm</span> sesuai ukuran roll stiker Anda.
                  </li>
                  <li>
                    <strong>Scale / Skala:</strong> Atur ke{' '}
                    <span className="font-mono font-semibold text-slate-900">100%</span> (Default / Actual Size, jangan diperkecil agar garis barcode tetap tajam).
                  </li>
                  <li>
                    <strong>Margins / Batas:</strong> Pilih{' '}
                    <span className="font-mono font-semibold text-slate-900">None</span> (Tanpa Margin).
                  </li>
                  <li>
                    <strong>Headers &amp; Footers:</strong>{' '}
                    <span className="font-semibold text-red-700">Matikan / hilangkan centang</span> agar URL &amp; tanggal browser tidak ikut tercetak di stiker.
                  </li>
                </ul>
              </div>

              <div className="pt-1 flex justify-end">
                <button
                  type="button"
                  onClick={() => setGuideOpen(false)}
                  className="px-4 py-2 text-xs font-semibold text-white bg-orange-600 rounded-lg hover:bg-orange-700 cursor-pointer"
                >
                  Mengerti
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
