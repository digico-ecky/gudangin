import { useEffect, useRef, useState } from 'react';
import {
  Building2,
  Eye,
  EyeOff,
  Lock,
  LogOut,
  PackageCheck,
  RefreshCw,
  ShieldCheck,
  User,
  UserCheck,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { normalizeUsername, SUPERADMIN_USERNAME } from '../lib/utils';
import { GudangInBrand } from './GudangInBrand';

interface StoreLoginGreeting {
  storeName: string;
  role?: 'admin' | 'staff' | 'attendance';
}

export function LoginScreen() {
  const {
    firebaseUser,
    loadingAuthAction,
    authError,
    needsEmailPasswordSetup,
    accessDeniedReason,
    deviceBlockedReason,
    adminDeviceTransferChallenge,
    signInWithCredentials,
    transferAdminDeviceSession,
    cancelAdminDeviceTransfer,
    signOutUser,
    refreshProfile,
  } = useAuth();

  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [transferPassword, setTransferPassword] = useState('');
  const [selectedReplaceSessionId, setSelectedReplaceSessionId] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showTransferPassword, setShowTransferPassword] = useState(false);
  const [matchedStore, setMatchedStore] = useState<StoreLoginGreeting | null>(null);
  const [needsBootstrap, setNeedsBootstrap] = useState(false);
  const lookupCacheRef = useRef<Map<string, StoreLoginGreeting | null>>(new Map());

  useEffect(() => {
    let active = true;
    void fetch('/api/auth/bootstrap-status')
      .then((res) => res.json())
      .then((data: { needsBootstrap?: boolean }) => {
        if (active && data.needsBootstrap) {
          setNeedsBootstrap(true);
        }
      })
      .catch(() => {
        // Ignore transient error
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (adminDeviceTransferChallenge?.activeSessions?.length) {
      setSelectedReplaceSessionId(adminDeviceTransferChallenge.activeSessions[0].sessionId);
    } else {
      setSelectedReplaceSessionId('');
    }
  }, [adminDeviceTransferChallenge]);

  useEffect(() => {
    const clean = normalizeUsername(username);
    if (clean.length < 2 || clean === SUPERADMIN_USERNAME || username.includes('@')) {
      setMatchedStore(null);
      return;
    }

    if (lookupCacheRef.current.has(clean)) {
      setMatchedStore(lookupCacheRef.current.get(clean) || null);
      return;
    }

    let cancelled = false;
    const timer = window.setTimeout(async () => {
      try {
        const res = await fetch(
          `/api/auth/username-lookup/${encodeURIComponent(clean)}`,
        );
        if (cancelled) return;
        const data = (await res.json()) as {
          found?: boolean;
          storeName?: string;
          role?: 'admin' | 'staff' | 'attendance';
        };
        if (data.found && data.storeName) {
          const result = {
            storeName: data.storeName.trim(),
            role: data.role,
          };
          lookupCacheRef.current.set(clean, result);
          setMatchedStore(result);
        } else {
          lookupCacheRef.current.set(clean, null);
          setMatchedStore(null);
        }
      } catch {
        if (!cancelled) setMatchedStore(null);
      }
    }, 250);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [username]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await signInWithCredentials(username, password);
  };

  const roleGreetingPrefix =
    matchedStore?.role === 'staff'
      ? 'Halo Staff'
      : matchedStore?.role === 'attendance'
        ? 'Halo Absensi'
        : 'Halo Admin';

  return (
    <div className="min-h-screen bg-slate-50 flex flex-col justify-center p-4 sm:p-8">
      <div className="max-w-5xl w-full mx-auto bg-white border border-slate-200 rounded-xl overflow-hidden grid grid-cols-1 lg:grid-cols-12 items-stretch">
        {/* Left Visual Column */}
        <div className="lg:col-span-6 bg-slate-900 relative min-h-[280px] lg:min-h-[560px] flex flex-col justify-between p-6 sm:p-8 text-white overflow-hidden">
          <img
            src="/src/assets/images/login_warehouse_hero_1796615316422.jpg"
            alt="Meja packing stok barang dan scanner barcode gudang"
            className="absolute inset-0 w-full h-full object-cover object-center"
          />
          <div
            className="absolute inset-0 bg-gradient-to-t from-slate-950/90 via-slate-900/45 to-slate-950/35"
            aria-hidden="true"
          />

          <div className="relative z-10 flex items-center justify-between">
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-md bg-slate-950/75 border border-white/15 text-[11px] font-semibold tracking-wide text-orange-300 backdrop-blur-xs">
              Platform Operasional UMKM &amp; Gudang
            </span>
          </div>

          <div className="relative z-10 pt-4 border-t border-white/15">
            <p className="text-xs font-semibold tracking-wide text-[#F97316]">
              Multi-Toko · Barcode 1D · Scan Resi · Absensi QR
            </p>
            <p className="mt-1.5 text-sm sm:text-base font-medium text-white leading-snug text-balance">
              Kontrol stok barang, resi, cetak stiker barcode 1D, hingga rekap karyawan dalam satu workspace cepat
            </p>
          </div>
        </div>

        {/* Right Sign-In / Access Status Column */}
        <div className="lg:col-span-6 p-6 sm:p-10 flex flex-col justify-between">
          <div>
            <GudangInBrand theme="light" size="lg" showTagline={true} />

            {matchedStore ? (
              <div className="mt-7 p-4 rounded-xl bg-orange-50/90 border border-orange-200 flex items-start gap-3">
                <div className="w-9 h-9 rounded-lg bg-orange-600 text-white flex items-center justify-center shrink-0 mt-0.5">
                  <Building2 className="w-5 h-5" />
                </div>
                <div className="min-w-0">
                  <h1 className="text-xl sm:text-2xl font-bold text-slate-900 tracking-tight leading-snug break-words">
                    {roleGreetingPrefix}{' '}
                    <span className="text-orange-600">{matchedStore.storeName}</span>
                  </h1>
                  <p className="mt-0.5 text-xs sm:text-sm text-slate-600">
                    Masukkan username dan password akun toko kamu
                  </p>
                </div>
              </div>
            ) : (
              <>
                <h1 className="mt-8 text-2xl sm:text-3xl font-bold text-slate-900 tracking-tight text-balance">
                  Masuk ke Sistem Operasional Toko
                </h1>
                <p className="mt-2 text-sm text-slate-600 leading-relaxed">
                  Masukkan username dan password akun toko kamu
                </p>
              </>
            )}

            {deviceBlockedReason && (
              <div className="mt-5 p-4 rounded-lg border border-red-300 bg-red-50">
                <p className="text-xs font-bold text-red-900">
                  Informasi Sesi Perangkat
                </p>
                <p className="mt-1 text-xs text-red-800 leading-relaxed">
                  {deviceBlockedReason}
                </p>
              </div>
            )}

            {firebaseUser && adminDeviceTransferChallenge ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void transferAdminDeviceSession(
                    transferPassword,
                    selectedReplaceSessionId,
                  );
                }}
                className="mt-6 p-5 rounded-xl border border-orange-300 bg-orange-50/70 space-y-4"
              >
                <div>
                  <p className="text-sm font-bold text-slate-900">
                    Batas Maksimal 3 Perangkat Admin Tercapai
                  </p>
                  <p className="mt-1 text-xs text-slate-700 leading-relaxed">
                    Akun Admin{' '}
                    <span className="font-mono font-semibold text-slate-900">
                      {adminDeviceTransferChallenge.username}
                    </span>{' '}
                    ({adminDeviceTransferChallenge.displayName}) saat ini sedang aktif di{' '}
                    <strong>{adminDeviceTransferChallenge.activeSessions.length} perangkat</strong>.
                    Pilih salah satu sesi yang ingin dikeluarkan dan masukkan ulang password untuk masuk dari perangkat ini:
                  </p>
                </div>

                {adminDeviceTransferChallenge.activeSessions.length > 0 && (
                  <div className="space-y-1.5">
                    {adminDeviceTransferChallenge.activeSessions.map((sess, idx) => (
                      <label
                        key={sess.sessionId}
                        className={`flex items-center justify-between gap-2 p-2.5 rounded-lg border text-xs cursor-pointer transition-colors ${
                          selectedReplaceSessionId === sess.sessionId
                            ? 'bg-white border-orange-500 text-slate-900'
                            : 'bg-white/60 border-orange-200 text-slate-700 hover:bg-white'
                        }`}
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <input
                            type="radio"
                            name="replace-session"
                            value={sess.sessionId}
                            checked={selectedReplaceSessionId === sess.sessionId}
                            onChange={() => setSelectedReplaceSessionId(sess.sessionId)}
                            className="accent-orange-600"
                          />
                          <span className="font-semibold truncate">
                            Perangkat {idx + 1}: {sess.deviceLabel}
                          </span>
                        </div>
                        <span className="text-[11px] font-mono text-slate-500 shrink-0">
                          {new Date(sess.lastSeenAt).toLocaleTimeString('id-ID', {
                            timeZone: 'Asia/Jakarta',
                            hour: '2-digit',
                            minute: '2-digit',
                          })}{' '}
                          WIB
                        </span>
                      </label>
                    ))}
                  </div>
                )}

                <div>
                  <label
                    htmlFor="transfer-password"
                    className="block text-xs font-semibold text-slate-700 mb-1.5"
                  >
                    Verifikasi Ulang Password Admin Toko
                  </label>
                  <div className="relative">
                    <Lock className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                    <input
                      id="transfer-password"
                      type={showTransferPassword ? 'text' : 'password'}
                      required
                      autoFocus
                      autoComplete="current-password"
                      value={transferPassword}
                      onChange={(e) => setTransferPassword(e.target.value)}
                      placeholder="Masukkan ulang password akun Anda"
                      className="w-full pl-10 pr-10 py-2.5 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
                    />
                    <button
                      type="button"
                      onClick={() => setShowTransferPassword((prev) => !prev)}
                      className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 cursor-pointer"
                      aria-label={showTransferPassword ? 'Sembunyikan password' : 'Lihat password'}
                    >
                      {showTransferPassword ? (
                        <EyeOff className="w-4 h-4" />
                      ) : (
                        <Eye className="w-4 h-4" />
                      )}
                    </button>
                  </div>
                </div>

                {authError && (
                  <p className="text-xs font-medium text-red-600">{authError}</p>
                )}

                <div className="flex flex-col sm:flex-row gap-2">
                  <button
                    type="submit"
                    disabled={loadingAuthAction || !transferPassword}
                    className="flex-1 min-h-[42px] inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-semibold text-white bg-orange-600 rounded-lg hover:bg-orange-700 disabled:opacity-60 transition-colors cursor-pointer"
                  >
                    {loadingAuthAction
                      ? 'Mengganti Sesi...'
                      : 'Ganti Sesi Terpilih & Masuk'}
                  </button>
                  <button
                    type="button"
                    disabled={loadingAuthAction}
                    onClick={() => {
                      setTransferPassword('');
                      void cancelAdminDeviceTransfer();
                    }}
                    className="inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 transition-colors cursor-pointer"
                  >
                    <LogOut className="w-4 h-4" />
                    Batal
                  </button>
                </div>
              </form>
            ) : firebaseUser && accessDeniedReason ? (
              <div className="mt-6 p-4 rounded-lg border border-amber-300 bg-amber-50">
                <p className="text-sm font-semibold text-amber-900">
                  Akses Akun Tidak Aktif
                </p>
                <p className="mt-1 text-sm text-amber-800">
                  {accessDeniedReason}
                </p>
                <div className="mt-4 flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => void refreshProfile()}
                    className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-slate-900 rounded-lg hover:bg-slate-800 transition-colors cursor-pointer"
                  >
                    <RefreshCw className="w-4 h-4" />
                    Periksa Ulang
                  </button>
                  <button
                    type="button"
                    onClick={() => void signOutUser()}
                    className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 transition-colors cursor-pointer"
                  >
                    <LogOut className="w-4 h-4" />
                    Ganti Akun
                  </button>
                </div>
              </div>
            ) : (
              <form onSubmit={(e) => void handleSubmit(e)} className="mt-7 space-y-4">
                <div>
                  <label
                    htmlFor="login-username"
                    className="block text-xs font-semibold text-slate-700 mb-1.5"
                  >
                    Username
                  </label>
                  <div className="relative">
                    <User className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                    <input
                      id="login-username"
                      type="text"
                      required
                      autoComplete="username"
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                      placeholder="Masukkan username (mis. admin)"
                      className="w-full pl-10 pr-3.5 py-2.5 text-sm bg-slate-50 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500 focus:bg-white"
                    />
                  </div>
                </div>

                <div>
                  <label
                    htmlFor="login-password"
                    className="block text-xs font-semibold text-slate-700 mb-1.5"
                  >
                    Password
                  </label>
                  <div className="relative">
                    <Lock className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                    <input
                      id="login-password"
                      type={showPassword ? 'text' : 'password'}
                      required
                      autoComplete="current-password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="Masukkan password"
                      className="w-full pl-10 pr-10 py-2.5 text-sm bg-slate-50 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500 focus:bg-white"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((prev) => !prev)}
                      className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 cursor-pointer"
                      aria-label={showPassword ? 'Sembunyikan password' : 'Lihat password'}
                    >
                      {showPassword ? (
                        <EyeOff className="w-4 h-4" />
                      ) : (
                        <Eye className="w-4 h-4" />
                      )}
                    </button>
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={loadingAuthAction}
                  className="w-full min-h-[46px] inline-flex items-center justify-center gap-2 px-5 py-3 text-sm font-semibold text-white bg-orange-600 rounded-lg hover:bg-orange-700 disabled:opacity-60 transition-colors cursor-pointer"
                >
                  {loadingAuthAction ? 'Memproses...' : 'Masuk'}
                </button>

                {authError && (
                  <p className="text-xs font-medium text-red-600">{authError}</p>
                )}

                {(needsBootstrap || needsEmailPasswordSetup) && (
                  <div className="p-3.5 rounded-lg border border-orange-200 bg-orange-50 text-xs text-slate-700 space-y-1">
                    <p className="font-semibold text-orange-900">
                      Setup Awal Superadmin
                    </p>
                    <p>
                      Belum ada akun Superadmin terdaftar. Masukkan username{' '}
                      <span className="font-mono font-semibold text-slate-900">admin</span>{' '}
                      dan buat password baru (minimal 6 karakter) untuk mengaktifkan akses awal.
                    </p>
                  </div>
                )}
              </form>
            )}
          </div>

          <div className="mt-8 pt-6 border-t border-slate-200 grid grid-cols-1 sm:grid-cols-3 gap-4 text-xs text-slate-600">
            <div className="flex items-start gap-2">
              <ShieldCheck className="w-4 h-4 text-slate-500 shrink-0 mt-0.5" />
              <div>
                <p className="font-semibold text-slate-800">Admin</p>
                <p>Dashboard, master barang, cetak barcode, laporan, karyawan &amp; user.</p>
              </div>
            </div>
            <div className="flex items-start gap-2">
              <PackageCheck className="w-4 h-4 text-slate-500 shrink-0 mt-0.5" />
              <div>
                <p className="font-semibold text-slate-800">Staff Gudang</p>
                <p>Scan barang masuk &amp; scan resi keluar.</p>
              </div>
            </div>
            <div className="flex items-start gap-2">
              <UserCheck className="w-4 h-4 text-slate-500 shrink-0 mt-0.5" />
              <div>
                <p className="font-semibold text-slate-800">User Absensi</p>
                <p>Khusus 1 menu Kiosk scan ID karyawan.</p>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
