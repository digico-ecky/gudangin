import { useEffect, useMemo, useState } from 'react';
import {
  getCountFromServer,
  query,
  where,
} from './lib/db';
import {
  AlertTriangle,
  BarChart3,
  Boxes,
  Building2,
  Clock,
  Database,
  FileSignature,
  IdCard,
  LayoutDashboard,
  LogOut,
  Menu,
  PackagePlus,
  Printer,
  ScanLine,
  ShieldAlert,
  ShoppingCart,
  Store,
  Users,
  Wallet,
  X,
} from 'lucide-react';
import { ErrorBoundary } from './components/ErrorBoundary';
import { GudangInBrand } from './components/GudangInBrand';
import { LoginScreen } from './components/LoginScreen';
import { QuotaMonitorPanel } from './components/QuotaMonitorPanel';
import { AuthProvider, useAuth } from './context/AuthContext';
import {
  type CachedStoreSummary,
  loadSuperadminStoresSessionCache,
} from './lib/contractStorage';
import { flushPendingReads, trackReads } from './lib/quotaTracker';
import { storeProductsCol } from './lib/storeRefs';
import { formatDateShortID } from './lib/utils';
import { AttendanceKioskView } from './views/AttendanceKioskView';
import { AttendanceManagementView } from './views/AttendanceManagementView';
import { BarcodePrintView } from './views/BarcodePrintView';
import { ContractGeneratorView } from './views/ContractGeneratorView';
import { DashboardView } from './views/DashboardView';
import { EmployeesAndCardsView } from './views/EmployeesAndCardsView';
import { ProductsView } from './views/ProductsView';
import { ResellersView } from './views/ResellersView';
import { SalesEntryView } from './views/SalesEntryView';
import { SalesReportView } from './views/SalesReportView';
import { StockDebtView } from './views/StockDebtView';
import { StockInView } from './views/StockInView';
import { SuperadminStoresView } from './views/SuperadminStoresView';
import { UsersManagementView } from './views/UsersManagementView';

type AdminTab =
  | 'stores'
  | 'contract'
  | 'dashboard'
  | 'products'
  | 'barcode'
  | 'sales'
  | 'stockIn'
  | 'resellers'
  | 'stockDebt'
  | 'reports'
  | 'employees'
  | 'attendanceAdmin'
  | 'kiosk'
  | 'users'
  | 'quotaMonitor';

