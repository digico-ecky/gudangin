import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Database,
  HardDrive,
  RefreshCw,
} from 'lucide-react';
import { doc, getDoc, db, handleFirestoreError } from '../lib/db';
import { auth } from '../lib/mysqlAuth';
import {
  calibrateStorageSummary,
  fetchDailyShardedMetrics,
  flushPendingReads,
  getPendingReads,
  QUOTA_SHARD_COUNT,
  subscribePendingReads,
  trackReads,
} from '../lib/quotaTracker';
import { formatBytesToMB, getLocalDateKey, SPARK_LIMITS } from '../lib/utils';
import {
  OperationType,
  type QuotaDailyMetric,
  type StorageSummaryMetric,
} from '../types';

interface QuotaMonitorPanelProps {
  mode: 'widget' | 'full';
  onOpenFullMonitor?: () => void;
}

interface StatusStyle {
  barClass: string;
  textClass: string;
  label: string;
}

function getQuotaStatus(pct: number): StatusStyle {
  if (pct >= 90) {
    return {
      barClass: 'bg-rose-600',
      textClass: 'text-rose-700',
      label: 'Mendekati Batas Gratis',
    };
  }
  if (pct >= 70) {
    return {
      barClass: 'bg-amber-500',
      textClass: 'text-amber-700',
      label: 'Waspada',
    };
  }
  return {
    barClass: 'bg-emerald-500',
    textClass: 'text-emerald-700',
    label: 'Aman',
  };
}

