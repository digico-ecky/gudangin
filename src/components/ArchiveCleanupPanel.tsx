import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  FileSpreadsheet,
  RefreshCw,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import {
  type ArchiveDomain,
  type ArchiveMonthStats,
  countMonthArchiveRecords,
  downloadMonthArchiveExcel,
  purgeMonthArchiveRecords,
  type RetentionMonths,
} from '../lib/archiveCleanup';
import { handleFirestoreError } from '../lib/db';
import { getMonthBackupTimestamp } from '../lib/quotaTracker';
import { getRollingArchiveMonths } from '../lib/utils';
import { OperationType } from '../types';

interface ArchiveCleanupPanelProps {
  domain: ArchiveDomain;
  openSignal?: number;
  onCleaned?: () => void;
}

const ARCHIVE_BACKUP_STORAGE_PREFIX = 'gudangin_archive_xlsx_month_';

function getBackupFlagKey(
  domain: ArchiveDomain,
  storeId: string,
  monthKey: string,
): string {
  return `${ARCHIVE_BACKUP_STORAGE_PREFIX}${domain}_${storeId}_${monthKey}`;
}

export function ArchiveCleanupPanel({
  domain,
  openSignal = 0,
  onCleaned,
}: ArchiveCleanupPanelProps) {
  const { userProfile } = useAuth();
  const storeId = userProfile?.storeId || '';
  const isStoreAdmin = userProfile?.role === 'admin';

  const panelRef = useRef<HTMLDivElement | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [retentionMonths, setRetentionMonths] = useState<RetentionMonths>(12);
  const rollingMonths = useMemo(
    () => getRollingArchiveMonths(retentionMonths, 18),
    [retentionMonths],
  );
  const [selectedMonthKey, setSelectedMonthKey] = useState(
    () => rollingMonths[0]?.monthKey || '',
  );

  const [loadingCount, setLoadingCount] = useState(false);
  const [stats, setStats] = useState<ArchiveMonthStats | null>(null);

  const [downloading, setDownloading] = useState(false);
  const [downloadedNow, setDownloadedNow] = useState(false);
  const [confirmPurge, setConfirmPurge] = useState(false);
  const [purging, setPurging] = useState(false);
  const [statusBanner, setStatusBanner] = useState<{
    type: 'success' | 'info' | 'error';
    text: string;
  } | null>(null);

  useEffect(() => {
    if (!rollingMonths.some((m) => m.monthKey === selectedMonthKey)) {
      setSelectedMonthKey(rollingMonths[0]?.monthKey || '');
    }
  }, [rollingMonths, selectedMonthKey]);

  const selectedMonth = useMemo(
    () =>
      rollingMonths.find((m) => m.monthKey === selectedMonthKey) || rollingMonths[0],
    [rollingMonths, selectedMonthKey],
  );

  const hasSavedBackup = useMemo(() => {
    if (!storeId || !selectedMonth) return false;
    try {
      const fromPanelFlag = Boolean(
        window.localStorage.getItem(
          getBackupFlagKey(domain, storeId, selectedMonth.monthKey),
        ),
      );
      const trackerKey =
        domain === 'attendance'
          ? `absen_${selectedMonth.monthKey}`
          : selectedMonth.monthKey;
      const fromMonthlyTracker = Boolean(
        getMonthBackupTimestamp(trackerKey, storeId),
      );
      return fromPanelFlag || fromMonthlyTracker;
    } catch {
      return false;
    }
  }, [storeId, domain, selectedMonth]);

  const backupReady = downloadedNow || hasSavedBackup;

  const refreshCount = useCallback(async () => {
    if (!storeId || !isStoreAdmin || !selectedMonth) return;
    setLoadingCount(true);
    try {
      const nextStats = await countMonthArchiveRecords(storeId, domain, selectedMonth);
      setStats(nextStats);
    } catch (error) {
      handleFirestoreError(
        error,
        OperationType.LIST,
        `stores/${storeId}/archive_count_${domain}`,
      );
    } finally {
      setLoadingCount(false);
    }
  }, [storeId, isStoreAdmin, domain, selectedMonth]);

  useEffect(() => {
    if (openSignal > 0) {
      setRetentionMonths(12);
      setExpanded(true);
      window.setTimeout(() => {
        panelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, 60);
    }
  }, [openSignal]);

  useEffect(() => {
    if (!expanded || !isStoreAdmin || !storeId || !selectedMonth) return;
    setConfirmPurge(false);
    setDownloadedNow(false);
    void refreshCount();
  }, [expanded, isStoreAdmin, storeId, selectedMonth, refreshCount]);

  if (!isStoreAdmin || !storeId || !selectedMonth) return null;

  const handleDownloadArchive = async () => {
    setDownloading(true);
    setStatusBanner(null);
    try {
      const res = await downloadMonthArchiveExcel({
        storeId,
        domain,
        month: selectedMonth,
      });

      try {
        window.localStorage.setItem(
          getBackupFlagKey(domain, storeId, selectedMonth.monthKey),
          new Date().toISOString(),
        );
      } catch {
        // Ignore storage errors
      }
      setDownloadedNow(true);
      setStatusBanner({
        type: 'success',
        text: res.truncatedAtLimit
          ? `Arsip Excel bulan ${selectedMonth.label} berhasil diunduh (${res.exportedCount.toLocaleString('id-ID')} baris pertama).`
          : `Arsip Excel bulan ${selectedMonth.label} (${res.exportedCount.toLocaleString('id-ID')} baris data) berhasil diunduh. Tombol hapus bulan ini sekarang aktif.`,
      });
    } catch (error) {
      handleFirestoreError(
        error,
        OperationType.LIST,
        `stores/${storeId}/archive_export_${domain}`,
      );
    } finally {
      setDownloading(false);
    }
  };

  const handleConfirmPurge = async () => {
    setPurging(true);
    setStatusBanner(null);
    try {
      const res = await purgeMonthArchiveRecords(storeId, domain, selectedMonth);
      const totalDeleted =
        res.deletedOrders + res.deletedMovements + res.deletedAttendance;

      const parts: string[] = [];
      if (domain === 'sales') {
        parts.push(
          `${res.deletedOrders.toLocaleString('id-ID')} resi dan ${res.deletedMovements.toLocaleString('id-ID')} mutasi stok bulan ${selectedMonth.monthKey} dihapus`,
        );
        if (res.skippedDebtMovements > 0) {
          parts.push(
            `${res.skippedDebtMovements.toLocaleString('id-ID')} nota masuk berstatus Hutang/Cicil tetap dipertahankan agar saldo hutang produk akurat`,
          );
        }
      } else {
        parts.push(
          `${res.deletedAttendance.toLocaleString('id-ID')} catatan absensi bulan ${selectedMonth.monthKey} dihapus`,
        );
      }

      if (res.hasMoreRemaining) {
        parts.push(
          'Masih ada sisa data pada bulan ini (dibatasi maks 800 dokumen per klik agar kuota harian aman); klik lagi untuk melanjutkan.',
        );
      }

      setConfirmPurge(false);
      setStatusBanner({
        type: totalDeleted > 0 ? 'success' : 'info',
        text:
          totalDeleted === 0 && res.skippedDebtMovements > 0
            ? `Tidak ada data yang dihapus karena ${res.skippedDebtMovements} catatan pada ${selectedMonth.monthKey} masih berstatus Hutang Stok belum lunas.`
            : `${parts.join('. ')}.`,
      });

      await refreshCount();
      if (totalDeleted > 0) {
        onCleaned?.();
      }
    } catch (error) {
      handleFirestoreError(
        error,
        OperationType.DELETE,
        `stores/${storeId}/archive_purge_${domain}`,
      );
    } finally {
      setPurging(false);
    }
  };

  const titleText =
    domain === 'sales'
      ? 'Arsip & Pembersihan Bergulir Per Bulan (Penjualan & Mutasi)'
      : 'Arsip & Pembersihan Bergulir Per Bulan (Log Absensi)';

  const subtitleText =
    domain === 'sales'
      ? 'Ekspor Excel (.xlsx) per 1 bulan terpilih (> 6 atau > 12 bulan) lalu bersihkan secara bergulir (nota Hutang Stok belum lunas otomatis aman).'
      : 'Ekspor Excel (.xlsx) per 1 bulan terpilih (> 6 atau > 12 bulan) lalu hapus log absensi & lembur secara bergulir.';

  const totalFound = stats?.totalDeletableEstimate || 0;

  return (
    <div ref={panelRef} className="bg-white border border-slate-200 rounded-xl overflow-hidden">
      <div className="px-5 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-start gap-3">
          <div className="w-9 h-9 rounded-lg bg-slate-100 text-slate-700 flex items-center justify-center shrink-0 mt-0.5">
            <Archive className="w-4 h-4" />
          </div>
          <div>
            <h3 className="text-sm sm:text-base font-semibold text-slate-900">
              {titleText}
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">{subtitleText}</p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-slate-700 bg-slate-100 border border-slate-200 rounded-lg hover:bg-slate-200 whitespace-nowrap shrink-0 cursor-pointer"
        >
          {expanded ? (
            <>
              Tutup Panel
              <ChevronUp className="w-3.5 h-3.5" />
            </>
          ) : (
            <>
              Kelola Arsip Per Bulan
              <ChevronDown className="w-3.5 h-3.5" />
            </>
          )}
        </button>
      </div>

      {expanded && (
        <div className="px-5 pb-5 pt-4 border-t border-slate-100 space-y-4">
          {/* Retention & Single Month Selector + Server Count */}
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 p-4 rounded-xl bg-slate-50 border border-slate-200">
            <div className="space-y-2.5">
              <div className="flex flex-wrap items-center gap-3">
                <div className="inline-flex items-center gap-1 p-1 bg-slate-200/70 rounded-lg">
                  <button
                    type="button"
                    onClick={() => setRetentionMonths(12)}
                    className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                      retentionMonths === 12
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    &gt; 12 Bulan (Ke-13+)
                  </button>
                  <button
                    type="button"
                    onClick={() => setRetentionMonths(6)}
                    className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                      retentionMonths === 6
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    &gt; 6 Bulan (Ke-7+)
                  </button>
                </div>

                <div>
                  <select
                    value={selectedMonth.monthKey}
                    onChange={(e) => setSelectedMonthKey(e.target.value)}
                    aria-label="Pilih bulan arsip"
                    className="px-3 py-1.5 text-xs font-semibold text-slate-900 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
                  >
                    {rollingMonths.map((m) => (
                      <option key={m.monthKey} value={m.monthKey}>
                        {m.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <p className="text-[11px] text-slate-500 font-mono tabular-nums">
                Rentang bulan terpilih:{' '}
                <strong className="text-slate-800">
                  {selectedMonth.startDate} s/d {selectedMonth.endDate}
                </strong>
              </p>
            </div>

            <div className="flex items-center gap-4">
              <div className="text-left lg:text-right">
                <p className="text-xs font-medium text-slate-500">
                  Data Bulan {selectedMonth.monthKey}
                </p>
                {loadingCount ? (
                  <p className="text-sm font-mono text-slate-500 mt-1">Menghitung...</p>
                ) : domain === 'sales' ? (
                  <p className="text-sm font-bold font-mono text-slate-900 tabular-nums mt-0.5">
                    {(stats?.ordersCount || 0).toLocaleString('id-ID')} resi ·{' '}
                    {(stats?.movementsCount || 0).toLocaleString('id-ID')} mutasi stok
                  </p>
                ) : (
                  <p className="text-sm font-bold font-mono text-slate-900 tabular-nums mt-0.5">
                    {(stats?.attendanceCount || 0).toLocaleString('id-ID')} log presensi
                  </p>
                )}
              </div>

              <button
                type="button"
                onClick={() => void refreshCount()}
                disabled={loadingCount}
                className="p-2 text-slate-600 bg-white border border-slate-300 rounded-lg hover:bg-slate-100 disabled:opacity-50 cursor-pointer shrink-0"
                title="Hitung ulang data bulan ini"
                aria-label="Hitung ulang data bulan ini"
              >
                <RefreshCw className={`w-4 h-4 ${loadingCount ? 'animate-spin' : ''}`} />
              </button>
            </div>
          </div>

          {statusBanner && (
            <div
              className={`p-3.5 rounded-xl border text-xs font-medium flex items-start gap-2.5 ${
                statusBanner.type === 'success'
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                  : statusBanner.type === 'error'
                    ? 'bg-red-50 border-red-200 text-red-900'
                    : 'bg-amber-50 border-amber-200 text-amber-900'
              }`}
            >
              {statusBanner.type === 'success' ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
              ) : (
                <ShieldAlert className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
              )}
              <span>{statusBanner.text}</span>
            </div>
          )}

          {/* 2-Step Export & Purge Controls */}
          {totalFound === 0 && !loadingCount ? (
            <p className="text-xs text-slate-500">
              Tidak ada data tersisa pada bulan <strong>{selectedMonth.label}</strong>. Pilih bulan lain untuk mengecek arsip bergulir.
            </p>
          ) : (
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1">
              <p className="text-xs text-slate-600">
                {backupReady ? (
                  <span className="text-emerald-700 font-medium">
                    Arsip Excel bulan {selectedMonth.monthKey} sudah diunduh. Tombol hapus log bulan ini aktif.
                  </span>
                ) : (
                  <span>
                    Wajib unduh arsip <strong>.xlsx</strong> bulan {selectedMonth.monthKey} terlebih dahulu untuk mengaktifkan tombol hapus.
                  </span>
                )}
              </p>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={downloading || loadingCount || totalFound === 0}
                  onClick={() => void handleDownloadArchive()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-emerald-700 rounded-lg hover:bg-emerald-800 disabled:opacity-50 whitespace-nowrap cursor-pointer"
                >
                  <FileSpreadsheet className="w-4 h-4" />
                  {downloading
                    ? 'Menyiapkan Excel...'
                    : `1. Unduh Excel (${selectedMonth.monthKey})`}
                </button>

                {confirmPurge ? (
                  <div className="inline-flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={purging}
                      onClick={() => void handleConfirmPurge()}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-red-600 rounded-lg hover:bg-red-700 disabled:opacity-60 whitespace-nowrap cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      {purging ? 'Menghapus...' : `Ya, Hapus Bulan ${selectedMonth.monthKey}`}
                    </button>
                    <button
                      type="button"
                      disabled={purging}
                      onClick={() => setConfirmPurge(false)}
                      className="px-3 py-2 text-xs font-medium text-slate-700 bg-slate-100 rounded-lg hover:bg-slate-200 cursor-pointer"
                    >
                      Batal
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={!backupReady || loadingCount || totalFound === 0}
                    onClick={() => setConfirmPurge(true)}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-red-700 bg-red-50 border border-red-200 rounded-lg hover:bg-red-100 disabled:opacity-40 whitespace-nowrap cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    {`2. Hapus Arsip ${selectedMonth.monthKey}`}
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
