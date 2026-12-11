import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  db,
  type DocumentData,
  getDoc,
  getDocs,
  handleFirestoreError,
  limit,
  orderBy,
  type Query,
  type QueryDocumentSnapshot,
  type QuerySnapshot,
  query,
  serverTimestamp,
  startAfter,
  where,
  writeBatch,
} from '../lib/db';
import {
  ChevronLeft,
  ChevronRight,
  Clock,
  FileSpreadsheet,
  Pencil,
  PlusCircle,
  Save,
  X,
} from 'lucide-react';
import { ArchiveCleanupPanel } from '../components/ArchiveCleanupPanel';
import { useAuth } from '../context/AuthContext';
import {
  buildEmployeePayrollRecap,
  getAttendanceLogBasePay,
  isAttendanceLogLate,
} from '../lib/attendancePayroll';
import { exportAttendanceReportToExcel } from '../lib/excelExport';
import { subscribeStoreEmployees } from '../lib/masterDataCache';
import {
  applyMetricsToBatch,
  flushPendingReads,
  getMonthBackupTimestamp,
  getPreviousMonthKey,
  markMonthBackedUp,
  trackReads,
} from '../lib/quotaTracker';
import {
  storeAttendanceConfigDocRef,
  storeAttendanceLogDocRef,
  storeAttendanceLogsCol,
} from '../lib/storeRefs';
import {
  calculateOvertime,
  formatRupiah,
  getAvailableMonths,
  getEffectiveEmployeeOvertimeRate,
  getLocalDateKey,
  getLocalMonthKey,
  isValidHHMM,
  timeHHMMToMinutes,
} from '../lib/utils';
import {
  type AttendanceConfig,
  type AttendanceLog,
  type AttendanceStatus,
  type Employee,
  OperationType,
} from '../types';

const PAGE_SIZE = 30;
const MAX_PERIOD_ROWS = 5000;

type ManualEntryType = 'hadir' | 'izin' | 'sakit';