export function QuotaMonitorPanel({
  mode,
  onOpenFullMonitor,
}: QuotaMonitorPanelProps) {
  const todayKey = getLocalDateKey();
  const [expanded, setExpanded] = useState(mode === 'full');
  const [loading, setLoading] = useState(true);
  const [calibrating, setCalibrating] = useState(false);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [pendingReads, setPendingReads] = useState(() => getPendingReads(todayKey));
  const [dailyMetric, setDailyMetric] = useState<QuotaDailyMetric>({
    dateKey: todayKey,
    reads: 0,
    writes: 0,
    deletes: 0,
  });
  const [storageSummary, setStorageSummary] = useState<StorageSummaryMetric>({
    total_docs_produk: 0,
    total_docs_transaksi: 0,
    total_docs_absen: 0,
    estimated_bytes: 0,
  });

  const loadMetrics = useCallback(
    async (shouldFlushReads: boolean) => {
      if (!auth.currentUser) return;
      setLoading(true);
      try {
        if (shouldFlushReads) {
          await flushPendingReads(true);
        }
        const [shardedResult, storageSnap] = await Promise.all([
          fetchDailyShardedMetrics(todayKey),
          getDoc(doc(db, 'system_metrics', 'storage_summary')),
        ]);
        trackReads(shardedResult.readCost + 1);
        setDailyMetric(shardedResult.metric);

        if (storageSnap.exists()) {
          const s = storageSnap.data() as Partial<StorageSummaryMetric>;
          setStorageSummary({
            total_docs_produk: s.total_docs_produk || 0,
            total_docs_transaksi: s.total_docs_transaksi || 0,
            total_docs_absen: s.total_docs_absen || 0,
            estimated_bytes: s.estimated_bytes || 0,
            lastCalibratedAt: s.lastCalibratedAt,
            updatedAt: s.updatedAt,
          });
        }
      } catch (error) {
        if (!auth.currentUser) return;
        handleFirestoreError(error, OperationType.GET, `system_metrics/quota_${todayKey}_shard_0`);
      } finally {
        setPendingReads(getPendingReads(todayKey));
        setLoading(false);
      }
    },
    [todayKey],
  );

  useEffect(() => {
    void loadMetrics(false);
    return subscribePendingReads(() => {
      setPendingReads(getPendingReads(getLocalDateKey()));
    });
  }, [loadMetrics]);

  const totalReadsToday = dailyMetric.reads + pendingReads;
  const readsPct = Math.min(100, (totalReadsToday / SPARK_LIMITS.DAILY_READS) * 100);
  const writesPct = Math.min(100, (dailyMetric.writes / SPARK_LIMITS.DAILY_WRITES) * 100);
  const deletesPct = Math.min(100, (dailyMetric.deletes / SPARK_LIMITS.DAILY_DELETES) * 100);
  const storagePct = Math.min(
    100,
    (storageSummary.estimated_bytes / SPARK_LIMITS.STORAGE_BYTES) * 100,
  );

  const maxPct = Math.max(readsPct, writesPct, deletesPct, storagePct);
  const isCritical = maxPct >= 90;

  useEffect(() => {
    if (mode === 'widget' && isCritical) {
      setExpanded(true);
    }
  }, [isCritical, mode]);

  const handleCalibrate = async () => {
    setCalibrating(true);
    setSyncNotice(null);
    try {
      const calibrated = await calibrateStorageSummary();
      setStorageSummary({
        ...calibrated,
      });
      await loadMetrics(false);
      setSyncNotice('Kalibrasi jumlah dokumen & estimasi kapasitas storage berhasil disinkronkan.');
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, 'system_metrics/storage_summary');
    } finally {
      setCalibrating(false);
    }
  };

  const readsRemaining = Math.max(0, SPARK_LIMITS.DAILY_READS - totalReadsToday);
  const writesRemaining = Math.max(0, SPARK_LIMITS.DAILY_WRITES - dailyMetric.writes);
  const deletesRemaining = Math.max(0, SPARK_LIMITS.DAILY_DELETES - dailyMetric.deletes);
  const usedMB = formatBytesToMB(storageSummary.estimated_bytes);
  const remainingMB = formatBytesToMB(
    Math.max(0, SPARK_LIMITS.STORAGE_BYTES - storageSummary.estimated_bytes),
  );

  const metricRows = [
    {
      title: 'Document Reads Hari Ini',
      usedText: `${totalReadsToday.toLocaleString('id-ID')} / 50.000 reads`,
      remainingText: `Sisa ${readsRemaining.toLocaleString('id-ID')} reads · Antre lokal: ${pendingReads}`,
      pct: readsPct,
    },
    {
      title: 'Document Writes Hari Ini',
      usedText: `${dailyMetric.writes.toLocaleString('id-ID')} / 20.000 writes`,
      remainingText: `Sisa ${writesRemaining.toLocaleString('id-ID')} writes hari ini`,
      pct: writesPct,
    },
    {
      title: 'Document Deletes Hari Ini',
      usedText: `${dailyMetric.deletes.toLocaleString('id-ID')} / 20.000 deletes`,
      remainingText: `Sisa ${deletesRemaining.toLocaleString('id-ID')} deletes hari ini`,
      pct: deletesPct,
    },
    {
      title: 'Kapasitas Storage Terpakai',
      usedText: `${usedMB} MB / 1.024 MB (1 GiB)`,
      remainingText: `Sisa ruang ${remainingMB} MB`,
      pct: storagePct,
    },
  ];

  const totalActiveDocs =
    storageSummary.total_docs_produk +
    storageSummary.total_docs_transaksi +
    storageSummary.total_docs_absen;

  return (
    <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
      <div className="px-5 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-100">
        <div className="flex items-start gap-3">
          <div className="w-9 h-9 rounded-lg bg-slate-100 text-slate-700 flex items-center justify-center shrink-0">
            <Database className="w-4 h-4" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold text-slate-900">
                Monitor Kuota &amp; Kapasitas Database MySQL
              </h2>
              <span
                className={`text-xs font-semibold ${getQuotaStatus(maxPct).textClass}`}
              >
                · {getQuotaStatus(maxPct).label} ({maxPct.toFixed(1)}%)
              </span>
            </div>
            <p className="text-xs text-slate-500 mt-0.5">
              Khusus Superadmin · Agregasi {QUOTA_SHARD_COUNT} shard terdistribusi · Reset sekitar pukul 14.00–15.00 WIB
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadMetrics(true)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh &amp; Sinkronkan
          </button>

          {mode === 'widget' && onOpenFullMonitor && (
            <button
              type="button"
              onClick={onOpenFullMonitor}
              className="px-3 py-1.5 text-xs font-semibold text-orange-700 bg-orange-50 border border-orange-200 rounded-lg hover:bg-orange-100 whitespace-nowrap cursor-pointer"
            >
              Buka Menu Kuota
            </button>
          )}

          {mode === 'widget' && (
            <button
              type="button"
              onClick={() => setExpanded((prev) => !prev)}
              className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 rounded-lg hover:bg-slate-200 whitespace-nowrap cursor-pointer"
            >
              {expanded ? (
                <>
                  Tutup <ChevronUp className="w-3.5 h-3.5" />
                </>
              ) : (
                <>
                  Rincian <ChevronDown className="w-3.5 h-3.5" />
                </>
              )}
            </button>
          )}
        </div>
      </div>

      {isCritical && (
        <div className="px-5 py-3 bg-rose-50 border-b border-rose-200 flex items-center gap-2.5 text-rose-900">
          <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
          <p className="text-xs font-semibold">
            Peringatan Kuota (&ge; 90%): Pemakaian database mendekati batas pantauan. Segera export backup Excel bulanan dan hindari refresh manual berulang.
          </p>
        </div>
      )}

      {expanded && (
        <div className="p-5 space-y-5">
          {syncNotice && (
            <div className="px-4 py-2.5 rounded-lg bg-emerald-50 border border-emerald-200 text-xs font-medium text-emerald-800">
              {syncNotice}
            </div>
          )}

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {metricRows.map((row) => {
              const status = getQuotaStatus(row.pct);
              return (
                <div
                  key={row.title}
                  className="p-4 rounded-xl border border-slate-200 bg-slate-50/50 space-y-2.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-xs font-semibold text-slate-700">{row.title}</p>
                    <span className={`text-xs font-semibold ${status.textClass}`}>
                      {status.label} · {row.pct.toFixed(1)}%
                    </span>
                  </div>

                  <p className="text-sm font-bold font-mono text-slate-900 tabular-nums">
                    {row.usedText}
                  </p>

                  <progress
                    max={100}
                    value={Math.min(100, Math.max(row.pct > 0 ? 2 : 0, Math.round(row.pct)))}
                    className={`w-full h-2.5 rounded-full overflow-hidden appearance-none [&::-webkit-progress-bar]:bg-slate-200 [&::-webkit-progress-bar]:rounded-full [&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:transition-all [&::-webkit-progress-value]:duration-300 ${
                      row.pct >= 90
                        ? '[&::-webkit-progress-value]:bg-rose-600 [&::-moz-progress-bar]:bg-rose-600'
                        : row.pct >= 70
                          ? '[&::-webkit-progress-value]:bg-amber-500 [&::-moz-progress-bar]:bg-amber-500'
                          : '[&::-webkit-progress-value]:bg-emerald-500 [&::-moz-progress-bar]:bg-emerald-500'
                    }`}
                  />

                  <p className="text-[11px] font-mono text-slate-500 tabular-nums">
                    {row.remainingText}
                  </p>
                </div>
              );
            })}
          </div>

          <div className="pt-3 border-t border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="flex items-center gap-2 text-xs font-semibold text-slate-800">
                <HardDrive className="w-4 h-4 text-slate-600" />
                <span>
                  Rincian Dokumen Aktif ({totalActiveDocs.toLocaleString('id-ID')} dokumen)
                </span>
              </div>
              <p className="text-xs font-mono text-slate-600 tabular-nums">
                {storageSummary.total_docs_produk.toLocaleString('id-ID')} SKU Produk (700 B/dok) ·{' '}
                {storageSummary.total_docs_transaksi.toLocaleString('id-ID')} Log Transaksi &amp; Resi (550 B/dok) ·{' '}
                {storageSummary.total_docs_absen.toLocaleString('id-ID')} Log Absensi (550 B/dok)
              </p>
              <p className="text-[11px] text-slate-500">
                Admin toko dapat mengunduh arsip Excel (.xlsx) &amp; membersihkan log lama (&gt; 6–12 bulan) di menu Laporan &amp; Presensi agar kapasitas 1 GiB tetap lega.
              </p>
            </div>

            <button
              type="button"
              disabled={calibrating}
              onClick={() => void handleCalibrate()}
              className="inline-flex items-center justify-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${calibrating ? 'animate-spin' : ''}`} />
              {calibrating ? 'Menghitung Ulang...' : 'Kalibrasi Hitung Ulang Storage'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
