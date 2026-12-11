import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  db,
  getDocs,
  handleFirestoreError,
  limit,
  orderBy,
  query,
  serverTimestamp,
  where,
  writeBatch,
} from '../lib/db';
import {
  BarChart3,
  CheckCircle2,
  Edit2,
  Phone,
  Plus,
  Search,
  Store,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { subscribeStoreResellers } from '../lib/masterDataCache';
import { applyMetricsToBatch, trackReads } from '../lib/quotaTracker';
import { invalidateResellersCache } from '../lib/resellerCache';
import { storeDailySummariesCol, storeResellerDocRef } from '../lib/storeRefs';
import {
  formatDateShortID,
  formatRupiah,
  getLastNDaysKeys,
  getLocalDateKey,
  getLocalMonthKey,
  getMonthRange,
} from '../lib/utils';
import { type DailySummary, OperationType, type Reseller } from '../types';

interface ChannelPerfRow {
  id: string;
  name: string;
  isMain: boolean;
  isActive: boolean;
  orders: number;
  items: number;
  revenue: number;
  profit: number;
}

export function ResellersView() {
  const { userProfile } = useAuth();
  const storeId = userProfile?.storeId || '';

  const [resellers, setResellers] = useState<Reseller[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'inactive'>('all');

  // Channel Margin & Sales Performance from dailySummaries
  const [perfPeriod, setPerfPeriod] = useState<'today' | '30d' | 'month'>('month');
  const [dailySummaries, setDailySummaries] = useState<DailySummary[]>([]);
  const [loadingPerf, setLoadingPerf] = useState(true);

  // Form Modal
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<Reseller | null>(null);
  const [nameInput, setNameInput] = useState('');
  const [phoneInput, setPhoneInput] = useState('');
  const [isActiveInput, setIsActiveInput] = useState(true);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!storeId) {
      setResellers([]);
      setLoading(false);
      return;
    }
    return subscribeStoreResellers(
      storeId,
      (list, isLoading) => {
        setResellers(list);
        setLoading(isLoading);
      },
      (error) => {
        handleFirestoreError(error, OperationType.LIST, `stores/${storeId}/resellers`);
      },
    );
  }, [storeId]);

  const perfRange = useMemo(() => {
    const todayKey = getLocalDateKey();
    if (perfPeriod === 'today') {
      return { startDate: todayKey, endDate: todayKey, label: `Hari Ini (${todayKey})` };
    }
    if (perfPeriod === '30d') {
      const days = getLastNDaysKeys(30);
      return {
        startDate: days[0] || todayKey,
        endDate: todayKey,
        label: '30 Hari Terakhir',
      };
    }
    const monthRange = getMonthRange(getLocalMonthKey());
    return {
      startDate: monthRange.startDate,
      endDate: monthRange.endDate,
      label: `Bulan Ini (${getLocalMonthKey()})`,
    };
  }, [perfPeriod]);

  const loadChannelPerformance = useCallback(async () => {
    if (!storeId) return;
    setLoadingPerf(true);
    try {
      const snap = await getDocs(
        query(
          storeDailySummariesCol(storeId),
          where('dateKey', '>=', perfRange.startDate),
          where('dateKey', '<=', perfRange.endDate),
          orderBy('dateKey', 'desc'),
          limit(35),
        ),
      );
      trackReads(Math.max(1, snap.docs.length));
      setDailySummaries(
        snap.docs.map((d) => ({ id: d.id, ...d.data() }) as DailySummary),
      );
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, `stores/${storeId}/dailySummaries`);
    } finally {
      setLoadingPerf(false);
    }
  }, [storeId, perfRange.startDate, perfRange.endDate]);

  useEffect(() => {
    void loadChannelPerformance();
  }, [loadChannelPerformance]);

  const channelPerformance = useMemo<ChannelPerfRow[]>(() => {
    const mainRow: ChannelPerfRow = {
      id: '__main__',
      name: 'Toko Utama',
      isMain: true,
      isActive: true,
      orders: 0,
      items: 0,
      revenue: 0,
      profit: 0,
    };

    const resellerRows = new Map<string, ChannelPerfRow>();
    for (const r of resellers) {
      resellerRows.set(r.id, {
        id: r.id,
        name: r.name,
        isMain: false,
        isActive: Boolean(r.isActive),
        orders: 0,
        items: 0,
        revenue: 0,
        profit: 0,
      });
    }

    for (const day of dailySummaries) {
      let dayResellerOrders = 0;
      let dayResellerItems = 0;
      let dayResellerRevenue = 0;
      let dayResellerProfit = 0;

      if (day.resellers && typeof day.resellers === 'object') {
        for (const [rId, stat] of Object.entries(day.resellers)) {
          if (!stat) continue;
          const orders = Number(stat.orders || 0);
          const items = Number(stat.items || 0);
          const revenue = Number(stat.revenue || 0);
          const profit =
            stat.profit !== undefined
              ? Number(stat.profit)
              : stat.cost !== undefined
                ? revenue - Number(stat.cost || 0)
                : 0;
          dayResellerOrders += orders;
          dayResellerItems += items;
          dayResellerRevenue += revenue;
          dayResellerProfit += profit;

          const existing = resellerRows.get(rId);
          if (existing) {
            existing.orders += orders;
            existing.items += items;
            existing.revenue += revenue;
            existing.profit += profit;
            if (stat.name) existing.name = stat.name;
          } else {
            resellerRows.set(rId, {
              id: rId,
              name: stat.name || rId,
              isMain: false,
              isActive: false,
              orders,
              items,
              revenue,
              profit,
            });
          }
        }
      }

      if (day.mainStore) {
        mainRow.orders += Number(day.mainStore.orders || 0);
        mainRow.items += Number(day.mainStore.items || 0);
        mainRow.revenue += Number(day.mainStore.revenue || 0);
        mainRow.profit +=
          day.mainStore.profit !== undefined
            ? Number(day.mainStore.profit)
            : day.mainStore.cost !== undefined
              ? Number(day.mainStore.revenue || 0) - Number(day.mainStore.cost || 0)
              : 0;
      } else {
        mainRow.orders += Math.max(0, Number(day.totalOrders || 0) - dayResellerOrders);
        mainRow.items += Math.max(0, Number(day.totalItemsOut || 0) - dayResellerItems);
        mainRow.revenue += Math.max(0, Number(day.totalRevenue || 0) - dayResellerRevenue);
        if (day.totalProfit !== undefined) {
          mainRow.profit += Number(day.totalProfit || 0) - dayResellerProfit;
        }
      }
    }

    const others = Array.from(resellerRows.values()).sort(
      (a, b) => b.revenue - a.revenue || a.name.localeCompare(b.name, 'id'),
    );
    return [mainRow, ...others];
  }, [resellers, dailySummaries]);

  const filteredResellers = useMemo(() => {
    const keyword = searchTerm.trim().toLowerCase();
    return resellers.filter((r) => {
      if (statusFilter === 'active' && !r.isActive) return false;
      if (statusFilter === 'inactive' && r.isActive) return false;
      if (!keyword) return true;
      return (
        r.name.toLowerCase().includes(keyword) ||
        (r.phone || '').toLowerCase().includes(keyword)
      );
    });
  }, [resellers, searchTerm, statusFilter]);

  const activeCount = useMemo(
    () => resellers.filter((r) => r.isActive).length,
    [resellers],
  );

  const openCreateModal = () => {
    setEditing(null);
    setNameInput('');
    setPhoneInput('');
    setIsActiveInput(true);
    setFormError(null);
    setModalOpen(true);
  };

  const openEditModal = (r: Reseller) => {
    setEditing(r);
    setNameInput(r.name);
    setPhoneInput(r.phone || '');
    setIsActiveInput(Boolean(r.isActive));
    setFormError(null);
    setModalOpen(true);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!userProfile || !storeId) return;
    setFormError(null);

    const cleanName = nameInput.trim().slice(0, 120);
    const cleanPhone = phoneInput.trim().slice(0, 40);

    if (!cleanName) {
      setFormError('Nama Reseller atau Nama Channel wajib diisi.');
      return;
    }

    setSaving(true);
    try {
      const batch = writeBatch(db);
      if (editing) {
        batch.update(storeResellerDocRef(storeId, editing.id), {
          name: cleanName,
          phone: cleanPhone,
          isActive: isActiveInput,
          updatedAt: serverTimestamp(),
        });
      } else {
        const ref = storeResellerDocRef(storeId);
        batch.set(ref, {
          name: cleanName,
          phone: cleanPhone,
          isActive: isActiveInput,
          createdByUid: userProfile.uid,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
      applyMetricsToBatch(batch, { writes: 1 });
      await batch.commit();
      invalidateResellersCache(storeId);
      setModalOpen(false);
      setNotice(
        editing
          ? `Data channel/reseller "${cleanName}" berhasil diperbarui.`
          : `Channel/reseller "${cleanName}" berhasil ditambahkan dan siap dipilih pada menu Penjualan.`,
      );
    } catch (error) {
      handleFirestoreError(
        error,
        editing ? OperationType.UPDATE : OperationType.CREATE,
        editing
          ? `stores/${storeId}/resellers/${editing.id}`
          : `stores/${storeId}/resellers`,
      );
    } finally {
      setSaving(false);
    }
  };

  const handleToggleActive = async (r: Reseller) => {
    if (!storeId) return;
    const nextState = !r.isActive;
    try {
      const batch = writeBatch(db);
      batch.update(storeResellerDocRef(storeId, r.id), {
        isActive: nextState,
        updatedAt: serverTimestamp(),
      });
      applyMetricsToBatch(batch, { writes: 1 });
      await batch.commit();
      invalidateResellersCache(storeId);
      setNotice(
        `Status channel "${r.name}" diubah menjadi ${nextState ? 'Aktif' : 'Nonaktif'}.`,
      );
    } catch (error) {
      handleFirestoreError(
        error,
        OperationType.UPDATE,
        `stores/${storeId}/resellers/${r.id}`,
      );
    }
  };

  const handleDelete = async (r: Reseller) => {
    if (!storeId) return;
    try {
      const batch = writeBatch(db);
      batch.delete(storeResellerDocRef(storeId, r.id));
      applyMetricsToBatch(batch, { deletes: 1 });
      await batch.commit();
      invalidateResellersCache(storeId);
      setConfirmDeleteId(null);
      setNotice(`Channel/reseller "${r.name}" telah dihapus.`);
    } catch (error) {
      handleFirestoreError(
        error,
        OperationType.DELETE,
        `stores/${storeId}/resellers/${r.id}`,
      );
    }
  };

  return (
    <div className="space-y-5">
      {/* Summary Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <p className="text-xs font-medium text-slate-500">Total Channel / Reseller</p>
          <p className="mt-2 text-2xl font-bold font-mono text-slate-900 tabular-nums">
            {resellers.length}
          </p>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <p className="text-xs font-medium text-slate-500">Channel Aktif (Siap Input)</p>
          <p className="mt-2 text-2xl font-bold font-mono text-emerald-700 tabular-nums">
            {activeCount}
          </p>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <p className="text-xs font-medium text-slate-500">Status Nonaktif</p>
          <p className="mt-2 text-2xl font-bold font-mono text-slate-600 tabular-nums">
            {Math.max(0, resellers.length - activeCount)}
          </p>
        </div>
      </div>

      {/* Per-Channel Margin & Performance Table */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <BarChart3 className="w-5 h-5 text-orange-600 shrink-0 mt-0.5" />
            <div>
              <h3 className="text-base font-semibold text-slate-900">
                Performa &amp; Margin per Toko / Channel ({perfRange.label})
              </h3>
              <p className="text-xs text-slate-500">
                Agregasi omzet &amp; profit langsung dari rekap harian tanpa query berat — stok fisik tetap terpusat di 1 gudang utama.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg self-start">
            <button
              type="button"
              onClick={() => setPerfPeriod('today')}
              className={`px-3 py-1 text-xs font-semibold rounded-md cursor-pointer whitespace-nowrap ${
                perfPeriod === 'today'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Hari Ini
            </button>
            <button
              type="button"
              onClick={() => setPerfPeriod('30d')}
              className={`px-3 py-1 text-xs font-semibold rounded-md cursor-pointer whitespace-nowrap ${
                perfPeriod === '30d'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              30 Hari
            </button>
            <button
              type="button"
              onClick={() => setPerfPeriod('month')}
              className={`px-3 py-1 text-xs font-semibold rounded-md cursor-pointer whitespace-nowrap ${
                perfPeriod === 'month'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Bulan Ini
            </button>
          </div>
        </div>

        {loadingPerf ? (
          <div className="p-6 text-center text-xs text-slate-500">
            Menghitung performa channel...
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-600">
                  <th className="py-2.5 px-4">Nama Toko / Channel</th>
                  <th className="py-2.5 px-4 text-right">Total Paket / Resi</th>
                  <th className="py-2.5 px-4 text-right">Total Unit Laku</th>
                  <th className="py-2.5 px-4 text-right">Total Omzet</th>
                  <th className="py-2.5 px-4 text-right">Total Margin / Profit</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {channelPerformance.map((row) => (
                  <tr key={row.id} className="hover:bg-slate-50/70">
                    <td className="py-2.5 px-4 font-semibold text-slate-900">
                      <span>{row.name}</span>
                      {!row.isMain && !row.isActive && (
                        <span className="ml-2 text-[11px] font-normal text-slate-400">
                          (Nonaktif)
                        </span>
                      )}
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-700">
                      {row.orders.toLocaleString('id-ID')} resi
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-700">
                      {row.items.toLocaleString('id-ID')} unit
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono font-semibold tabular-nums text-slate-900">
                      {formatRupiah(row.revenue)}
                    </td>
                    <td
                      className={`py-2.5 px-4 text-right font-mono font-bold tabular-nums ${
                        row.profit >= 0 ? 'text-emerald-700' : 'text-red-600'
                      }`}
                    >
                      {formatRupiah(row.profit)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Toolbar */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex flex-1 flex-col sm:flex-row gap-2.5">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Cari nama reseller, toko mitra, atau nomor WA..."
              className="w-full pl-9 pr-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500 focus:bg-white"
            />
          </div>

          <select
            value={statusFilter}
            onChange={(e) =>
              setStatusFilter(e.target.value as 'all' | 'active' | 'inactive')
            }
            aria-label="Filter status reseller"
            className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
          >
            <option value="all">Semua Status ({resellers.length})</option>
            <option value="active">Aktif ({activeCount})</option>
            <option value="inactive">Nonaktif ({resellers.length - activeCount})</option>
          </select>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <span className="hidden sm:inline text-[11px] font-medium text-emerald-700 bg-emerald-50 border border-emerald-200 px-2.5 py-1.5 rounded-lg">
            Sinkron Real-Time (Hemat Kuota)
          </span>

          <button
            type="button"
            onClick={openCreateModal}
            className="inline-flex items-center gap-2 px-4 py-2 text-sm font-semibold text-white bg-orange-600 rounded-lg hover:bg-orange-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            Tambah Reseller
          </button>
        </div>
      </div>

      {notice && (
        <div className="bg-emerald-50 border border-emerald-200 text-emerald-900 rounded-xl px-4 py-3 text-xs font-medium flex items-center justify-between gap-2">
          <span>{notice}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="text-emerald-700 hover:text-emerald-900 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Resellers Table */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        {loading ? (
          <div className="p-6 space-y-3">
            {[1, 2, 3].map((i) => (
              <div key={i} className="h-12 bg-slate-100 rounded animate-pulse" />
            ))}
          </div>
        ) : filteredResellers.length === 0 ? (
          <div className="p-10 text-center">
            <Store className="w-8 h-8 text-slate-400 mx-auto mb-2" />
            <p className="text-sm font-semibold text-slate-800">
              {resellers.length === 0
                ? 'Belum ada Reseller / Dropshipper terdaftar'
                : 'Tidak ada reseller yang sesuai pencarian'}
            </p>
            <p className="text-xs text-slate-500 mt-1 max-w-md mx-auto">
              Daftarkan mitra reseller atau dropshipper toko Anda agar dapat memilih Sumber Order khusus dan menggunakan Harga Reseller otomatis saat scan resi.
            </p>
            {resellers.length === 0 && (
              <button
                type="button"
                onClick={openCreateModal}
                className="mt-4 inline-flex items-center gap-2 px-4 py-2 text-sm font-semibold text-white bg-orange-600 rounded-lg hover:bg-orange-700 cursor-pointer"
              >
                <Plus className="w-4 h-4" />
                Tambah Reseller Pertama
              </button>
            )}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-600">
                  <th className="py-3 px-4">Nama Reseller / Toko</th>
                  <th className="py-3 px-4">No. WhatsApp</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4">Terdaftar</th>
                  <th className="py-3 px-4 text-right">Aksi</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {filteredResellers.map((r) => {
                  const createdDate = r.createdAt?.toDate?.();
                  return (
                    <tr key={r.id} className="hover:bg-slate-50/70">
                      <td className="py-3 px-4 font-semibold text-slate-900">
                        {r.name}
                      </td>
                      <td className="py-3 px-4 font-mono text-xs text-slate-700 tabular-nums whitespace-nowrap">
                        {r.phone ? (
                          <span className="inline-flex items-center gap-1.5">
                            <Phone className="w-3.5 h-3.5 text-slate-400" />
                            {r.phone}
                          </span>
                        ) : (
                          <span className="text-slate-400">Belum diisi</span>
                        )}
                      </td>
                      <td className="py-3 px-4 whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => void handleToggleActive(r)}
                          className={`inline-flex items-center gap-1.5 text-xs font-semibold cursor-pointer hover:underline underline-offset-2 ${
                            r.isActive ? 'text-emerald-700' : 'text-slate-500'
                          }`}
                          title="Klik untuk ubah status aktif/nonaktif"
                        >
                          {r.isActive ? (
                            <>
                              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                              Aktif
                            </>
                          ) : (
                            <>
                              <XCircle className="w-3.5 h-3.5 text-slate-400" />
                              Nonaktif
                            </>
                          )}
                        </button>
                      </td>
                      <td className="py-3 px-4 text-xs font-mono text-slate-500 whitespace-nowrap tabular-nums">
                        {createdDate ? formatDateShortID(createdDate) : '—'}
                      </td>
                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        {confirmDeleteId === r.id ? (
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => void handleDelete(r)}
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
                              onClick={() => openEditModal(r)}
                              className="p-2 text-slate-500 hover:text-slate-900 rounded-lg hover:bg-slate-100 cursor-pointer"
                              title="Edit reseller"
                            >
                              <Edit2 className="w-4 h-4" />
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(r.id)}
                              className="p-2 text-slate-500 hover:text-red-600 rounded-lg hover:bg-red-50 cursor-pointer"
                              title="Hapus reseller"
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
        )}
      </div>

      {/* Add / Edit Reseller Modal */}
      {modalOpen && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="bg-white border border-slate-200 rounded-xl max-w-md w-full overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <div>
                <h3 className="text-base font-semibold text-slate-900">
                  {editing ? 'Edit Data Reseller' : 'Tambah Reseller / Dropshipper'}
                </h3>
                <p className="text-xs text-slate-500">
                  Reseller aktif otomatis muncul di pilihan Sumber Order saat scan resi.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="p-1.5 text-slate-400 hover:text-slate-700 rounded-lg cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={(e) => void handleSave(e)} className="p-6 space-y-4">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Nama Reseller / Nama Toko Mitra
                </label>
                <input
                  type="text"
                  required
                  maxLength={120}
                  value={nameInput}
                  onChange={(e) => setNameInput(e.target.value)}
                  placeholder="Contoh: Toko Berkah Jaya / Dropship Budi"
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Nomor WhatsApp (Opsional)
                </label>
                <input
                  type="text"
                  maxLength={40}
                  value={phoneInput}
                  onChange={(e) => setPhoneInput(e.target.value)}
                  placeholder="Contoh: 081234567890"
                  className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
                />
              </div>

              <label className="flex items-center gap-2.5 pt-1 cursor-pointer">
                <input
                  type="checkbox"
                  checked={isActiveInput}
                  onChange={(e) => setIsActiveInput(e.target.checked)}
                  className="w-4 h-4 rounded border-slate-300 text-orange-600 focus:ring-orange-500"
                />
                <span className="text-xs font-medium text-slate-700">
                  Reseller Aktif (tampilkan di menu Scan &amp; Packing)
                </span>
              </label>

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
                  {saving ? 'Menyimpan...' : 'Simpan Reseller'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