export function AttendanceManagementView() {
  const { userProfile } = useAuth();
  const storeId = userProfile?.storeId || '';
  const todayKey = getLocalDateKey();
  const currentMonthKey = getLocalMonthKey();
  const availableMonths = useMemo(() => getAvailableMonths(3), []);
  const minAllowedDate = availableMonths[availableMonths.length - 1]?.startDate || todayKey;

  const [employees, setEmployees] = useState<Employee[]>([]);
  const [workStartTime, setWorkStartTime] = useState('07:00');
  const [workEndTime, setWorkEndTime] = useState('16:00');
  const [overtimeRate, setOvertimeRate] = useState('25000');
  const [graceMinutes, setGraceMinutes] = useState('15');
  const [overtimeBufferMinutes, setOvertimeBufferMinutes] = useState('15');
  const [doubleScanCooldownMinutes, setDoubleScanCooldownMinutes] = useState('5');
  const [savingConfig, setSavingConfig] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);

  // Default: Hari Ini; toggleable to Per Bulan (max 3 months)
  const [periodMode, setPeriodMode] = useState<'today' | 'month'>('today');
  const [selectedDate, setSelectedDate] = useState(todayKey);
  const [selectedMonthKey, setSelectedMonthKey] = useState(currentMonthKey);

  const [periodLogs, setPeriodLogs] = useState<AttendanceLog[]>([]);
  const [loadingLogs, setLoadingLogs] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [pageIndex, setPageIndex] = useState(0);

  // Admin Manual Entry & Correction Modal
  const [manualOpen, setManualOpen] = useState(false);
  const [manualEditingLog, setManualEditingLog] = useState<AttendanceLog | null>(null);
  const [manualDateKey, setManualDateKey] = useState(todayKey);
  const [manualEmployeeId, setManualEmployeeId] = useState('');
  const [manualType, setManualType] = useState<ManualEntryType>('hadir');
  const [manualCheckIn, setManualCheckIn] = useState('07:00');
  const [manualCheckOut, setManualCheckOut] = useState('');
  const [manualWagePaid, setManualWagePaid] = useState(false);
  const [manualNote, setManualNote] = useState('');
  const [savingManual, setSavingManual] = useState(false);
  const [manualError, setManualError] = useState<string | null>(null);

  const activeRange = useMemo(() => {
    if (periodMode === 'today') {
      const safeDate = selectedDate < minAllowedDate ? minAllowedDate : selectedDate;
      return {
        startDate: safeDate,
        endDate: safeDate,
        label: safeDate === todayKey ? `Hari Ini (${safeDate})` : `Tanggal ${safeDate}`,
        monthKey: safeDate.slice(0, 7),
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
  }, [periodMode, selectedDate, minAllowedDate, todayKey, availableMonths, selectedMonthKey]);

  // Subscribe to session-cached employees (0 extra server reads)
  useEffect(() => {
    if (!storeId) {
      setEmployees([]);
      return;
    }
    return subscribeStoreEmployees(
      storeId,
      (list) => setEmployees(list),
      (error) =>
        handleFirestoreError(error, OperationType.LIST, `stores/${storeId}/employees`),
    );
  }, [storeId]);

  const employeeMap = useMemo(() => {
    const map = new Map<string, Employee>();
    for (const emp of employees) {
      map.set(emp.id, emp);
    }
    return map;
  }, [employees]);

  // Load settings once on mount
  useEffect(() => {
    if (!storeId) return;
    let active = true;
    const loadConfig = async () => {
      try {
        const snap = await getDoc(storeAttendanceConfigDocRef(storeId));
        trackReads(1);
        if (active && snap.exists()) {
          const cfg = snap.data() as AttendanceConfig;
          setWorkStartTime(cfg.workStartTime);
          setWorkEndTime(cfg.workEndTime);
          setOvertimeRate(String(cfg.overtimeRatePerHour));
          setGraceMinutes(String(cfg.graceMinutes));
          setOvertimeBufferMinutes(String(cfg.overtimeBufferMinutes ?? 15));
          setDoubleScanCooldownMinutes(String(cfg.doubleScanCooldownMinutes ?? 5));
        }
      } catch (error) {
        handleFirestoreError(error, OperationType.GET, `stores/${storeId}/settings/attendance`);
      }
    };
    void loadConfig();
    return () => {
      active = false;
    };
  }, [storeId]);

  const loadPeriodLogs = useCallback(async () => {
    if (!storeId) return;
    setLoadingLogs(true);
    try {
      const collected: QueryDocumentSnapshot<DocumentData>[] = [];
      let cursor: QueryDocumentSnapshot<DocumentData> | null = null;
      const batchSize = 300;

      while (collected.length < MAX_PERIOD_ROWS) {
        const base = query(
          storeAttendanceLogsCol(storeId),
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

      const loaded = collected
        .slice(0, MAX_PERIOD_ROWS)
        .map((d) => ({ id: d.id, ...d.data() }) as AttendanceLog)
        .sort((a, b) => {
          const byDate = b.dateKey.localeCompare(a.dateKey);
          if (byDate !== 0) return byDate;
          return (b.checkInTime || '').localeCompare(a.checkInTime || '');
        });

      setPeriodLogs(loaded);
      setPageIndex(0);
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, `stores/${storeId}/attendanceLogs`);
    } finally {
      setLoadingLogs(false);
    }
  }, [storeId, activeRange.startDate, activeRange.endDate]);

  useEffect(() => {
    void loadPeriodLogs();
  }, [loadPeriodLogs]);

  const numericGrace = Math.max(0, Math.min(180, Math.floor(Number(graceMinutes) || 0)));
  const numericOvertimeRate = Math.max(0, Number(overtimeRate) || 0);
  const numericBuffer = Math.max(
    0,
    Math.min(180, Math.floor(Number(overtimeBufferMinutes) || 0)),
  );
  const numericCooldown = Math.max(
    0,
    Math.min(180, Math.floor(Number(doubleScanCooldownMinutes) || 0)),
  );

  const payrollRecap = useMemo(
    () => buildEmployeePayrollRecap(periodLogs, employees, numericGrace),
    [periodLogs, employees, numericGrace],
  );

  const summary = useMemo(() => {
    const presentCount = payrollRecap.reduce((s, r) => s + r.daysPresent, 0);
    const lateCount = payrollRecap.reduce((s, r) => s + r.lateCount, 0);
    const leaveCount = payrollRecap.reduce((s, r) => s + r.leaveCount, 0);
    const totalBaseWage = payrollRecap.reduce((s, r) => s + r.totalBaseWage, 0);
    const totalOvertimeHours =
      Math.round(payrollRecap.reduce((s, r) => s + r.totalOvertimeHours, 0) * 100) / 100;
    const totalOvertimePay = payrollRecap.reduce((s, r) => s + r.totalOvertimePay, 0);
    const totalNetSalary = totalBaseWage + totalOvertimePay;
    return {
      presentCount,
      lateCount,
      leaveCount,
      totalBaseWage,
      totalOvertimeHours,
      totalOvertimePay,
      totalNetSalary,
    };
  }, [payrollRecap]);

  const totalPages = Math.max(1, Math.ceil(periodLogs.length / PAGE_SIZE));
  const safePageIndex = Math.min(pageIndex, totalPages - 1);
  const hasMore = (safePageIndex + 1) * PAGE_SIZE < periodLogs.length;
  const pagedLogs = useMemo(
    () =>
      periodLogs.slice(
        safePageIndex * PAGE_SIZE,
        (safePageIndex + 1) * PAGE_SIZE,
      ),
    [periodLogs, safePageIndex],
  );

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!userProfile || !storeId) return;
    setSavingConfig(true);
    setSavedNotice(false);
    try {
      const batch = writeBatch(db);
      batch.set(storeAttendanceConfigDocRef(storeId), {
        workStartTime,
        workEndTime,
        overtimeRatePerHour: numericOvertimeRate,
        graceMinutes: numericGrace,
        overtimeBufferMinutes: numericBuffer,
        doubleScanCooldownMinutes: numericCooldown,
        updatedByUid: userProfile.uid,
        updatedAt: serverTimestamp(),
      });
      applyMetricsToBatch(batch, { writes: 1 });
      await batch.commit();
      setSavedNotice(true);
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, `stores/${storeId}/settings/attendance`);
    } finally {
      setSavingConfig(false);
    }
  };

  const handleExportExcel = async () => {
    if (!storeId || periodLogs.length === 0) return;
    setExporting(true);
    setNotice(null);
    try {
      const suffix = periodMode === 'month' ? activeRange.monthKey : activeRange.startDate;
      await exportAttendanceReportToExcel({
        periodLabel: activeRange.label,
        fileName: `presensi-gaji-${storeId}-${suffix}.xlsx`,
        logs: periodLogs,
        employees,
        graceMinutes: numericGrace,
      });

      if (periodMode === 'month') {
        markMonthBackedUp(`absen_${activeRange.monthKey}`, storeId);
      }
      await flushPendingReads(true);
      setNotice(
        `Export Excel Presensi & Rekap Gaji "${activeRange.label}" (${periodLogs.length} catatan) berhasil diunduh.`,
      );
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, 'export_attendance_excel');
    } finally {
      setExporting(false);
    }
  };

  const openCreateManualModal = () => {
    const activeEmps = employees.filter((e) => e.isActive);
    setManualEditingLog(null);
    setManualDateKey(periodMode === 'today' ? selectedDate : todayKey);
    setManualEmployeeId(activeEmps[0]?.id || employees[0]?.id || '');
    setManualType('hadir');
    setManualCheckIn(workStartTime || '07:00');
    setManualCheckOut(workEndTime || '16:00');
    setManualWagePaid(false);
    setManualNote('');
    setManualError(null);
    setManualOpen(true);
  };

  const openEditManualModal = (log: AttendanceLog) => {
    setManualEditingLog(log);
    setManualDateKey(log.dateKey);
    setManualEmployeeId(log.employeeId);
    if (log.status === 'izin' || log.status === 'sakit') {
      setManualType(log.status);
      setManualCheckIn(workStartTime || '07:00');
      setManualCheckOut('');
      setManualWagePaid(Boolean(log.wagePaid));
    } else {
      setManualType('hadir');
      setManualCheckIn(isValidHHMM(log.checkInTime) ? log.checkInTime : workStartTime);
      setManualCheckOut(isValidHHMM(log.checkOutTime) ? log.checkOutTime : '');
      setManualWagePaid(true);
    }
    setManualNote(log.manualNote || '');
    setManualError(null);
    setManualOpen(true);
  };

  const selectedManualEmployee = useMemo(() => {
    const fromMaster = employeeMap.get(manualEmployeeId);
    if (fromMaster) return fromMaster;
    if (manualEditingLog && manualEditingLog.employeeId === manualEmployeeId) {
      return {
        id: manualEditingLog.employeeId,
        employeeCode: manualEditingLog.employeeCode,
        name: manualEditingLog.employeeName,
        position: '-',
        department: '-',
        dailyWage: manualEditingLog.dailyWage ?? 0,
        overtimeRatePerHour: manualEditingLog.overtimeRate,
        isActive: true,
        createdByUid: manualEditingLog.recordedByUid,
      } as Employee;
    }
    return null;
  }, [employeeMap, manualEmployeeId, manualEditingLog]);

  const manualPreview = useMemo(() => {
    const baseDailyWage = Math.max(
      0,
      selectedManualEmployee?.dailyWage ?? manualEditingLog?.dailyWage ?? 0,
    );
    const effectiveRate = getEffectiveEmployeeOvertimeRate(
      selectedManualEmployee?.overtimeRatePerHour,
      numericOvertimeRate,
    );

    if (manualType === 'izin' || manualType === 'sakit') {
      return {
        status: manualType as AttendanceStatus,
        wasLate: false,
        overtimeMinutes: 0,
        overtimeHours: 0,
        overtimeRate: effectiveRate,
        overtimePay: 0,
        dailyWage: baseDailyWage,
        wagePaid: manualWagePaid,
      };
    }

    const startMin = timeHHMMToMinutes(workStartTime);
    const inMin = isValidHHMM(manualCheckIn) ? timeHHMMToMinutes(manualCheckIn) : startMin;
    const isLate = inMin > startMin + numericGrace;

    if (manualCheckOut && isValidHHMM(manualCheckOut)) {
      const ot = calculateOvertime(manualCheckOut, workEndTime, effectiveRate, numericBuffer);
      const nextStatus: AttendanceStatus = ot.overtimeMinutes > 0 ? 'overtime' : 'completed';
      return {
        status: nextStatus,
        wasLate: isLate,
        overtimeMinutes: ot.overtimeMinutes,
        overtimeHours: ot.overtimeHours,
        overtimeRate: effectiveRate,
        overtimePay: ot.overtimePay,
        dailyWage: baseDailyWage,
        wagePaid: true,
      };
    }

    return {
      status: (isLate ? 'late' : 'present') as AttendanceStatus,
      wasLate: isLate,
      overtimeMinutes: 0,
      overtimeHours: 0,
      overtimeRate: effectiveRate,
      overtimePay: 0,
      dailyWage: baseDailyWage,
      wagePaid: true,
    };
  }, [
    manualType,
    manualCheckIn,
    manualCheckOut,
    manualWagePaid,
    selectedManualEmployee,
    manualEditingLog,
    numericOvertimeRate,
    workStartTime,
    workEndTime,
    numericGrace,
    numericBuffer,
  ]);

  const handleSaveManualEntry = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!userProfile || !storeId || !selectedManualEmployee) return;

    if (!/^\d{4}-\d{2}-\d{2}$/.test(manualDateKey)) {
      setManualError('Tanggal tidak valid.');
      return;
    }

    if (manualType === 'hadir') {
      if (!isValidHHMM(manualCheckIn)) {
        setManualError('Jam masuk wajib diisi dalam format HH:MM.');
        return;
      }
      if (manualCheckOut && !isValidHHMM(manualCheckOut)) {
        setManualError('Jam pulang harus valid (HH:MM) atau dikosongkan.');
        return;
      }
      if (
        manualCheckOut &&
        timeHHMMToMinutes(manualCheckOut) < timeHHMMToMinutes(manualCheckIn)
      ) {
        setManualError('Jam pulang tidak boleh lebih awal dari jam masuk.');
        return;
      }
    }

    setSavingManual(true);
    setManualError(null);
    try {
      const logId = `${manualDateKey}_${selectedManualEmployee.id}`;
      const logRef = storeAttendanceLogDocRef(storeId, logId);
      const existingSnap = await getDoc(logRef);
      trackReads(1);

      const cleanNote = manualNote.trim().slice(0, 200);
      const checkInVal = manualType === 'hadir' ? manualCheckIn : '--:--';
      const checkOutVal =
        manualType === 'hadir' && manualCheckOut ? manualCheckOut : '';

      const batch = writeBatch(db);
      if (existingSnap.exists()) {
        batch.update(logRef, {
          employeeCode: selectedManualEmployee.employeeCode,
          employeeName: selectedManualEmployee.name,
          checkInTime: checkInVal,
          checkOutTime: checkOutVal,
          normalStart: workStartTime,
          normalEnd: workEndTime,
          overtimeMinutes: manualPreview.overtimeMinutes,
          overtimeHours: manualPreview.overtimeHours,
          overtimeRate: manualPreview.overtimeRate,
          overtimePay: manualPreview.overtimePay,
          dailyWage: manualPreview.dailyWage,
          wagePaid: manualPreview.wagePaid,
          wasLate: manualPreview.wasLate,
          manualNote: cleanNote,
          isManualEntry: true,
          status: manualPreview.status,
          recordedByUid: userProfile.uid,
          updatedAt: serverTimestamp(),
        });
        applyMetricsToBatch(batch, { writes: 1 });
      } else {
        batch.set(logRef, {
          dateKey: manualDateKey,
          employeeId: selectedManualEmployee.id,
          employeeCode: selectedManualEmployee.employeeCode,
          employeeName: selectedManualEmployee.name,
          checkInTime: checkInVal,
          checkOutTime: checkOutVal,
          normalStart: workStartTime,
          normalEnd: workEndTime,
          overtimeMinutes: manualPreview.overtimeMinutes,
          overtimeHours: manualPreview.overtimeHours,
          overtimeRate: manualPreview.overtimeRate,
          overtimePay: manualPreview.overtimePay,
          dailyWage: manualPreview.dailyWage,
          wagePaid: manualPreview.wagePaid,
          wasLate: manualPreview.wasLate,
          manualNote: cleanNote,
          isManualEntry: true,
          status: manualPreview.status,
          recordedByUid: userProfile.uid,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        applyMetricsToBatch(batch, { writes: 1, attendanceDelta: 1 });
      }
      await batch.commit();

      setManualOpen(false);
      setNotice(
        `Catatan presensi manual untuk ${selectedManualEmployee.name} (${manualDateKey}) berhasil disimpan.`,
      );
      await loadPeriodLogs();
    } catch (error) {
      handleFirestoreError(
        error,
        OperationType.WRITE,
        `stores/${storeId}/attendanceLogs/manual`,
      );
    } finally {
      setSavingManual(false);
    }
  };

  const prevMonthKey = getPreviousMonthKey();
  const prevMonthNeedsBackup = !getMonthBackupTimestamp(`absen_${prevMonthKey}`, storeId || 'default');

  return (
    <div className="space-y-6">
      {/* Overtime, Buffer & Anti Double-Scan Settings */}
      <form
        onSubmit={(e) => void handleSaveConfig(e)}
        className="bg-white border border-slate-200 rounded-xl p-5 space-y-4"
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-slate-100 pb-3">
          <div className="flex items-center gap-2">
            <Clock className="w-5 h-5 text-orange-600" />
            <div>
              <h2 className="text-base font-semibold text-slate-900">
                Pengaturan Jam Kerja, Jeda Lembur &amp; Cooldown Kiosk
              </h2>
              <p className="text-xs text-slate-500">
                Keterlambatan hanya dicatat tanpa memotong gaji harian pokok. Argo lembur berjalan setelah jeda pulang normal selesai.
              </p>
            </div>
          </div>
          {savedNotice && (
            <span className="text-xs font-semibold text-emerald-700">
              Pengaturan tersimpan
            </span>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">
              Jam Masuk Normal
            </label>
            <input
              type="time"
              required
              value={workStartTime}
              onChange={(e) => setWorkStartTime(e.target.value)}
              className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-300 rounded-lg"
            />
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">
              Jam Pulang Normal
            </label>
            <input
              type="time"
              required
              value={workEndTime}
              onChange={(e) => setWorkEndTime(e.target.value)}
              className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-300 rounded-lg"
            />
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">
              Toleransi Terlambat (Menit)
            </label>
            <input
              type="number"
              min="0"
              max="180"
              required
              value={graceMinutes}
              onChange={(e) => setGraceMinutes(e.target.value)}
              className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-300 rounded-lg"
            />
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">
              Tarif Lembur Default / Jam (Rp)
            </label>
            <input
              type="number"
              min="0"
              step="1000"
              required
              value={overtimeRate}
              onChange={(e) => setOvertimeRate(e.target.value)}
              className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-300 rounded-lg"
            />
            <p className="mt-1 text-[11px] text-slate-500">
              Dipakai jika tarif lembur khusus karyawan kosong/0.
            </p>
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">
              Jeda Sebelum Lembur (Menit)
            </label>
            <input
              type="number"
              min="0"
              max="180"
              required
              value={overtimeBufferMinutes}
              onChange={(e) => setOvertimeBufferMinutes(e.target.value)}
              className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-300 rounded-lg"
            />
            <p className="mt-1 text-[11px] text-slate-500">
              Default 15 mnt setelah jam pulang sebelum lembur dihitung.
            </p>
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">
              Cooldown Anti Double-Scan (Menit)
            </label>
            <input
              type="number"
              min="0"
              max="180"
              required
              value={doubleScanCooldownMinutes}
              onChange={(e) => setDoubleScanCooldownMinutes(e.target.value)}
              className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-300 rounded-lg"
            />
            <p className="mt-1 text-[11px] text-slate-500">
              Default 5 mnt jeda minimal setelah absen masuk.
            </p>
          </div>
        </div>

        <div className="flex justify-end">
          <button
            type="submit"
            disabled={savingConfig}
            className="inline-flex items-center gap-2 px-4 py-2 text-sm font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-60 cursor-pointer"
          >
            <Save className="w-4 h-4" />
            {savingConfig ? 'Menyimpan...' : 'Simpan Pengaturan Absensi'}
          </button>
        </div>
      </form>

      {/* Monthly Backup Alert for Attendance */}
      {prevMonthNeedsBackup && (
        <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-3">
            <FileSpreadsheet className="w-5 h-5 text-amber-700 shrink-0 mt-0.5" />
            <div>
              <p className="text-xs font-bold text-amber-900">
                Pengingat Backup Excel Presensi ({prevMonthKey})
              </p>
              <p className="text-xs text-amber-800 mt-0.5">
                Rekap absensi, lembur &amp; gaji bulan {prevMonthKey} belum dibackup ke Excel (.xlsx). Ekspor sekarang sebelum melewati rentang 3 bulan.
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

      {notice && (
        <div className="bg-emerald-50 border border-emerald-200 text-emerald-900 rounded-xl px-4 py-3 text-xs font-medium">
          {notice}
        </div>
      )}

      {/* Summary Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <p className="text-xs font-medium text-slate-500">
            Hari Hadir ({activeRange.label})
          </p>
          <p className="mt-2 text-2xl font-bold font-mono text-slate-900 tabular-nums">
            {summary.presentCount.toLocaleString('id-ID')}
          </p>
          {summary.leaveCount > 0 && (
            <p className="mt-1 text-[11px] text-slate-500 tabular-nums">
              Izin / Sakit: {summary.leaveCount} hari
            </p>
          )}
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <p className="text-xs font-medium text-slate-500">Jumlah Terlambat</p>
          <p className="mt-2 text-2xl font-bold font-mono text-red-600 tabular-nums">
            {summary.lateCount.toLocaleString('id-ID')}
          </p>
          <p className="mt-1 text-[11px] text-slate-500">
            Tanpa potongan gaji pokok
          </p>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <p className="text-xs font-medium text-slate-500">Total Lembur</p>
          <p className="mt-2 text-2xl font-bold font-mono text-amber-600 tabular-nums">
            {summary.totalOvertimeHours} jam
          </p>
          <p className="mt-1 text-[11px] font-mono text-slate-600 tabular-nums">
            Upah: {formatRupiah(summary.totalOvertimePay)}
          </p>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <p className="text-xs font-medium text-slate-500">Total Gaji Bersih</p>
          <p className="mt-2 text-2xl font-bold font-mono text-slate-900 tabular-nums">
            {formatRupiah(summary.totalNetSalary)}
          </p>
          <p className="mt-1 text-[11px] font-mono text-slate-500 tabular-nums">
            Pokok: {formatRupiah(summary.totalBaseWage)}
          </p>
        </div>
      </div>

      {/* Period Filter + Actions + Rekap Gaji Per Karyawan */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 flex flex-col xl:flex-row xl:items-center justify-between gap-3">
          <div>
            <h3 className="text-base font-semibold text-slate-900">
              Rekap Kehadiran &amp; Gaji Karyawan ({activeRange.label})
            </h3>
            <p className="text-xs text-slate-500">
              Gaji Pokok tetap utuh meski terlambat. Total Gaji Bersih = Total Gaji Pokok + Total Upah Lembur.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
              <button
                type="button"
                onClick={() => setPeriodMode('today')}
                className={`px-2.5 py-1 text-xs font-semibold rounded-md cursor-pointer ${
                  periodMode === 'today'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600'
                }`}
              >
                Harian
              </button>
              <button
                type="button"
                onClick={() => setPeriodMode('month')}
                className={`px-2.5 py-1 text-xs font-semibold rounded-md cursor-pointer ${
                  periodMode === 'month'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600'
                }`}
              >
                Per Bulan
              </button>
            </div>

            {periodMode === 'today' ? (
              <input
                type="date"
                min={minAllowedDate}
                max={todayKey}
                value={selectedDate}
                onChange={(e) => setSelectedDate(e.target.value || todayKey)}
                className="px-3 py-1.5 text-sm font-mono border border-slate-300 rounded-lg"
              />
            ) : (
              <select
                value={selectedMonthKey}
                onChange={(e) => setSelectedMonthKey(e.target.value)}
                className="px-3 py-1.5 text-xs font-medium border border-slate-300 rounded-lg bg-white"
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
              onClick={openCreateManualModal}
              disabled={employees.length === 0}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-orange-600 rounded-lg hover:bg-orange-700 disabled:opacity-50 cursor-pointer"
            >
              <PlusCircle className="w-3.5 h-3.5" />
              Input / Koreksi Absen
            </button>

            <button
              type="button"
              onClick={() => void handleExportExcel()}
              disabled={exporting || periodLogs.length === 0}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-emerald-700 rounded-lg hover:bg-emerald-800 disabled:opacity-50 cursor-pointer"
            >
              <FileSpreadsheet className="w-3.5 h-3.5" />
              {exporting ? 'Export...' : 'Export Excel (.xlsx)'}
            </button>
          </div>
        </div>

        {loadingLogs ? (
          <div className="p-8 text-center text-sm text-slate-500">
            Menghitung rekap kehadiran &amp; penggajian...
          </div>
        ) : payrollRecap.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-500">
            Belum ada data karyawan atau presensi pada periode {activeRange.label}.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-600">
                  <th className="py-2.5 px-4">Karyawan</th>
                  <th className="py-2.5 px-4 text-right">Hari Hadir</th>
                  <th className="py-2.5 px-4 text-right">Jumlah Terlambat</th>
                  <th className="py-2.5 px-4 text-right">Izin / Sakit</th>
                  <th className="py-2.5 px-4 text-right">Total Gaji Pokok</th>
                  <th className="py-2.5 px-4 text-right">Total Jam Lembur</th>
                  <th className="py-2.5 px-4 text-right">Total Upah Lembur</th>
                  <th className="py-2.5 px-4 text-right">Total Gaji Bersih</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {payrollRecap.map((row) => (
                  <tr key={row.employeeId} className="hover:bg-slate-50/70">
                    <td className="py-3 px-4">
                      <p className="font-semibold text-slate-900">{row.employeeName}</p>
                      <p className="text-xs font-mono text-slate-500">
                        {row.employeeCode} · {row.position}
                      </p>
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-900">
                      {row.daysPresent}
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums">
                      <span
                        className={
                          row.lateCount > 0
                            ? 'text-red-600 font-semibold'
                            : 'text-slate-500'
                        }
                      >
                        {row.lateCount}
                      </span>
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-600">
                      {row.leaveCount}
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-900 whitespace-nowrap">
                      {formatRupiah(row.totalBaseWage)}
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums text-amber-700 whitespace-nowrap">
                      {row.totalOvertimeHours} jam
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-900 whitespace-nowrap">
                      {formatRupiah(row.totalOvertimePay)}
                    </td>
                    <td className="py-3 px-4 text-right font-mono font-bold tabular-nums text-slate-900 whitespace-nowrap">
                      {formatRupiah(row.totalNetSalary)}
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="border-t border-slate-200 bg-slate-50 text-sm font-bold text-slate-900">
                  <td className="py-3 px-4">Total Keseluruhan</td>
                  <td className="py-3 px-4 text-right font-mono tabular-nums">
                    {summary.presentCount}
                  </td>
                  <td className="py-3 px-4 text-right font-mono tabular-nums text-red-600">
                    {summary.lateCount}
                  </td>
                  <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-600">
                    {summary.leaveCount}
                  </td>
                  <td className="py-3 px-4 text-right font-mono tabular-nums whitespace-nowrap">
                    {formatRupiah(summary.totalBaseWage)}
                  </td>
                  <td className="py-3 px-4 text-right font-mono tabular-nums text-amber-700 whitespace-nowrap">
                    {summary.totalOvertimeHours} jam
                  </td>
                  <td className="py-3 px-4 text-right font-mono tabular-nums whitespace-nowrap">
                    {formatRupiah(summary.totalOvertimePay)}
                  </td>
                  <td className="py-3 px-4 text-right font-mono tabular-nums text-orange-700 whitespace-nowrap">
                    {formatRupiah(summary.totalNetSalary)}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}
      </div>

      {/* Attendance History Table (Paginated 30/page in memory) */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h3 className="text-base font-semibold text-slate-900">
              Log Presensi Harian &amp; Lembur ({activeRange.label})
            </h3>
            <p className="text-xs text-slate-500">
              Halaman {safePageIndex + 1} dari {totalPages} · {periodLogs.length} total catatan · Klik Koreksi untuk melengkapi atau mengubah absen.
            </p>
          </div>
        </div>

        {loadingLogs ? (
          <div className="p-8 text-center text-sm text-slate-500">
            Memuat log presensi...
          </div>
        ) : pagedLogs.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-500">
            Tidak ada data presensi pada periode {activeRange.label}.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-600">
                  <th className="py-2.5 px-4">Tanggal</th>
                  <th className="py-2.5 px-4">Karyawan</th>
                  <th className="py-2.5 px-4">Masuk</th>
                  <th className="py-2.5 px-4">Pulang</th>
                  <th className="py-2.5 px-4">Status</th>
                  <th className="py-2.5 px-4 text-right">Gaji Pokok</th>
                  <th className="py-2.5 px-4 text-right">Lembur</th>
                  <th className="py-2.5 px-4 text-right">Upah Lembur</th>
                  <th className="py-2.5 px-4 text-right">Aksi</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {pagedLogs.map((log) => {
                  const lateFlag = isAttendanceLogLate(log, numericGrace);
                  const basePay = getAttendanceLogBasePay(
                    log,
                    employeeMap.get(log.employeeId),
                  );
                  return (
                    <tr key={log.id} className="hover:bg-slate-50/70">
                      <td className="py-3 px-4 font-mono text-xs text-slate-600 whitespace-nowrap">
                        {log.dateKey}
                      </td>
                      <td className="py-3 px-4">
                        <p className="font-semibold text-slate-900">{log.employeeName}</p>
                        <p className="text-xs font-mono text-slate-500">
                          {log.employeeCode}
                          {log.isManualEntry && (
                            <span className="font-sans text-slate-500"> · Koreksi Manual</span>
                          )}
                        </p>
                        {log.manualNote && (
                          <p className="text-[11px] text-slate-500 mt-0.5">
                            Catatan: {log.manualNote}
                          </p>
                        )}
                      </td>
                      <td className="py-3 px-4 font-mono tabular-nums text-slate-800">
                        {log.status === 'izin' || log.status === 'sakit'
                          ? '—'
                          : log.checkInTime}
                      </td>
                      <td className="py-3 px-4 font-mono tabular-nums text-slate-800">
                        {log.checkOutTime || '—'}
                      </td>
                      <td className="py-3 px-4 text-xs font-semibold whitespace-nowrap">
                        {log.status === 'izin' && (
                          <span className="text-slate-700">Izin</span>
                        )}
                        {log.status === 'sakit' && (
                          <span className="text-slate-700">Sakit</span>
                        )}
                        {log.status === 'late' && (
                          <span className="text-red-600">Terlambat</span>
                        )}
                        {log.status === 'present' && (
                          <span className="text-emerald-700">Hadir</span>
                        )}
                        {log.status === 'completed' && (
                          <span className="text-slate-700">
                            Selesai{lateFlag ? ' (Telat)' : ''}
                          </span>
                        )}
                        {log.status === 'overtime' && (
                          <span className="text-amber-700">
                            Lembur{lateFlag ? ' (Telat)' : ''}
                          </span>
                        )}
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-900 whitespace-nowrap">
                        {formatRupiah(basePay)}
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums whitespace-nowrap">
                        {log.overtimeMinutes > 0
                          ? `${log.overtimeHours} jam (${log.overtimeMinutes} mnt)`
                          : '—'}
                      </td>
                      <td className="py-3 px-4 text-right font-mono font-bold text-slate-900 tabular-nums whitespace-nowrap">
                        {log.overtimePay > 0 ? formatRupiah(log.overtimePay) : '—'}
                      </td>
                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => openEditManualModal(log)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-100 cursor-pointer"
                        >
                          <Pencil className="w-3 h-3" />
                          Koreksi
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {/* Pagination Footer */}
        <div className="px-4 py-3 border-t border-slate-200 bg-slate-50 flex items-center justify-between text-xs text-slate-600">
          <span>
            Halaman {safePageIndex + 1} dari {totalPages} · {pagedLogs.length} catatan tampil
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={safePageIndex === 0 || loadingLogs}
              onClick={() => setPageIndex(Math.max(0, safePageIndex - 1))}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
              Sebelumnya
            </button>
            <button
              type="button"
              disabled={!hasMore || loadingLogs}
              onClick={() => setPageIndex(safePageIndex + 1)}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
            >
              Berikutnya
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </div>

      {/* Arsip & Pembersihan Bergulir Per Bulan (> 6–12 Bulan) */}
      <ArchiveCleanupPanel
        domain="attendance"
        onCleaned={() => void loadPeriodLogs()}
      />

      {/* Admin Manual Attendance / Correction Modal */}
      {manualOpen && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="bg-white border border-slate-200 rounded-xl max-w-lg w-full overflow-hidden max-h-[92vh] overflow-y-auto">
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
              <div>
                <h3 className="text-base font-semibold text-slate-900">
                  {manualEditingLog
                    ? 'Koreksi Catatan Absensi Karyawan'
                    : 'Input Manual / Koreksi Absen'}
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  Lengkapi jam pulang yang lupa discan atau catat status Izin/Sakit.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setManualOpen(false)}
                className="p-1.5 text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={(e) => void handleSaveManualEntry(e)} className="p-5 space-y-4">
              {manualError && (
                <div className="p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-800 font-medium">
                  {manualError}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Tanggal Presensi
                  </label>
                  <input
                    type="date"
                    required
                    max={todayKey}
                    disabled={Boolean(manualEditingLog)}
                    value={manualDateKey}
                    onChange={(e) => setManualDateKey(e.target.value)}
                    className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg disabled:bg-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Pilih Karyawan
                  </label>
                  <select
                    required
                    disabled={Boolean(manualEditingLog)}
                    value={manualEmployeeId}
                    onChange={(e) => setManualEmployeeId(e.target.value)}
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white disabled:bg-slate-100"
                  >
                    {employees.map((emp) => (
                      <option key={emp.id} value={emp.id}>
                        {emp.name} ({emp.employeeCode})
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                  Jenis Status Kehadiran
                </label>
                <div className="grid grid-cols-3 gap-2">
                  {(
                    [
                      { key: 'hadir', label: 'Hadir / Pulang' },
                      { key: 'izin', label: 'Izin' },
                      { key: 'sakit', label: 'Sakit' },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.key}
                      type="button"
                      onClick={() => setManualType(opt.key)}
                      className={`py-2 px-3 text-xs font-semibold rounded-lg border cursor-pointer ${
                        manualType === opt.key
                          ? 'bg-orange-50 border-orange-600 text-orange-800'
                          : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              {manualType === 'hadir' ? (
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      Jam Masuk
                    </label>
                    <input
                      type="time"
                      required
                      value={manualCheckIn}
                      onChange={(e) => setManualCheckIn(e.target.value)}
                      className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-300 rounded-lg"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      Jam Pulang (Opsional)
                    </label>
                    <input
                      type="time"
                      value={manualCheckOut}
                      onChange={(e) => setManualCheckOut(e.target.value)}
                      className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-300 rounded-lg"
                    />
                  </div>
                </div>
              ) : (
                <label className="flex items-start gap-2.5 p-3 rounded-lg border border-slate-200 bg-slate-50 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={manualWagePaid}
                    onChange={(e) => setManualWagePaid(e.target.checked)}
                    className="accent-orange-600 w-4 h-4 mt-0.5"
                  />
                  <div>
                    <span className="block text-xs font-semibold text-slate-900">
                      Tetap Terima Gaji Pokok Harian ({formatRupiah(manualPreview.dailyWage)})
                    </span>
                    <span className="block text-[11px] text-slate-500 mt-0.5">
                      Centang bila karyawan mendapat izin/sakit berbayar penuh.
                    </span>
                  </div>
                </label>
              )}

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Catatan Koreksi (Opsional)
                </label>
                <input
                  type="text"
                  maxLength={200}
                  value={manualNote}
                  onChange={(e) => setManualNote(e.target.value)}
                  placeholder="Contoh: Lupa scan pulang / Surat dokter terlampir"
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
                />
              </div>

              {/* Live Calculation Summary */}
              <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 text-xs space-y-1">
                <div className="flex items-center justify-between">
                  <span className="text-slate-600">Status Tercatat:</span>
                  <span className="font-semibold text-slate-900">
                    {manualPreview.status.toUpperCase()}
                    {manualPreview.wasLate && ' (Terlambat — Gaji Pokok Utuh)'}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-slate-600">Gaji Pokok Hari Ini:</span>
                  <span className="font-mono font-semibold text-slate-900 tabular-nums">
                    {formatRupiah(
                      manualPreview.wagePaid ? manualPreview.dailyWage : 0,
                    )}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-slate-600">
                    Lembur ({manualPreview.overtimeHours} jam · {formatRupiah(manualPreview.overtimeRate)}/jam):
                  </span>
                  <span className="font-mono font-semibold text-amber-700 tabular-nums">
                    {formatRupiah(manualPreview.overtimePay)}
                  </span>
                </div>
              </div>

              <div className="pt-2 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setManualOpen(false)}
                  className="px-4 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-300 rounded-lg cursor-pointer"
                >
                  Batal
                </button>
                <button
                  type="submit"
                  disabled={savingManual || !selectedManualEmployee}
                  className="px-4 py-2 text-sm font-semibold text-white bg-orange-600 rounded-lg hover:bg-orange-700 disabled:opacity-60 cursor-pointer"
                >
                  {savingManual ? 'Menyimpan...' : 'Simpan Catatan Absensi'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
