import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  db,
  getDoc,
  getDocFromServer,
  getDocs,
  handleFirestoreError,
  limit,
  query,
  serverTimestamp,
  setDoc,
  type Timestamp,
  where,
  writeBatch,
} from '../lib/db';
import { Html5Qrcode } from 'html5-qrcode';
import {
  Camera,
  CameraOff,
  CheckCircle2,
  Clock,
  LogOut,
  ScanLine,
  Volume2,
  VolumeX,
  XCircle,
} from 'lucide-react';
import { GudangInBrand } from '../components/GudangInBrand';
import { useAuth } from '../context/AuthContext';
import { playKioskBeep } from '../lib/kioskAudio';
import { subscribeStoreEmployees } from '../lib/masterDataCache';
import { applyMetricsToBatch, trackReads } from '../lib/quotaTracker';
import {
  storeAttendanceConfigDocRef,
  storeAttendanceLogDocRef,
  storeAttendanceLogsCol,
  storeEmployeesCol,
  storeServerClockDocRef,
} from '../lib/storeRefs';
import {
  calculateOvertime,
  formatRupiah,
  getEffectiveEmployeeOvertimeRate,
  getLocalDateKey,
  getLocalTimeHHMM,
  getLocalTimeHHMMSS,
  isValidHHMM,
  timeHHMMToMinutes,
} from '../lib/utils';
import {
  type AttendanceConfig,
  type AttendanceLog,
  type Employee,
  OperationType,
} from '../types';

interface AttendanceKioskViewProps {
  isStandaloneKiosk?: boolean;
}

interface ScanResultBanner {
  status: 'success' | 'error';
  actionLabel: string;
  employeeName: string;
  employeeCode: string;
  timeRecorded: string;
  detail: string;
}

const DEFAULT_ATTENDANCE_CONFIG: AttendanceConfig = {
  workStartTime: '07:00',
  workEndTime: '16:00',
  overtimeRatePerHour: 25000,
  graceMinutes: 15,
  overtimeBufferMinutes: 15,
  doubleScanCooldownMinutes: 5,
  updatedByUid: 'system',
};

function normalizeScannedEmployeeCode(raw: string): string {
  return raw.replace(/\s+/g, '').trim().toUpperCase();
}