function AppWorkspace() {
  const {
    firebaseUser,
    userProfile,
    storeProfile,
    isSuperAdmin,
    graceLockInfo,
    authReady,
    signOutUser,
  } = useAuth();

  const [activeTab, setActiveTab] = useState<AdminTab>('dashboard');
  const [staffTab, setStaffTab] = useState<'sales' | 'stockIn'>('sales');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [prefillRestockBarcode, setPrefillRestockBarcode] = useState('');
  const [debtProductFilter, setDebtProductFilter] = useState<{
    id: string;
    name: string;
  } | null>(null);
  const [lowStockCount, setLowStockCount] = useState(0);
  const [superadminStoresCache, setSuperadminStoresCache] = useState<CachedStoreSummary[]>(() =>
    loadSuperadminStoresSessionCache(),
  );

  const role = userProfile?.role;
  const uid = userProfile?.uid;
  const storeId = userProfile?.storeId || '';
  const hasStok = Boolean(storeProfile?.features?.stok);
  const hasAbsensi = Boolean(storeProfile?.features?.absensi);

  const allowedTabs = useMemo<AdminTab[]>(() => {
    if (isSuperAdmin) {
      return ['stores', 'contract', 'quotaMonitor'];
    }
    const list: AdminTab[] = [];
    if (hasStok) {
      list.push('dashboard', 'products', 'barcode', 'sales', 'stockIn');
      if (role === 'admin') {
        list.push('resellers', 'stockDebt');
      }
      list.push('reports');
    }
    if (hasAbsensi) {
      list.push('employees', 'attendanceAdmin', 'kiosk');
    }
    list.push('users');
    return list;
  }, [isSuperAdmin, hasStok, hasAbsensi, role]);

  // Keep activeTab valid for current role & store package
  useEffect(() => {
    if (!authReady || !userProfile) return;
    if (!allowedTabs.includes(activeTab)) {
      setActiveTab(allowedTabs[0]);
    }
  }, [authReady, userProfile, allowedTabs, activeTab]);

  // Lightweight 1-aggregation-read badge check ONLY for store admins with Stok module active
  useEffect(() => {
    if (
      !authReady ||
      !uid ||
      role !== 'admin' ||
      isSuperAdmin ||
      !storeId ||
      !hasStok ||
      graceLockInfo
    ) {
      setLowStockCount(0);
      return;
    }
    let active = true;
    const fetchLowStockBadge = async () => {
      try {
        const snap = await getCountFromServer(
          query(storeProductsCol(storeId), where('isLowStock', '==', true)),
        );
        if (!active) return;
        setLowStockCount(snap.data().count || 0);
        trackReads(1);
      } catch {
        // Ignore non-critical badge error
      }
    };
    void fetchLowStockBadge();
    return () => {
      active = false;
    };
  }, [authReady, uid, role, isSuperAdmin, storeId, hasStok, graceLockInfo, activeTab]);

  // Flush pending buffered reads cleanly when user closes/hides tab
  useEffect(() => {
    const handleVisibility = () => {
      if (document.visibilityState === 'hidden' && uid) {
        void flushPendingReads(true);
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, [uid]);

  if (!authReady) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
        <div className="text-center space-y-3">
          <div className="flex justify-center">
            <GudangInBrand theme="light" size="lg" showTagline={true} />
          </div>
          <p className="text-xs font-medium text-slate-500">
            Memeriksa sesi akun...
          </p>
        </div>
      </div>
    );
  }

  if (!firebaseUser || !userProfile) {
    return <LoginScreen />;
  }

  // Strict Grace Period ("Masa Tenggang") lockout for ALL store users (Admin Toko, Staff, Absensi)
  if (!isSuperAdmin && graceLockInfo) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-4 sm:p-6">
        <div className="max-w-md w-full bg-white border border-rose-200 rounded-xl p-6 sm:p-8 text-center space-y-4">
          <div className="w-12 h-12 rounded-xl bg-rose-50 border border-rose-200 text-rose-600 flex items-center justify-center mx-auto">
            <ShieldAlert className="w-6 h-6" />
          </div>
          <div>
            <p className="text-xs font-semibold text-rose-600 uppercase tracking-wide">
              {graceLockInfo.storeName}
            </p>
            <h1 className="mt-1.5 text-lg font-bold text-slate-900">
              Akses Toko Ditangguhkan
            </h1>
            <p className="mt-2 text-sm font-medium text-slate-700 leading-relaxed">
              Akun Anda berada di masa tenggang, harap hubungi admin.
            </p>
            {graceLockInfo.expiredAtLabel !== '-' && (
              <p className="mt-2 text-xs font-mono text-slate-500">
                Masa aktif berakhir: {graceLockInfo.expiredAtLabel}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={() => void signOutUser()}
            className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 cursor-pointer"
          >
            <LogOut className="w-4 h-4" />
            Keluar Akun
          </button>
        </div>
      </div>
    );
  }

  // Dedicated 1-menu Kiosk Mode when Attendance account logs in
  if (userProfile.role === 'attendance') {
    if (!hasAbsensi) {
      return (
        <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
          <div className="max-w-md w-full bg-white border border-slate-200 rounded-xl p-6 text-center space-y-4">
            <h1 className="text-base font-bold text-slate-900">
              Fitur Absensi Tidak Aktif
            </h1>
            <p className="text-xs text-slate-600">
              Paket langganan toko {storeProfile?.name || ''} belum mengaktifkan fitur Absensi Karyawan.
            </p>
            <button
              type="button"
              onClick={() => void signOutUser()}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-slate-900 rounded-lg cursor-pointer"
            >
              <LogOut className="w-3.5 h-3.5" />
              Keluar Akun
            </button>
          </div>
        </div>
      );
    }
    return <AttendanceKioskView isStandaloneKiosk={true} />;
  }

  // Staff Gudang restricted mode: Scan Barang Keluar (Resi Shopee), Barang Masuk, & Riwayat Scan
  if (userProfile.role === 'staff') {
    if (!hasStok) {
      return (
        <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
          <div className="max-w-md w-full bg-white border border-slate-200 rounded-xl p-6 text-center space-y-4">
            <h1 className="text-base font-bold text-slate-900">
              Fitur Stok Barang Tidak Aktif
            </h1>
            <p className="text-xs text-slate-600">
              Paket langganan toko {storeProfile?.name || ''} belum mengaktifkan fitur Stok Barang.
            </p>
            <button
              type="button"
              onClick={() => void signOutUser()}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-slate-900 rounded-lg cursor-pointer"
            >
              <LogOut className="w-3.5 h-3.5" />
              Keluar Akun
            </button>
          </div>
        </div>
      );
    }

    return (
      <div className="min-h-screen bg-slate-50 flex flex-col">
        <header className="no-print bg-white border-b border-slate-200 px-4 sm:px-6 py-3 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <GudangInBrand theme="light" size="sm" showTagline={true} />
            {storeProfile?.name && (
              <span className="hidden md:inline-flex items-center px-2.5 py-1 rounded-md bg-slate-100 border border-slate-200 text-xs font-semibold text-slate-700 truncate max-w-[200px]">
                {storeProfile.name}
              </span>
            )}
          </div>
          <div className="flex items-center gap-3">
            <div className="hidden sm:block text-right">
              <p className="text-xs font-semibold text-slate-900">
                {storeProfile?.name ? `Halo Staff ${storeProfile.name}` : userProfile.displayName}
              </p>
              <p className="text-[11px] text-slate-500">
                {userProfile.displayName} · Staff Gudang
              </p>
            </div>
            <button
              type="button"
              onClick={() => void signOutUser()}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-100 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <LogOut className="w-3.5 h-3.5" />
              Keluar
            </button>
          </div>
        </header>

        <main className="max-w-6xl w-full mx-auto p-4 sm:p-6 flex-1 space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h1 className="text-xl font-bold text-slate-900">
                {staffTab === 'sales'
                  ? 'Penjualan & Packing Resi'
                  : 'Barang Masuk (Restok Gudang)'}
              </h1>
              <p className="text-xs text-slate-500 mt-0.5">
                Akses operasional gudang untuk pencatatan penjualan keluar dan stok masuk.
              </p>
            </div>
            <div className="inline-flex items-center gap-1 p-1 bg-white border border-slate-200 rounded-xl self-start">
              <button
                type="button"
                onClick={() => setStaffTab('sales')}
                className={`inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-lg transition-colors cursor-pointer ${
                  staffTab === 'sales'
                    ? 'bg-orange-600 text-white'
                    : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
                }`}
              >
                <ShoppingCart className="w-3.5 h-3.5" />
                Penjualan
              </button>
              <button
                type="button"
                onClick={() => setStaffTab('stockIn')}
                className={`inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-lg transition-colors cursor-pointer ${
                  staffTab === 'stockIn'
                    ? 'bg-slate-900 text-white'
                    : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
                }`}
              >
                <PackagePlus className="w-3.5 h-3.5" />
                Barang Masuk
              </button>
            </div>
          </div>

          {staffTab === 'sales' ? <SalesEntryView /> : <StockInView />}
        </main>
      </div>
    );
  }

  // Admin Workspace (Superadmin OR Store Admin scoped to enabled modules)
  const storeNavItems: Array<{
    id: AdminTab;
    label: string;
    icon: typeof LayoutDashboard;
    section: 'stok' | 'karyawan';
    enabled: boolean;
  }> = [
    { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard, section: 'stok', enabled: hasStok },
    { id: 'products', label: 'Master Barang', icon: Boxes, section: 'stok', enabled: hasStok },
    { id: 'barcode', label: 'Cetak Barcode', icon: Printer, section: 'stok', enabled: hasStok },
    { id: 'sales', label: 'Penjualan', icon: ShoppingCart, section: 'stok', enabled: hasStok },
    { id: 'stockIn', label: 'Barang Masuk', icon: PackagePlus, section: 'stok', enabled: hasStok },
    { id: 'resellers', label: 'Reseller & Channel', icon: Store, section: 'stok', enabled: hasStok && role === 'admin' },
    { id: 'stockDebt', label: 'Hutang Stok', icon: Wallet, section: 'stok', enabled: hasStok && role === 'admin' },
    { id: 'reports', label: 'Laporan Harian', icon: BarChart3, section: 'stok', enabled: hasStok },
    { id: 'employees', label: 'Karyawan & Kartu QR', icon: IdCard, section: 'karyawan', enabled: hasAbsensi },
    { id: 'attendanceAdmin', label: 'Presensi & Lembur', icon: Clock, section: 'karyawan', enabled: hasAbsensi },
    { id: 'kiosk', label: 'Kiosk Absensi', icon: ScanLine, section: 'karyawan', enabled: hasAbsensi },
    { id: 'users', label: 'Manajemen User', icon: Users, section: 'karyawan', enabled: true },
  ];

  const visibleStoreStokItems = storeNavItems.filter((n) => n.section === 'stok' && n.enabled);
  const visibleStoreKaryawanItems = storeNavItems.filter((n) => n.section === 'karyawan' && n.enabled);

  const activeNavMeta = (() => {
    if (activeTab === 'stores') {
      return { id: 'stores' as AdminTab, label: 'Kelola Toko & Langganan' };
    }
    if (activeTab === 'contract') {
      return { id: 'contract' as AdminTab, label: 'Buat Kontrak Kerja Sama' };
    }
    if (activeTab === 'quotaMonitor') {
      return { id: 'quotaMonitor' as AdminTab, label: 'Monitor Kuota & Kapasitas Database' };
    }
    return storeNavItems.find((n) => n.id === activeTab && n.enabled) || {
      id: allowedTabs[0],
      label: 'Workspace Toko',
    };
  })();

  const storeExpDate = storeProfile?.subscriptionExpiresAt?.toDate?.();

  const renderSidebarLinks = (closeOnPick: boolean) => (
    <nav className="flex-1 px-3 py-4 flex flex-col justify-between gap-6 overflow-y-auto">
      {isSuperAdmin ? (
        <div className="space-y-6">
          <div>
            <p className="px-3 text-[11px] font-semibold text-slate-400 mb-2">
              Manajemen Platform SaaS
            </p>
            <div className="space-y-1">
              <button
                type="button"
                onClick={() => {
                  setActiveTab('stores');
                  if (closeOnPick) setMobileMenuOpen(false);
                }}
                className={`w-full flex items-center gap-2.5 px-3 py-2.5 text-sm font-medium rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
                  activeTab === 'stores'
                    ? 'bg-orange-50 text-orange-700 font-semibold'
                    : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
                }`}
              >
                <Building2 className="w-4 h-4 shrink-0" />
                <span className="truncate">Kelola Toko &amp; Paket</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setActiveTab('contract');
                  if (closeOnPick) setMobileMenuOpen(false);
                }}
                className={`w-full flex items-center gap-2.5 px-3 py-2.5 text-sm font-medium rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
                  activeTab === 'contract'
                    ? 'bg-orange-50 text-orange-700 font-semibold'
                    : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
                }`}
              >
                <FileSignature className="w-4 h-4 shrink-0" />
                <span className="truncate">Buat Kontrak</span>
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="space-y-6">
          {visibleStoreStokItems.length > 0 && (
            <div>
              <p className="px-3 text-[11px] font-semibold text-slate-400 mb-2">
                Stok &amp; Penjualan
              </p>
              <div className="space-y-1">
                {visibleStoreStokItems.map((item) => {
                  const Icon = item.icon;
                  const isActive = activeTab === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        if (item.id === 'stockDebt') {
                          setDebtProductFilter(null);
                        }
                        setActiveTab(item.id);
                        if (closeOnPick) setMobileMenuOpen(false);
                      }}
                      className={`w-full flex items-center justify-between gap-2 px-3 py-2.5 text-sm font-medium rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
                        isActive
                          ? 'bg-orange-50 text-orange-700 font-semibold'
                          : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
                      }`}
                    >
                      <span className="flex items-center gap-2.5 truncate">
                        <Icon className="w-4 h-4 shrink-0" />
                        <span className="truncate">{item.label}</span>
                      </span>
                      {item.id === 'dashboard' && lowStockCount > 0 && (
                        <span className="text-xs font-mono font-bold text-red-600 tabular-nums">
                          {lowStockCount}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div>
            <p className="px-3 text-[11px] font-semibold text-slate-400 mb-2">
              Karyawan &amp; Akses
            </p>
            <div className="space-y-1">
              {visibleStoreKaryawanItems.map((item) => {
                const Icon = item.icon;
                const isActive = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setActiveTab(item.id);
                      if (closeOnPick) setMobileMenuOpen(false);
                    }}
                    className={`w-full flex items-center gap-2.5 px-3 py-2.5 text-sm font-medium rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
                      isActive
                        ? 'bg-orange-50 text-orange-700 font-semibold'
                        : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
                    }`}
                  >
                    <Icon className="w-4 h-4 shrink-0" />
                    <span className="truncate">{item.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* Bottom-most Superadmin-only Quota Monitor Menu */}
      {isSuperAdmin && (
        <div className="pt-4 border-t border-slate-200">
          <p className="px-3 text-[11px] font-semibold text-slate-400 mb-2">
            Khusus Superadmin
          </p>
          <button
            type="button"
            onClick={() => {
              setActiveTab('quotaMonitor');
              if (closeOnPick) setMobileMenuOpen(false);
            }}
            className={`w-full flex items-center gap-2.5 px-3 py-2.5 text-sm font-medium rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
              activeTab === 'quotaMonitor'
                ? 'bg-orange-50 text-orange-700 font-semibold'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
            }`}
          >
            <Database className="w-4 h-4 shrink-0" />
            <span className="truncate">Monitor Kuota DB</span>
          </button>
        </div>
      )}
    </nav>
  );

  const mobileBottomItems = isSuperAdmin
    ? [
        { id: 'stores' as AdminTab, label: 'Toko', icon: Building2 },
        { id: 'contract' as AdminTab, label: 'Kontrak', icon: FileSignature },
        { id: 'quotaMonitor' as AdminTab, label: 'Kuota DB', icon: Database },
      ]
    : [
        ...(hasStok
          ? [
              { id: 'dashboard' as AdminTab, label: 'Ringkas', icon: LayoutDashboard },
              { id: 'sales' as AdminTab, label: 'Penjualan', icon: ShoppingCart },
              { id: 'stockIn' as AdminTab, label: 'Masuk', icon: PackagePlus },
              { id: 'reports' as AdminTab, label: 'Laporan', icon: BarChart3 },
            ]
          : [
              ...(hasAbsensi
                ? [
                    { id: 'employees' as AdminTab, label: 'Karyawan', icon: IdCard },
                    { id: 'attendanceAdmin' as AdminTab, label: 'Presensi', icon: Clock },
                    { id: 'kiosk' as AdminTab, label: 'Kiosk', icon: ScanLine },
                  ]
                : []),
              { id: 'users' as AdminTab, label: 'User', icon: Users },
            ]),
      ];

  return (
    <div className="min-h-screen bg-slate-50 flex">
      {/* Desktop Sidebar (256px) */}
      <aside className="no-print hidden lg:flex lg:flex-col lg:w-64 bg-white border-r border-slate-200 shrink-0 sticky top-0 h-screen">
        <div className="px-5 py-4 border-b border-slate-200 space-y-2">
          <GudangInBrand theme="light" size="sm" showTagline={false} />
          <div className="min-w-0">
            <span className="text-xs font-semibold text-slate-800 whitespace-nowrap block truncate">
              {isSuperAdmin ? 'Konsol Pusat SaaS' : storeProfile?.name || 'Workspace Toko'}
            </span>
            {!isSuperAdmin && storeExpDate && (
              <span className="text-[11px] font-mono text-slate-500 block truncate tabular-nums">
                Aktif s/d {formatDateShortID(storeExpDate)}
              </span>
            )}
          </div>
        </div>

        {renderSidebarLinks(false)}

        <div className="p-4 border-t border-slate-200 flex items-center justify-between gap-2">
          <div className="min-w-0">
            <p className="text-xs font-semibold text-slate-900 truncate">
              {userProfile.displayName}
            </p>
            <p className="text-[11px] text-slate-500 truncate">
              {isSuperAdmin ? 'Superadmin Platform' : `Admin · ${storeProfile?.name || 'Toko'}`}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void signOutUser()}
            className="p-2 text-slate-500 hover:text-red-600 rounded-lg hover:bg-slate-100 cursor-pointer shrink-0"
            title="Keluar akun"
          >
            <LogOut className="w-4 h-4" />
          </button>
        </div>
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="no-print fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-slate-900/50"
            onClick={() => setMobileMenuOpen(false)}
          />
          <aside className="relative z-10 w-72 max-w-[85vw] bg-white h-full flex flex-col border-r border-slate-200">
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-2">
              <div className="min-w-0 space-y-1">
                <GudangInBrand theme="light" size="sm" showTagline={false} />
                <p className="text-xs font-semibold text-slate-700 truncate">
                  {isSuperAdmin ? 'Konsol Pusat SaaS' : storeProfile?.name || 'Workspace Toko'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                className="p-2 text-slate-500 hover:text-slate-900 shrink-0"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            {renderSidebarLinks(true)}
            <div className="p-4 border-t border-slate-200 flex items-center justify-between">
              <div className="min-w-0">
                <p className="text-xs font-semibold text-slate-900 truncate">
                  {userProfile.displayName}
                </p>
                <p className="text-[11px] text-slate-500 truncate">
                  {userProfile.username}
                </p>
              </div>
              <button
                type="button"
                onClick={() => void signOutUser()}
                className="p-2 text-slate-500 hover:text-red-600"
              >
                <LogOut className="w-4 h-4" />
              </button>
            </div>
          </aside>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Top Bar */}
        <header className="no-print bg-white border-b border-slate-200 px-4 sm:px-6 py-3 flex items-center justify-between gap-4 sticky top-0 z-30">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="lg:hidden p-2 -ml-1 text-slate-600 hover:text-slate-900 rounded-lg hover:bg-slate-100 shrink-0"
              aria-label="Buka menu navigasi"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="flex items-center gap-3 min-w-0">
              <GudangInBrand theme="light" size="sm" showTagline={true} />
              <div className="hidden md:block h-6 w-px bg-slate-200 shrink-0" aria-hidden="true" />
              <div className="hidden md:block min-w-0">
                {!isSuperAdmin && storeProfile?.name && (
                  <p className="text-[11px] font-semibold text-orange-600 truncate leading-tight">
                    Halo Admin {storeProfile.name}
                  </p>
                )}
                <h1 className="text-sm sm:text-base font-bold text-slate-900 truncate leading-tight">
                  {activeNavMeta.label}
                </h1>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            {!isSuperAdmin && hasStok && lowStockCount > 0 && activeTab !== 'dashboard' && (
              <button
                type="button"
                onClick={() => setActiveTab('dashboard')}
                className="hidden sm:inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-amber-800 bg-amber-50 border border-amber-200 rounded-lg hover:bg-amber-100 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <AlertTriangle className="w-3.5 h-3.5 text-amber-600" />
                {lowStockCount} Stok Menipis
              </button>
            )}

            {!isSuperAdmin && hasStok && (
              <button
                type="button"
                onClick={() => setActiveTab('sales')}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-orange-600 rounded-lg hover:bg-orange-700 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <ShoppingCart className="w-4 h-4" />
                <span>Input Penjualan</span>
              </button>
            )}
          </div>
        </header>

        {/* Viewport Content */}
        <main className="p-4 sm:p-6 pb-20 lg:pb-8 max-w-[1400px] w-full mx-auto flex-1">
          {isSuperAdmin && activeTab === 'stores' && (
            <SuperadminStoresView onStoresCacheChange={setSuperadminStoresCache} />
          )}

          {isSuperAdmin && activeTab === 'contract' && (
            <ContractGeneratorView stores={superadminStoresCache} />
          )}

          {isSuperAdmin && activeTab === 'quotaMonitor' && (
            <QuotaMonitorPanel mode="full" />
          )}

          {!isSuperAdmin && hasStok && activeTab === 'dashboard' && (
            <DashboardView
              onNavigateRestock={(barcode) => {
                setPrefillRestockBarcode(barcode);
                setActiveTab('stockIn');
              }}
              onNavigateProducts={() => setActiveTab('products')}
              onNavigateReports={() => setActiveTab('reports')}
            />
          )}

          {!isSuperAdmin && hasStok && activeTab === 'products' && (
            <ProductsView
              onManageDebt={(product) => {
                setDebtProductFilter({ id: product.id, name: product.name });
                setActiveTab('stockDebt');
              }}
            />
          )}

          {!isSuperAdmin && hasStok && activeTab === 'barcode' && <BarcodePrintView />}

          {!isSuperAdmin && hasStok && activeTab === 'sales' && <SalesEntryView />}

          {!isSuperAdmin && hasStok && activeTab === 'stockIn' && (
            <StockInView
              prefillBarcode={prefillRestockBarcode}
              onClearPrefill={() => setPrefillRestockBarcode('')}
            />
          )}

          {!isSuperAdmin && hasStok && role === 'admin' && activeTab === 'resellers' && (
            <ResellersView />
          )}

          {!isSuperAdmin && hasStok && role === 'admin' && activeTab === 'stockDebt' && (
            <StockDebtView
              initialProductFilter={debtProductFilter}
              onClearProductFilter={() => setDebtProductFilter(null)}
            />
          )}

          {!isSuperAdmin && hasStok && activeTab === 'reports' && <SalesReportView />}

          {!isSuperAdmin && hasAbsensi && activeTab === 'employees' && (
            <EmployeesAndCardsView />
          )}

          {!isSuperAdmin && hasAbsensi && activeTab === 'attendanceAdmin' && (
            <AttendanceManagementView />
          )}

          {!isSuperAdmin && hasAbsensi && activeTab === 'kiosk' && (
            <AttendanceKioskView isStandaloneKiosk={false} />
          )}

          {!isSuperAdmin && activeTab === 'users' && <UsersManagementView />}
        </main>

        {/* Mobile Bottom Quick Nav */}
        <nav
          className={`no-print lg:hidden fixed bottom-0 inset-x-0 bg-white border-t border-slate-200 grid z-30 ${
            mobileBottomItems.length === 2
              ? 'grid-cols-2'
              : mobileBottomItems.length === 3
                ? 'grid-cols-3'
                : 'grid-cols-4'
          }`}
        >
          {mobileBottomItems.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`py-2.5 flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium ${
                  active ? 'text-orange-600 font-semibold' : 'text-slate-500'
                }`}
              >
                <Icon className="w-4 h-4" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>
      </div>
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <AuthProvider>
        <AppWorkspace />
      </AuthProvider>
    </ErrorBoundary>
  );
}