export function AttendanceKioskView({
  isStandaloneKiosk = false,
}: AttendanceKioskViewProps) {
  const { userProfile, storeProfile, signOutUser } = useAuth();
  const storeId = userProfile?.storeId || '';
  const reactId = useId().replace(/:/g, '');
  const cameraElementId = `kiosk-cam-${reactId}`;

  const [now, setNow] = useState(() => new Date());
  const [scanInput, setScanInput] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [lastResult, setLastResult] = useState<ScanResultBanner | null>(null);

  const [cameraEnabled, setCameraEnabled] = useState(true);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [soundEnabled, setSoundEnabled] = useState(true);

  const [attendanceConfig, setAttendanceConfig] = useState<AttendanceConfig>(
    DEFAULT_ATTENDANCE_CONFIG,
  );
  const [todayLogs, setTodayLogs] = useState<AttendanceLog[]>([]);

  const [serverTimeSynced, setServerTimeSynced] = useState(false);
  const serverOffsetMsRef = useRef(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const processingLockRef = useRef(false);
  const cameraScannerRef = useRef<Html5Qrcode | null>(null);
  const lastCameraScanRef = useRef<{ code: string; at: number }>({ code: '', at: 0 });
  const soundEnabledRef = useRef(true);

  // Session caches eliminate repeated reads when same staff scans check-in & check-out
  const employeeCacheRef = useRef<Map<string, Employee>>(new Map());
  const todayLogMapRef = useRef<Map<string, AttendanceLog>>(new Map());

  useEffect(() => {
    soundEnabledRef.current = soundEnabled;
  }, [soundEnabled]);

  const triggerAudio = useCallback((type: 'success' | 'error') => {
    if (soundEnabledRef.current) {
      playKioskBeep(type);
    }
  }, []);

  const fetchAuthoritativeServerDate = useCallback(async (): Promise<Date> => {
    if (!storeId || !userProfile?.uid) {
      throw new Error('Sesi toko tidak valid.');
    }
    const clockRef = storeServerClockDocRef(storeId);
    await setDoc(clockRef, {
      serverNow: serverTimestamp(),
      updatedByUid: userProfile.uid,
    });
    const clockSnap = await getDocFromServer(clockRef);
    trackReads(1);
    const serverTs = clockSnap.data()?.serverNow as Timestamp | undefined;
    if (!serverTs?.toDate) {
      throw new Error('Waktu server Firestore tidak tersedia.');
    }
    const serverDate = serverTs.toDate();
    serverOffsetMsRef.current = serverDate.getTime() - Date.now();
    setServerTimeSynced(true);
    setNow(serverDate);
    return serverDate;
  }, [storeId, userProfile?.uid]);

  const todayKey = getLocalDateKey(now);

  // Live clock tick every second using authoritative server offset
  useEffect(() => {
    const id = window.setInterval(
      () => setNow(new Date(Date.now() + serverOffsetMsRef.current)),
      1000,
    );
    return () => window.clearInterval(id);
  }, []);

  // Load config + sync authoritative server clock + today's logs only (bounded limit 50)
  useEffect(() => {
    if (!storeId || !userProfile?.uid) return;
    employeeCacheRef.current.clear();
    todayLogMapRef.current.clear();
    let active = true;
    const loadInitial = async () => {
      try {
        let effectiveTodayKey = getLocalDateKey(
          new Date(Date.now() + serverOffsetMsRef.current),
        );
        try {
          const syncedDate = await fetchAuthoritativeServerDate();
          if (!active) return;
          effectiveTodayKey = getLocalDateKey(syncedDate);
        } catch {
          // Non-fatal on initial display; individual scans still enforce server time
        }

        const [cfgSnap, logsSnap] = await Promise.all([
          getDoc(storeAttendanceConfigDocRef(storeId)),
          getDocs(
            query(
              storeAttendanceLogsCol(storeId),
              where('dateKey', '==', effectiveTodayKey),
              limit(50),
            ),
          ),
        ]);
        if (!active) return;

        if (cfgSnap.exists()) {
          setAttendanceConfig({
            ...DEFAULT_ATTENDANCE_CONFIG,
            ...(cfgSnap.data() as AttendanceConfig),
          });
        }
        const loadedLogs = logsSnap.docs.map(
          (d) => ({ id: d.id, ...d.data() }) as AttendanceLog,
        );
        loadedLogs.sort((a, b) => (b.checkInTime || '').localeCompare(a.checkInTime || ''));
        setTodayLogs(loadedLogs);
        const map = new Map<string, AttendanceLog>();
        for (const l of loadedLogs) {
          map.set(l.id, l);
        }
        todayLogMapRef.current = map;

        trackReads(1 + Math.max(1, logsSnap.docs.length));
      } catch (error) {
        handleFirestoreError(error, OperationType.LIST, `stores/${storeId}/kiosk_init`);
      }
    };
    void loadInitial();
    return () => {
      active = false;
    };
  }, [storeId, userProfile?.uid, fetchAuthoritativeServerDate]);

  // Persistent auto-focus so hardware USB scanner is always ready
  const focusScannerInput = useCallback(() => {
    window.setTimeout(() => {
      inputRef.current?.focus();
    }, 30);
  }, []);

  useEffect(() => {
    focusScannerInput();
    const handleWindowFocus = () => focusScannerInput();
    window.addEventListener('focus', handleWindowFocus);
    return () => window.removeEventListener('focus', handleWindowFocus);
  }, [focusScannerInput]);

  // Subscribe to session-shared employee cache (0 extra reads per employee scan)
  const employeesReachedLimitRef = useRef(false);
  useEffect(() => {
    if (!storeId) return;
    return subscribeStoreEmployees(storeId, (list, _loading, reachedLimit) => {
      employeesReachedLimitRef.current = reachedLimit;
      const nextMap = new Map<string, Employee>();
      for (const emp of list) {
        nextMap.set(emp.employeeCode.toUpperCase(), emp);
      }
      employeeCacheRef.current = nextMap;
    });
  }, [storeId]);

  const findEmployeeByCode = useCallback(
    async (code: string): Promise<Employee | null> => {
      if (!storeId) return null;
      const upper = normalizeScannedEmployeeCode(code);
      const cached = employeeCacheRef.current.get(upper);
      if (cached) return cached;
      if (!employeesReachedLimitRef.current) return null;

      const snap = await getDocs(
        query(storeEmployeesCol(storeId), where('employeeCode', '==', upper), limit(1)),
      );
      trackReads(1);
      if (snap.empty) return null;

      const emp = { id: snap.docs[0].id, ...snap.docs[0].data() } as Employee;
      employeeCacheRef.current.set(upper, emp);
      return emp;
    },
    [storeId],
  );

  const processEmployeeScan = useCallback(
    async (rawCode: string) => {
      const code = normalizeScannedEmployeeCode(rawCode);
      if (!code || processingLockRef.current || !userProfile || !storeId) return;

      processingLockRef.current = true;
      setSubmitting(true);

      try {
        const employee = await findEmployeeByCode(code);
        if (!employee || !employee.isActive) {
          triggerAudio('error');
          setLastResult({
            status: 'error',
            actionLabel: 'ID Tidak Dikenal',
            employeeName: 'Kode tidak terdaftar atau nonaktif',
            employeeCode: code,
            timeRecorded: getLocalTimeHHMM(
              new Date(Date.now() + serverOffsetMsRef.current),
            ),
            detail: 'Pastikan ID karyawan sudah dibuat dan berstatus Aktif di Master Karyawan.',
          });
          setScanInput('');
          return;
        }

        let serverDate: Date;
        try {
          serverDate = await fetchAuthoritativeServerDate();
        } catch {
          triggerAudio('error');
          setLastResult({
            status: 'error',
            actionLabel: 'Gagal Verifikasi Waktu Server',
            employeeName: employee.name,
            employeeCode: employee.employeeCode,
            timeRecorded: '--:--',
            detail:
              'Absensi memerlukan koneksi internet aktif agar jam tercatat langsung dari server Firestore.',
          });
          setScanInput('');
          return;
        }

        const currentDateKey = getLocalDateKey(serverDate);
        const currentHHMM = getLocalTimeHHMM(serverDate);
        const logId = `${currentDateKey}_${employee.id}`;

        // Check memory cache first; otherwise 1 single getDoc read
        let existingLog = todayLogMapRef.current.get(logId);
        if (!existingLog) {
          const logSnap = await getDoc(storeAttendanceLogDocRef(storeId, logId));
          trackReads(1);
          if (logSnap.exists()) {
            existingLog = { id: logSnap.id, ...logSnap.data() } as AttendanceLog;
            todayLogMapRef.current.set(logId, existingLog);
          }
        }

        const effectiveOvertimeRate = getEffectiveEmployeeOvertimeRate(
          employee.overtimeRatePerHour,
          attendanceConfig.overtimeRatePerHour,
        );
        const bufferMinutes = Math.max(0, attendanceConfig.overtimeBufferMinutes ?? 15);
        const cooldownMinutes = Math.max(
          0,
          attendanceConfig.doubleScanCooldownMinutes ?? 5,
        );

        if (!existingLog) {
          // Check-in using writeBatch() with authoritative server time (late does NOT deduct dailyWage)
          const startMin = timeHHMMToMinutes(attendanceConfig.workStartTime);
          const nowMin = timeHHMMToMinutes(currentHHMM);
          const isLate = nowMin > startMin + attendanceConfig.graceMinutes;
          const status = isLate ? 'late' : 'present';
          const dailyWageSnapshot = Math.max(0, employee.dailyWage ?? 0);

          const logRef = storeAttendanceLogDocRef(storeId, logId);
          const payload = {
            dateKey: currentDateKey,
            employeeId: employee.id,
            employeeCode: employee.employeeCode,
            employeeName: employee.name,
            checkInTime: currentHHMM,
            checkOutTime: '',
            normalStart: attendanceConfig.workStartTime,
            normalEnd: attendanceConfig.workEndTime,
            overtimeMinutes: 0,
            overtimeHours: 0,
            overtimeRate: effectiveOvertimeRate,
            overtimePay: 0,
            dailyWage: dailyWageSnapshot,
            wagePaid: true,
            wasLate: isLate,
            isManualEntry: false,
            status,
            recordedByUid: userProfile.uid,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          };

          try {
            const batch = writeBatch(db);
            batch.set(logRef, payload);
            applyMetricsToBatch(batch, { writes: 2, attendanceDelta: 1 });
            await batch.commit();
          } catch (error) {
            handleFirestoreError(
              error,
              OperationType.CREATE,
              `stores/${storeId}/attendanceLogs/${logId}`,
            );
          }

          const createdLog: AttendanceLog = {
            id: logId,
            dateKey: currentDateKey,
            employeeId: employee.id,
            employeeCode: employee.employeeCode,
            employeeName: employee.name,
            checkInTime: currentHHMM,
            checkOutTime: '',
            normalStart: attendanceConfig.workStartTime,
            normalEnd: attendanceConfig.workEndTime,
            overtimeMinutes: 0,
            overtimeHours: 0,
            overtimeRate: effectiveOvertimeRate,
            overtimePay: 0,
            dailyWage: dailyWageSnapshot,
            wagePaid: true,
            wasLate: isLate,
            isManualEntry: false,
            status,
            recordedByUid: userProfile.uid,
          };
          todayLogMapRef.current.set(logId, createdLog);
          setTodayLogs((prev) => [
            createdLog,
            ...prev.filter((l) => l.id !== logId),
          ]);

          triggerAudio('success');
          setLastResult({
            status: 'success',
            actionLabel: isLate ? 'Absen Masuk (Terlambat)' : 'Absen Masuk (Tepat Waktu)',
            employeeName: employee.name,
            employeeCode: employee.employeeCode,
            timeRecorded: currentHHMM,
            detail: isLate
              ? `${employee.position} · ${employee.department} (Terlambat dicatat, gaji harian tetap utuh)`
              : `${employee.position} · ${employee.department}`,
          });
        } else if (existingLog.status === 'izin' || existingLog.status === 'sakit') {
          triggerAudio('error');
          setLastResult({
            status: 'error',
            actionLabel:
              existingLog.status === 'sakit'
                ? 'Tercatat Sakit Hari Ini'
                : 'Tercatat Izin Hari Ini',
            employeeName: employee.name,
            employeeCode: employee.employeeCode,
            timeRecorded: currentHHMM,
            detail:
              'Admin telah mencatat status Izin/Sakit. Ubah melalui menu Koreksi Absen jika karyawan tetap masuk.',
          });
        } else if (!existingLog.checkOutTime) {
          // Anti Double-Scan validation before accepting check-out
          if (cooldownMinutes > 0 && isValidHHMM(existingLog.checkInTime)) {
            const inMin = timeHHMMToMinutes(existingLog.checkInTime);
            const nowMin = timeHHMMToMinutes(currentHHMM);
            const elapsedMinutes = nowMin - inMin;
            if (elapsedMinutes >= 0 && elapsedMinutes < cooldownMinutes) {
              triggerAudio('error');
              setLastResult({
                status: 'error',
                actionLabel: 'Scan Ganda Ditolak (Cooldown)',
                employeeName: employee.name,
                employeeCode: employee.employeeCode,
                timeRecorded: currentHHMM,
                detail: `Baru absen masuk pukul ${existingLog.checkInTime}. Tunggu minimal ${cooldownMinutes} menit sebelum absen pulang (sisa ${cooldownMinutes - elapsedMinutes} mnt).`,
              });
              setScanInput('');
              return;
            }
          }

          // Check-out & Automatic Overtime Calculation (with buffer & employee-specific rate)
          const { overtimeMinutes, overtimeHours, overtimePay } = calculateOvertime(
            currentHHMM,
            attendanceConfig.workEndTime,
            effectiveOvertimeRate,
            bufferMinutes,
          );
          const hasOvertime = overtimeMinutes > 0;
          const nextStatus = hasOvertime ? 'overtime' : 'completed';
          const logRef = storeAttendanceLogDocRef(storeId, logId);

          try {
            const batch = writeBatch(db);
            batch.update(logRef, {
              checkOutTime: currentHHMM,
              overtimeMinutes,
              overtimeHours,
              overtimeRate: effectiveOvertimeRate,
              overtimePay,
              status: nextStatus,
              recordedByUid: userProfile.uid,
              updatedAt: serverTimestamp(),
            });
            applyMetricsToBatch(batch, { writes: 2 });
            await batch.commit();
          } catch (error) {
            handleFirestoreError(
              error,
              OperationType.UPDATE,
              `stores/${storeId}/attendanceLogs/${logId}`,
            );
          }

          const updatedLog: AttendanceLog = {
            ...existingLog,
            checkOutTime: currentHHMM,
            overtimeMinutes,
            overtimeHours,
            overtimeRate: effectiveOvertimeRate,
            overtimePay,
            status: nextStatus,
          };
          todayLogMapRef.current.set(logId, updatedLog);
          setTodayLogs((prev) =>
            prev.map((l) => (l.id === logId ? updatedLog : l)),
          );

          triggerAudio('success');
          setLastResult({
            status: 'success',
            actionLabel: hasOvertime ? 'Absen Pulang + Lembur' : 'Absen Pulang',
            employeeName: employee.name,
            employeeCode: employee.employeeCode,
            timeRecorded: currentHHMM,
            detail: hasOvertime
              ? `Lembur ${overtimeHours} jam (${overtimeMinutes} mnt setelah jeda ${bufferMinutes} mnt) · Tambahan ${formatRupiah(overtimePay)}`
              : `Jam kerja selesai (${existingLog.checkInTime} – ${currentHHMM})`,
          });
        } else {
          triggerAudio('error');
          setLastResult({
            status: 'error',
            actionLabel: 'Sudah Absen Masuk & Pulang',
            employeeName: employee.name,
            employeeCode: employee.employeeCode,
            timeRecorded: `${existingLog.checkInTime} – ${existingLog.checkOutTime}`,
            detail: 'Presensi hari ini sudah lengkap tercatat.',
          });
        }

        setScanInput('');
      } finally {
        processingLockRef.current = false;
        setSubmitting(false);
        focusScannerInput();
      }
    },
    [
      attendanceConfig,
      fetchAuthoritativeServerDate,
      findEmployeeByCode,
      focusScannerInput,
      storeId,
      triggerAudio,
      userProfile,
    ],
  );

  const processScanRef = useRef(processEmployeeScan);
  useEffect(() => {
    processScanRef.current = processEmployeeScan;
  }, [processEmployeeScan]);

  // Inline live camera scanner (QR Code + 1D Barcode simultaneously with USB input)
  useEffect(() => {
    if (!cameraEnabled) {
      setCameraError(null);
      return;
    }

    let active = true;
    setCameraError(null);

    const startCamera = async () => {
      try {
        const scanner = new Html5Qrcode(cameraElementId);
        cameraScannerRef.current = scanner;
        await scanner.start(
          { facingMode: 'environment' },
          {
            fps: 10,
            qrbox: { width: 260, height: 150 },
          },
          (decodedText) => {
            if (!active) return;
            const normalized = normalizeScannedEmployeeCode(decodedText);
            if (!normalized) return;
            const nowMs = Date.now();
            // Frame dedupe lock (2.8s) so holding card in view doesn't spam scans
            if (
              lastCameraScanRef.current.code === normalized &&
              nowMs - lastCameraScanRef.current.at < 2800
            ) {
              return;
            }
            lastCameraScanRef.current = { code: normalized, at: nowMs };
            void processScanRef.current(normalized);
          },
          () => {
            // Ignore per-frame scan misses
          },
        );
      } catch (err) {
        if (!active) return;
        setCameraError(
          err instanceof Error
            ? `Kamera belum aktif (${err.message}). Scanner USB & input manual tetap aktif.`
            : 'Kamera tidak tersedia. Scanner USB & input manual tetap aktif.',
        );
      }
    };

    const timer = window.setTimeout(() => {
      void startCamera();
    }, 120);

    return () => {
      active = false;
      window.clearTimeout(timer);
      const instance = cameraScannerRef.current;
      cameraScannerRef.current = null;
      if (instance) {
        instance
          .stop()
          .then(() => instance.clear())
          .catch(() => {
            // Safe cleanup when camera failed to initialize
          });
      }
    };
  }, [cameraEnabled, cameraElementId]);

  // Auto-submit on recognized cached ID OR standard KRY-XXXX pattern (hardware scanner without Enter)
  useEffect(() => {
    const code = normalizeScannedEmployeeCode(scanInput);
    if (!code) return;
    const matchesPattern = /^KRY-\d{4,}$/.test(code);
    const isCached = employeeCacheRef.current.has(code);
    if (!matchesPattern && !isCached) return;

    const timer = window.setTimeout(() => {
      void processEmployeeScan(code);
    }, 140);
    return () => window.clearTimeout(timer);
  }, [scanInput, processEmployeeScan]);

  const dateDisplay = now.toLocaleDateString('id-ID', {
    timeZone: 'Asia/Jakarta',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });

  return (
    <div
      onClick={(e) => {
        if ((e.target as HTMLElement).closest('button, input') === null) {
          focusScannerInput();
        }
      }}
      className={
        isStandaloneKiosk
          ? 'min-h-screen bg-slate-50 flex flex-col justify-between p-4 sm:p-8'
          : 'space-y-6'
      }
    >
      {/* Top Bar only in standalone Kiosk mode for the dedicated Attendance user */}
      {isStandaloneKiosk && (
        <header className="max-w-4xl w-full mx-auto flex items-center justify-between gap-4 pb-4 border-b border-slate-200">
          <div className="flex items-center gap-3 min-w-0">
            <GudangInBrand theme="light" size="sm" showTagline={true} />
            {storeProfile?.name && (
              <span className="hidden sm:inline-flex items-center px-2.5 py-1 rounded-md bg-slate-100 border border-slate-200 text-xs font-semibold text-slate-700 truncate">
                Kiosk · {storeProfile.name}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={() => void signOutUser()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-600 bg-white border border-slate-200 rounded-lg hover:text-slate-900 hover:bg-slate-100 cursor-pointer"
          >
            <LogOut className="w-3.5 h-3.5" />
            Keluar Akun
          </button>
        </header>
      )}

      {/* Main Dual-Input Scanner Kiosk */}
      <div className="max-w-3xl w-full mx-auto my-auto space-y-6 py-4">
        <div className="bg-white border border-slate-200 rounded-xl p-6 sm:p-8 text-center">
          <div className="flex items-center justify-between gap-2 mb-2">
            <p className="text-xs font-medium text-slate-500 text-left">
              {dateDisplay} ·{' '}
              <span
                className={
                  serverTimeSynced ? 'text-emerald-700 font-semibold' : 'text-slate-500'
                }
              >
                {serverTimeSynced
                  ? 'Waktu Server Firestore Aktif'
                  : 'Menyinkronkan Waktu Server...'}
              </span>
            </p>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => setSoundEnabled((v) => !v)}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-slate-700 bg-slate-100 border border-slate-200 rounded-lg hover:bg-slate-200 cursor-pointer"
                title={soundEnabled ? 'Bisukan suara kiosk' : 'Aktifkan suara kiosk'}
              >
                {soundEnabled ? (
                  <Volume2 className="w-3.5 h-3.5 text-emerald-700" />
                ) : (
                  <VolumeX className="w-3.5 h-3.5 text-slate-500" />
                )}
                <span className="hidden sm:inline">
                  {soundEnabled ? 'Suara Aktif' : 'Suara Mati'}
                </span>
              </button>
              <button
                type="button"
                onClick={() => setCameraEnabled((v) => !v)}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-semibold rounded-lg border cursor-pointer ${
                  cameraEnabled
                    ? 'bg-orange-50 text-orange-800 border-orange-200 hover:bg-orange-100'
                    : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                }`}
              >
                {cameraEnabled ? (
                  <>
                    <Camera className="w-3.5 h-3.5" />
                    Kamera Aktif
                  </>
                ) : (
                  <>
                    <CameraOff className="w-3.5 h-3.5" />
                    Aktifkan Kamera
                  </>
                )}
              </button>
            </div>
          </div>

          <p className="mt-2 text-5xl sm:text-6xl font-bold font-mono text-slate-900 tracking-tight tabular-nums">
            {getLocalTimeHHMMSS(now)}
          </p>

          <div className="mt-4 inline-flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-xs text-slate-600">
            <span className="inline-flex items-center gap-1.5">
              <Clock className="w-3.5 h-3.5 text-orange-600" />
              Jam Normal:{' '}
              <strong className="font-mono text-slate-900 tabular-nums">
                {attendanceConfig.workStartTime} – {attendanceConfig.workEndTime}
              </strong>
            </span>
            <span aria-hidden="true">·</span>
            <span>
              Jeda Lembur:{' '}
              <strong className="font-mono text-slate-900 tabular-nums">
                {attendanceConfig.overtimeBufferMinutes ?? 15} mnt
              </strong>
            </span>
            <span aria-hidden="true">·</span>
            <span>
              Cooldown Scan:{' '}
              <strong className="font-mono text-slate-900 tabular-nums">
                {attendanceConfig.doubleScanCooldownMinutes ?? 5} mnt
              </strong>
            </span>
          </div>

          {/* Dual-Input Area: Live Camera + USB/Keyboard Auto-Focus Input */}
          <div className="mt-6 grid grid-cols-1 md:grid-cols-12 gap-5 items-center text-left">
            {cameraEnabled && (
              <div className="md:col-span-5">
                <div
                  id={cameraElementId}
                  className="w-full min-h-[200px] bg-slate-950 rounded-xl overflow-hidden border border-slate-200 flex items-center justify-center"
                />
                {cameraError ? (
                  <p className="mt-2 text-[11px] text-amber-700 leading-relaxed">
                    {cameraError}
                  </p>
                ) : (
                  <p className="mt-1.5 text-[11px] text-slate-500 text-center">
                    Arahkan QR Code atau Barcode Code128 ke kamera.
                  </p>
                )}
              </div>
            )}

            <form
              onSubmit={(e) => {
                e.preventDefault();
                void processEmployeeScan(scanInput);
              }}
              className={cameraEnabled ? 'md:col-span-7' : 'md:col-span-12 max-w-xl mx-auto w-full'}
            >
              <label
                htmlFor="kiosk-scanner-input"
                className="block text-sm font-semibold text-slate-800 mb-2"
              >
                Scanner USB / Keyboard atau Ketik ID Karyawan
              </label>
              <div className="relative flex gap-2">
                <div className="relative flex-1">
                  <ScanLine className="w-5 h-5 text-orange-600 absolute left-4 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    id="kiosk-scanner-input"
                    ref={inputRef}
                    type="text"
                    autoFocus
                    autoComplete="off"
                    value={scanInput}
                    disabled={submitting}
                    onChange={(e) =>
                      setScanInput(e.target.value.replace(/\s+/g, '').toUpperCase())
                    }
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void processEmployeeScan(scanInput);
                      }
                    }}
                    onBlur={() => {
                      window.setTimeout(() => {
                        const active = document.activeElement;
                        if (!active || active.tagName === 'BODY') {
                          inputRef.current?.focus();
                        }
                      }, 150);
                    }}
                    placeholder="Scan Barcode / Ketik ID (KRY-1024)..."
                    className="w-full pl-12 pr-4 py-3.5 text-base sm:text-lg font-mono uppercase tracking-wider text-slate-900 bg-slate-50 border-2 border-slate-300 rounded-xl focus:outline-none focus:border-orange-600 focus:bg-white transition-colors"
                  />
                </div>
                <button
                  type="submit"
                  disabled={submitting || !scanInput.trim()}
                  className="px-5 py-3.5 text-sm font-semibold text-white bg-orange-600 rounded-xl hover:bg-orange-700 disabled:opacity-50 shrink-0 cursor-pointer"
                >
                  Proses
                </button>
              </div>
              <p className="mt-2 text-xs text-slate-500">
                Kamera &amp; scanner USB aktif bersamaan. Tekan Enter atau tempel kartu untuk mencatat masuk/pulang.
              </p>
            </form>
          </div>

          {/* Latest Scan Result Banner */}
          {lastResult && (
            <div
              className={`mt-6 p-4 sm:p-5 rounded-xl border text-left flex items-start gap-3.5 ${
                lastResult.status === 'success'
                  ? 'bg-emerald-50 border-emerald-200'
                  : 'bg-red-50 border-red-200'
              }`}
            >
              {lastResult.status === 'success' ? (
                <CheckCircle2 className="w-6 h-6 text-emerald-600 shrink-0 mt-0.5" />
              ) : (
                <XCircle className="w-6 h-6 text-red-600 shrink-0 mt-0.5" />
              )}
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p
                    className={`text-sm font-bold ${
                      lastResult.status === 'success'
                        ? 'text-emerald-900'
                        : 'text-red-900'
                    }`}
                  >
                    {lastResult.actionLabel}
                  </p>
                  <span className="font-mono text-sm font-bold text-slate-900 tabular-nums">
                    {lastResult.timeRecorded}
                  </span>
                </div>
                <p className="mt-1 text-base font-bold text-slate-900">
                  {lastResult.employeeName}{' '}
                  <span className="font-mono text-xs font-medium text-slate-600">
                    ({lastResult.employeeCode})
                  </span>
                </p>
                <p className="mt-0.5 text-xs text-slate-700">{lastResult.detail}</p>
              </div>
            </div>
          )}
        </div>

        {/* Today's Attendance Strip */}
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-5 py-3 border-b border-slate-200 flex items-center justify-between">
            <h3 className="text-sm font-semibold text-slate-900">
              Presensi Hari Ini ({todayLogs.length} karyawan)
            </h3>
            <span className="text-xs font-mono text-slate-500">{todayKey}</span>
          </div>
          {todayLogs.length === 0 ? (
            <div className="p-6 text-center text-xs text-slate-500">
              Belum ada karyawan yang melakukan scan absensi hari ini.
            </div>
          ) : (
            <div className="divide-y divide-slate-100 max-h-56 overflow-y-auto">
              {todayLogs.map((log) => (
                <div
                  key={log.id}
                  className="px-5 py-2.5 flex items-center justify-between gap-3 text-sm"
                >
                  <div className="min-w-0">
                    <p className="font-semibold text-slate-900 truncate">
                      {log.employeeName}
                    </p>
                    <p className="text-xs font-mono text-slate-500">
                      {log.employeeCode}
                      {log.status === 'izin' && ' · Izin'}
                      {log.status === 'sakit' && ' · Sakit'}
                    </p>
                  </div>
                  <div className="text-right font-mono text-xs tabular-nums shrink-0">
                    <p className="text-slate-900">
                      {log.status === 'izin' || log.status === 'sakit' ? (
                        <span className="font-sans font-semibold text-slate-600">
                          {log.status === 'izin' ? 'Izin' : 'Sakit'}
                        </span>
                      ) : (
                        <>
                          Masuk: <strong>{log.checkInTime}</strong> · Pulang:{' '}
                          <strong>{log.checkOutTime || '—'}</strong>
                        </>
                      )}
                    </p>
                    {log.overtimeMinutes > 0 && (
                      <p className="text-amber-700 font-semibold">
                        Lembur {log.overtimeHours} jam ({formatRupiah(log.overtimePay)})
                      </p>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {isStandaloneKiosk && (
        <footer className="max-w-4xl w-full mx-auto pt-4 text-center text-xs text-slate-400">
          GudangIn · Urusan Stok &amp; Packing Tinggal GudangIn aja
        </footer>
      )}
    </div>
  );
}
