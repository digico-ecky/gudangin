import { useEffect, useMemo, useRef, useState } from 'react';
import html2pdf from 'html2pdf.js';
import {
  Building2,
  CheckCircle2,
  Download,
  FileText,
  Printer,
  RotateCcw,
  ShieldAlert,
} from 'lucide-react';
import {
  buildContractPdfFilename,
  type CachedStoreSummary,
  formatContractNumber,
  formatIndonesianFullDate,
  formatIndonesianShortDate,
  loadContractProviderProfile,
  loadSuperadminStoresSessionCache,
  PROVIDER_FIXED_ROLE,
  saveContractProviderProfile,
} from '../lib/contractStorage';
import { formatRupiah } from '../lib/utils';

interface ContractGeneratorViewProps {
  stores?: CachedStoreSummary[];
}

type BillingCycle = 'monthly' | 'yearly';
type SetupPaymentScheme = 'lunas' | 'dp50';

const MODULE_STOK_LABEL = 'Modul Stok, Packing Resi, Reseller & Hutang Stok';
const MODULE_ABSENSI_LABEL = 'Modul Absensi QR & Lembur Karyawan';

export function ContractGeneratorView({ stores = [] }: ContractGeneratorViewProps) {
  const previewRef = useRef<HTMLDivElement | null>(null);

  // Use Superadmin stores already in memory or sessionStorage cache (0 extra Firestore reads)
  const availableStores = useMemo<CachedStoreSummary[]>(() => {
    if (stores.length > 0) return stores;
    return loadSuperadminStoresSessionCache();
  }, [stores]);

  const initialProvider = useMemo(() => loadContractProviderProfile(), []);

  // Store selector
  const [selectedStoreId, setSelectedStoreId] = useState('');

  // Metadata Surat
  const [seqCounter, setSeqCounter] = useState<number>(() => initialProvider.lastSeq + 1);
  const [contractNumber, setContractNumber] = useState<string>(() =>
    formatContractNumber(initialProvider.lastSeq + 1),
  );
  const [signingDateText, setSigningDateText] = useState<string>(() =>
    formatIndonesianFullDate(new Date()),
  );
  const [signingShortDate, setSigningShortDate] = useState<string>(() =>
    formatIndonesianShortDate(new Date()),
  );
  const [signingCity, setSigningCity] = useState<string>(
    () => initialProvider.defaultCity || 'Pasuruan',
  );

  // Pihak Pertama (Penyedia Layanan - persisted in localStorage)
  const [providerName, setProviderName] = useState(initialProvider.fullName);
  const [providerNik, setProviderNik] = useState(initialProvider.nik);
  const [providerAddress, setProviderAddress] = useState(initialProvider.address);
  const [bankName, setBankName] = useState(initialProvider.bankName || 'BCA');
  const [bankAccountNumber, setBankAccountNumber] = useState(
    initialProvider.bankAccountNumber,
  );
  const [bankAccountHolder, setBankAccountHolder] = useState(
    initialProvider.bankAccountHolder,
  );

  // Pihak Kedua (Klien)
  const [clientName, setClientName] = useState('');
  const [businessName, setBusinessName] = useState('');
  const [clientNik, setClientNik] = useState('');
  const [businessAddress, setBusinessAddress] = useState('');

  // Pilihan Modul Aktif
  const [moduleStok, setModuleStok] = useState(true);
  const [moduleAbsensi, setModuleAbsensi] = useState(true);
  const [moduleGuardNote, setModuleGuardNote] = useState('');

  // Masa Berlangganan & Skema Biaya
  const [billingCycle, setBillingCycle] = useState<BillingCycle>('monthly');
  const [durationCount, setDurationCount] = useState<number>(1);
  const [setupFee, setSetupFee] = useState<number>(3000000);
  const [setupScheme, setSetupScheme] = useState<SetupPaymentScheme>('dp50');
  const [renewalFee, setRenewalFee] = useState<number>(200000);
  const [skuLimit, setSkuLimit] = useState<number>(100);
  const [trainingSessions, setTrainingSessions] = useState<number>(2);

  // Export UI states
  const [exportingPdf, setExportingPdf] = useState(false);
  const [feedback, setFeedback] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  // Persist Pihak Pertama & lastSeq automatically to localStorage
  useEffect(() => {
    saveContractProviderProfile({
      fullName: providerName,
      nik: providerNik,
      address: providerAddress,
      bankName,
      bankAccountNumber,
      bankAccountHolder,
      defaultCity: signingCity.trim() || 'Pasuruan',
      lastSeq: Math.max(0, seqCounter - 1),
    });
  }, [
    providerName,
    providerNik,
    providerAddress,
    bankName,
    bankAccountNumber,
    bankAccountHolder,
    signingCity,
    seqCounter,
  ]);

  const handlePickRegisteredStore = (storeId: string) => {
    setSelectedStoreId(storeId);
    setFeedback(null);
    if (!storeId) return;

    const found = availableStores.find((s) => s.id === storeId);
    if (!found) return;

    setBusinessName(found.name);
    if (found.adminName) {
      setClientName(found.adminName);
    }
    if (found.city) {
      setSigningCity(found.city);
    }

    const nextStok = Boolean(found.features?.stok);
    const nextAbsensi = Boolean(found.features?.absensi);
    if (nextStok || nextAbsensi) {
      setModuleStok(nextStok);
      setModuleAbsensi(nextAbsensi);
      setModuleGuardNote('');
    }

    if (found.subscriptionPlan === '1_year') {
      setBillingCycle('yearly');
      setDurationCount(1);
    } else if (found.subscriptionPlan === '1_month') {
      setBillingCycle('monthly');
      setDurationCount(1);
    }
  };

  const handleToggleModule = (target: 'stok' | 'absensi', checked: boolean) => {
    if (target === 'stok') {
      if (!checked && !moduleAbsensi) {
        setModuleGuardNote('Minimal 1 modul harus tetap dicentang.');
        return;
      }
      setModuleStok(checked);
    } else {
      if (!checked && !moduleStok) {
        setModuleGuardNote('Minimal 1 modul harus tetap dicentang.');
        return;
      }
      setModuleAbsensi(checked);
    }
    setModuleGuardNote('');
  };

  const handleResetDateToday = () => {
    const now = new Date();
    setSigningDateText(formatIndonesianFullDate(now));
    setSigningShortDate(formatIndonesianShortDate(now));
  };

  const handleSyncNextNumber = (nextSeq: number) => {
    const safeSeq = Math.max(1, Math.floor(nextSeq));
    setSeqCounter(safeSeq);
    setContractNumber(formatContractNumber(safeSeq));
  };

  const handleDownloadPdf = async () => {
    if (!previewRef.current || exportingPdf) return;
    setExportingPdf(true);
    setFeedback(null);

    try {
      const targetEl = previewRef.current;
      const filename = buildContractPdfFilename(
        businessName || clientName || 'Klien',
        contractNumber,
      );

      const worker = html2pdf();
      const options = {
        margin: [10, 8, 10, 8] as [number, number, number, number],
        filename,
        image: { type: 'jpeg' as const, quality: 0.98 },
        html2canvas: {
          scale: 2,
          useCORS: true,
          backgroundColor: '#ffffff',
          logging: false,
          onclone: (clonedDoc: Document) => {
            clonedDoc.documentElement.style.color = '#111827';
            clonedDoc.documentElement.style.backgroundColor = '#ffffff';
            clonedDoc.body.style.color = '#111827';
            clonedDoc.body.style.backgroundColor = '#ffffff';
            const clonedPaper = clonedDoc.getElementById('contract-a4-paper');
            if (clonedPaper) {
              clonedPaper.style.width = '194mm';
              clonedPaper.style.minHeight = 'auto';
              clonedPaper.style.padding = '8mm 10mm';
              clonedPaper.style.margin = '0 auto';
              clonedPaper.style.border = 'none';
              clonedPaper.style.boxShadow = 'none';
              clonedPaper.style.backgroundColor = '#ffffff';
            }
          },
        },
        jsPDF: {
          unit: 'mm',
          format: 'a4' as const,
          orientation: 'portrait' as const,
        },
        pagebreak: {
          mode: ['css', 'legacy'],
          avoid: ['.contract-clause', '.contract-party-box', '.contract-signature-block'],
        },
      };

      await worker
        .set(options as Parameters<typeof worker.set>[0])
        .from(targetEl)
        .save();

      const nextSeq = seqCounter + 1;
      setSeqCounter(nextSeq);
      setContractNumber(formatContractNumber(nextSeq));

      setFeedback({
        type: 'success',
        text: `PDF Kontrak "${filename}" berhasil diunduh. Nomor urut berikutnya otomatis disiapkan (${formatContractNumber(nextSeq)}).`,
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        text:
          err instanceof Error
            ? `Gagal membuat PDF kontrak: ${err.message}`
            : 'Gagal mengekspor PDF kontrak. Silakan gunakan tombol Cetak / Print A4 sebagai cadangan.',
      });
    } finally {
      setExportingPdf(false);
    }
  };

  const handlePrintA4 = () => {
    window.print();
  };

  // Derived legal prose values
  const safeDuration = Math.max(1, Number.isFinite(durationCount) ? Math.floor(durationCount) : 1);
  const periodUnit = billingCycle === 'yearly' ? 'tahun' : 'bulan';
  const periodLabelTitle = billingCycle === 'yearly' ? 'Tahunan' : 'Bulanan';
  const safeSetupFee = Math.max(0, Number.isFinite(setupFee) ? setupFee : 0);
  const safeRenewalFee = Math.max(0, Number.isFinite(renewalFee) ? renewalFee : 0);
  const safeSkuLimit = Math.max(1, Number.isFinite(skuLimit) ? Math.floor(skuLimit) : 100);
  const safeTraining = Math.max(
    1,
    Number.isFinite(trainingSessions) ? Math.floor(trainingSessions) : 2,
  );
  const dpAmount = Math.round(safeSetupFee * 0.5);
  const settlementAmount = Math.max(0, safeSetupFee - dpAmount);

  const displayProviderName = providerName.trim() || '[Nama Lengkap Pihak Pertama]';
  const displayProviderNik = providerNik.trim() || '[NIK Pihak Pertama]';
  const displayProviderAddress =
    providerAddress.trim() || '[Alamat Domisili Pihak Pertama]';
  const displayBankName = bankName.trim() || '[Nama Bank]';
  const displayBankAcc = bankAccountNumber.trim() || '[Nomor Rekening]';
  const displayBankHolder = bankAccountHolder.trim() || displayProviderName;

  const displayClientName = clientName.trim() || '[Nama Lengkap Klien]';
  const displayBusinessName = businessName.trim() || '[Nama Usaha / Toko Klien]';
  const displayClientNik = clientNik.trim() || '[NIK Pihak Kedua]';
  const displayBusinessAddress =
    businessAddress.trim() || '[Alamat Usaha / Gudang Klien]';
  const displayCity = signingCity.trim() || 'Pasuruan';
  const displayDate = signingDateText.trim() || formatIndonesianFullDate(new Date());
  const displayShortDate = signingShortDate.trim() || formatIndonesianShortDate(new Date());
  const displayContractNo = contractNumber.trim() || formatContractNumber(seqCounter);

  return (
    <div className="space-y-5">
      {/* Top Action Strip */}
      <div className="no-print bg-white border border-slate-200 rounded-xl p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-xs text-slate-500">
            <span>Superadmin</span>
            <span aria-hidden="true">·</span>
            <span>0 Firestore Read (Data Lokal &amp; Cache Sesi)</span>
          </div>
          <h2 className="mt-0.5 text-base font-bold text-slate-900">
            Generator Kontrak Kerja Sama (SPK GudangIn)
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Isi detail kesepakatan di sebelah kiri untuk melihat dokumen A4 secara langsung dan unduh sebagai PDF siap tanda tangan.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={handlePrintA4}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 cursor-pointer whitespace-nowrap shrink-0"
          >
            <Printer className="w-3.5 h-3.5 text-slate-600" />
            Cetak / Print A4
          </button>
          <button
            type="button"
            disabled={exportingPdf}
            onClick={() => void handleDownloadPdf()}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-orange-600 rounded-lg hover:bg-orange-700 disabled:opacity-60 cursor-pointer whitespace-nowrap shrink-0"
          >
            <Download className="w-4 h-4" />
            {exportingPdf ? 'Menyusun PDF A4...' : 'Download PDF Kontrak'}
          </button>
        </div>
      </div>

      {feedback && (
        <div
          className={`no-print p-3.5 rounded-xl border text-xs font-semibold flex items-center gap-2.5 ${
            feedback.type === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
              : 'bg-red-50 border-red-200 text-red-900'
          }`}
        >
          {feedback.type === 'success' ? (
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
          ) : (
            <ShieldAlert className="w-4 h-4 text-red-600 shrink-0" />
          )}
          <span>{feedback.text}</span>
        </div>
      )}

      {/* Dual-Pane Workspace: Left Form + Right Live A4 Preview */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        {/* LEFT PANEL: Form Input */}
        <div className="no-print xl:col-span-5 bg-white border border-slate-200 rounded-xl divide-y divide-slate-200">
          {/* 0. Registered Store Autofill */}
          <div className="p-4 sm:p-5 space-y-2.5">
            <div className="flex items-center gap-2">
              <Building2 className="w-4 h-4 text-orange-600 shrink-0" />
              <label
                htmlFor="contract-store-autofill"
                className="text-xs font-bold text-slate-900"
              >
                Ambil Data dari Toko Terdaftar (Opsional)
              </label>
            </div>
            <select
              id="contract-store-autofill"
              value={selectedStoreId}
              onChange={(e) => handlePickRegisteredStore(e.target.value)}
              className="w-full px-3 py-2 text-xs font-medium text-slate-900 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
            >
              <option value="">-- Input Manual Calon Klien Baru --</option>
              {availableStores.map((st) => (
                <option key={st.id} value={st.id}>
                  {st.name} ({st.features.stok ? 'Stok' : ''}
                  {st.features.stok && st.features.absensi ? ' + ' : ''}
                  {st.features.absensi ? 'Absensi' : ''})
                </option>
              ))}
            </select>
            <p className="text-[11px] text-slate-500">
              {availableStores.length > 0
                ? 'Mengisi otomatis Nama Usaha, Modul Aktif, dan Tipe Paket dari cache memori Superadmin.'
                : 'Buka tab Kelola Toko terlebih dahulu jika ingin memilih dari daftar toko terdaftar.'}
            </p>
          </div>

          {/* 1. Metadata Surat */}
          <div className="p-4 sm:p-5 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-bold text-slate-900 flex items-center gap-1.5">
                <FileText className="w-3.5 h-3.5 text-slate-500" />
                1. Metadata Surat
              </h3>
              <button
                type="button"
                onClick={() => handleSyncNextNumber(seqCounter)}
                className="text-[11px] font-medium text-orange-700 hover:underline inline-flex items-center gap-1 cursor-pointer"
                title="Format ulang nomor surat sesuai urutan aktif"
              >
                <RotateCcw className="w-3 h-3" />
                Format Otomatis
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <div className="sm:col-span-2">
                <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                  Nomor Surat
                </label>
                <input
                  type="text"
                  value={contractNumber}
                  onChange={(e) => setContractNumber(e.target.value)}
                  placeholder="001/GDN-SPK/XII/2026"
                  className="w-full px-3 py-2 text-xs font-mono text-slate-900 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
                />
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                  Urutan No.
                </label>
                <input
                  type="number"
                  min={1}
                  value={seqCounter}
                  onChange={(e) => {
                    const val = Math.max(1, Number.parseInt(e.target.value || '1', 10) || 1);
                    handleSyncNextNumber(val);
                  }}
                  className="w-full px-3 py-2 text-xs font-mono tabular-nums text-slate-900 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-[11px] font-semibold text-slate-700">
                    Hari &amp; Tanggal Surat
                  </label>
                  <button
                    type="button"
                    onClick={handleResetDateToday}
                    className="text-[11px] font-medium text-orange-700 hover:underline cursor-pointer"
                  >
                    Hari Ini
                  </button>
                </div>
                <input
                  type="text"
                  value={signingDateText}
                  onChange={(e) => setSigningDateText(e.target.value)}
                  placeholder="Rabu, 9 Desember 2026"
                  className="w-full px-3 py-2 text-xs text-slate-900 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
                />
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                  Kota Penandatanganan
                </label>
                <input
                  type="text"
                  value={signingCity}
                  onChange={(e) => setSigningCity(e.target.value)}
                  placeholder="Pasuruan"
                  className="w-full px-3 py-2 text-xs text-slate-900 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
                />
              </div>
            </div>

            <div>
              <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                Tanggal Tanda Tangan (Singkat)
              </label>
              <input
                type="text"
                value={signingShortDate}
                onChange={(e) => setSigningShortDate(e.target.value)}
                placeholder="9 Desember 2026"
                className="w-full px-3 py-2 text-xs text-slate-900 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
              />
            </div>
          </div>

          {/* 2. Data Pihak Pertama */}
          <div className="p-4 sm:p-5 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-bold text-slate-900">
                2. Pihak Pertama (Penyedia Layanan)
              </h3>
              <span className="text-[11px] text-slate-500">Tersimpan otomatis di browser</span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                  Nama Lengkap (Sesuai KTP)
                </label>
                <input
                  type="text"
                  value={providerName}
                  onChange={(e) => setProviderName(e.target.value)}
                  placeholder="Nama lengkap Anda"
                  className="w-full px-3 py-2 text-xs text-slate-900 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
                />
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                  NIK
                </label>
                <input
                  type="text"
                  value={providerNik}
                  onChange={(e) => setProviderNik(e.target.value)}
                  placeholder="3514xxxxxxxxxxxx"
                  className="w-full px-3 py-2 text-xs font-mono text-slate-900 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
                />
              </div>
            </div>

            <div>
              <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                Alamat Domisili
              </label>
              <textarea
                rows={2}
                value={providerAddress}
                onChange={(e) => setProviderAddress(e.target.value)}
                placeholder="Jl. Contoh No. 10, Kec. ..., Kota ..."
                className="w-full px-3 py-2 text-xs text-slate-900 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
              />
            </div>

            <div>
              <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                Peran
              </label>
              <input
                type="text"
                readOnly
                value={PROVIDER_FIXED_ROLE}
                className="w-full px-3 py-2 text-xs text-slate-600 bg-slate-100 border border-slate-200 rounded-lg cursor-not-allowed"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <div>
                <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                  Nama Bank
                </label>
                <input
                  type="text"
                  value={bankName}
                  onChange={(e) => setBankName(e.target.value)}
                  placeholder="BCA / Mandiri"
                  className="w-full px-3 py-2 text-xs text-slate-900 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
                />
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                  No. Rekening
                </label>
                <input
                  type="text"
                  value={bankAccountNumber}
                  onChange={(e) => setBankAccountNumber(e.target.value)}
                  placeholder="1234567890"
                  className="w-full px-3 py-2 text-xs font-mono text-slate-900 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
                />
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                  Atas Nama
                </label>
                <input
                  type="text"
                  value={bankAccountHolder}
                  onChange={(e) => setBankAccountHolder(e.target.value)}
                  placeholder="Pemilik rekening"
                  className="w-full px-3 py-2 text-xs text-slate-900 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
                />
              </div>
            </div>
          </div>

          {/* 3. Data Pihak Kedua */}
          <div className="p-4 sm:p-5 space-y-3">
            <h3 className="text-xs font-bold text-slate-900">
              3. Pihak Kedua (Klien / Pembeli)
            </h3>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                  Nama Lengkap Klien
                </label>
                <input
                  type="text"
                  value={clientName}
                  onChange={(e) => setClientName(e.target.value)}
                  placeholder="Nama pemilik toko"
                  className="w-full px-3 py-2 text-xs text-slate-900 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
                />
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                  Nama Usaha / Toko
                </label>
                <input
                  type="text"
                  value={businessName}
                  onChange={(e) => setBusinessName(e.target.value)}
                  placeholder="Contoh: Vpro19 Product"
                  className="w-full px-3 py-2 text-xs text-slate-900 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
                />
              </div>
            </div>

            <div>
              <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                NIK Klien
              </label>
              <input
                type="text"
                value={clientNik}
                onChange={(e) => setClientNik(e.target.value)}
                placeholder="35xxxxxxxxxxxxxx"
                className="w-full px-3 py-2 text-xs font-mono text-slate-900 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
              />
            </div>

            <div>
              <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                Alamat Usaha / Gudang
              </label>
              <textarea
                rows={2}
                value={businessAddress}
                onChange={(e) => setBusinessAddress(e.target.value)}
                placeholder="Alamat lengkap lokasi gudang atau toko klien"
                className="w-full px-3 py-2 text-xs text-slate-900 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
              />
            </div>
          </div>

          {/* 4. Pilihan Modul Aktif */}
          <div className="p-4 sm:p-5 space-y-2.5">
            <h3 className="text-xs font-bold text-slate-900">
              4. Pilihan Modul Aktif (Coret Otomatis di Dokumen)
            </h3>
            <p className="text-[11px] text-slate-500">
              Modul yang tidak dicentang akan otomatis diberi garis coret pada Pasal 1 dokumen kontrak.
            </p>

            <label className="flex items-start gap-2.5 p-2.5 rounded-lg border border-slate-200 hover:bg-slate-50 cursor-pointer">
              <input
                type="checkbox"
                checked={moduleStok}
                onChange={(e) => handleToggleModule('stok', e.target.checked)}
                className="mt-0.5 rounded border-slate-300 text-orange-600 focus:ring-orange-500"
              />
              <span className="text-xs font-medium text-slate-800">{MODULE_STOK_LABEL}</span>
            </label>

            <label className="flex items-start gap-2.5 p-2.5 rounded-lg border border-slate-200 hover:bg-slate-50 cursor-pointer">
              <input
                type="checkbox"
                checked={moduleAbsensi}
                onChange={(e) => handleToggleModule('absensi', e.target.checked)}
                className="mt-0.5 rounded border-slate-300 text-orange-600 focus:ring-orange-500"
              />
              <span className="text-xs font-medium text-slate-800">{MODULE_ABSENSI_LABEL}</span>
            </label>

            {moduleGuardNote && (
              <p className="text-[11px] font-semibold text-amber-700">{moduleGuardNote}</p>
            )}
          </div>

          {/* 5. Masa Berlangganan & Skema Biaya */}
          <div className="p-4 sm:p-5 space-y-3">
            <h3 className="text-xs font-bold text-slate-900">
              5. Masa Berlangganan &amp; Skema Biaya
            </h3>

            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                  Tipe Langganan
                </label>
                <select
                  value={billingCycle}
                  onChange={(e) => setBillingCycle(e.target.value as BillingCycle)}
                  className="w-full px-3 py-2 text-xs text-slate-900 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
                >
                  <option value="monthly">Bulanan</option>
                  <option value="yearly">Tahunan</option>
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                  Durasi ({periodLabelTitle})
                </label>
                <input
                  type="number"
                  min={1}
                  max={60}
                  value={durationCount}
                  onChange={(e) =>
                    setDurationCount(
                      Math.max(1, Number.parseInt(e.target.value || '1', 10) || 1),
                    )
                  }
                  className="w-full px-3 py-2 text-xs font-mono tabular-nums text-slate-900 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                  Biaya Setup Awal (Rp)
                </label>
                <input
                  type="number"
                  min={0}
                  step={50000}
                  value={setupFee}
                  onChange={(e) =>
                    setSetupFee(Math.max(0, Number.parseInt(e.target.value || '0', 10) || 0))
                  }
                  className="w-full px-3 py-2 text-xs font-mono tabular-nums text-slate-900 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
                />
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                  Biaya Perpanjangan / {periodUnit} (Rp)
                </label>
                <input
                  type="number"
                  min={0}
                  step={10000}
                  value={renewalFee}
                  onChange={(e) =>
                    setRenewalFee(
                      Math.max(0, Number.parseInt(e.target.value || '0', 10) || 0),
                    )
                  }
                  className="w-full px-3 py-2 text-xs font-mono tabular-nums text-slate-900 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
                />
              </div>
            </div>

            <div>
              <label className="block text-[11px] font-semibold text-slate-700 mb-1.5">
                Skema Pembayaran Setup Awal
              </label>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setSetupScheme('dp50')}
                  className={`px-3 py-2 text-xs font-semibold rounded-lg border text-left cursor-pointer ${
                    setupScheme === 'dp50'
                      ? 'bg-orange-50 border-orange-400 text-orange-900'
                      : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  DP 50% &amp; Pelunasan 50%
                  <span className="block text-[11px] font-mono font-normal text-slate-500 mt-0.5 tabular-nums">
                    {formatRupiah(dpAmount)} + {formatRupiah(settlementAmount)}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => setSetupScheme('lunas')}
                  className={`px-3 py-2 text-xs font-semibold rounded-lg border text-left cursor-pointer ${
                    setupScheme === 'lunas'
                      ? 'bg-orange-50 border-orange-400 text-orange-900'
                      : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  Lunas di Muka (100%)
                  <span className="block text-[11px] font-mono font-normal text-slate-500 mt-0.5 tabular-nums">
                    {formatRupiah(safeSetupFee)}
                  </span>
                </button>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                  Batas SKU Setup Awal
                </label>
                <input
                  type="number"
                  min={1}
                  value={skuLimit}
                  onChange={(e) =>
                    setSkuLimit(Math.max(1, Number.parseInt(e.target.value || '100', 10) || 100))
                  }
                  className="w-full px-3 py-2 text-xs font-mono tabular-nums text-slate-900 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
                />
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                  Kuota Sesi Training
                </label>
                <input
                  type="number"
                  min={1}
                  value={trainingSessions}
                  onChange={(e) =>
                    setTrainingSessions(
                      Math.max(1, Number.parseInt(e.target.value || '2', 10) || 2),
                    )
                  }
                  className="w-full px-3 py-2 text-xs font-mono tabular-nums text-slate-900 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
                />
              </div>
            </div>
          </div>
        </div>

        {/* RIGHT PANEL: Live Preview Dokumen A4 */}
        <div className="xl:col-span-7 print-only-area">
          <div className="no-print mb-2.5 flex items-center justify-between gap-3">
            <p className="text-xs font-semibold text-slate-700">
              Live Preview Dokumen Resmi (Ukuran Kertas A4)
            </p>
            <span className="text-[11px] font-mono text-slate-500">
              {buildContractPdfFilename(businessName || clientName || 'Klien', contractNumber)}
            </span>
          </div>

          <div className="overflow-x-auto pb-4">
            <div
              id="contract-a4-paper"
              ref={previewRef}
              className="contract-paper mx-auto"
            >
              {/* Header & Nomor Surat */}
              <div className="contract-doc-header">
                <h1 className="contract-doc-title">
                  SURAT PERJANJIAN KERJA SAMA LAYANAN SISTEM OPERASIONAL GUDANG (GUDANGIN)
                </h1>
                <div className="contract-doc-number">
                  Nomor: {displayContractNo}
                </div>
              </div>

              {/* Pembukaan */}
              <p className="contract-lead">
                Pada hari ini, <strong>{displayDate}</strong>, bertempat di{' '}
                <strong>{displayCity}</strong>, telah dibuat dan disepakati Perjanjian Kerja
                Sama Layanan Sistem Operasional Gudang <strong>&ldquo;GudangIn&rdquo;</strong>{' '}
                oleh dan antara pihak-pihak di bawah ini:
              </p>

              {/* Identitas Pihak Pertama */}
              <div className="contract-party-box">
                <p className="contract-party-heading">1. PIHAK PERTAMA (Penyedia Layanan)</p>
                <table className="contract-identity-table">
                  <tbody>
                    <tr>
                      <td className="contract-identity-label">Nama Lengkap</td>
                      <td className="contract-identity-colon">:</td>
                      <td>
                        <strong>{displayProviderName}</strong>
                      </td>
                    </tr>
                    <tr>
                      <td className="contract-identity-label">NIK</td>
                      <td className="contract-identity-colon">:</td>
                      <td>{displayProviderNik}</td>
                    </tr>
                    <tr>
                      <td className="contract-identity-label">Alamat Domisili</td>
                      <td className="contract-identity-colon">:</td>
                      <td>{displayProviderAddress}</td>
                    </tr>
                    <tr>
                      <td className="contract-identity-label">Peran</td>
                      <td className="contract-identity-colon">:</td>
                      <td>{PROVIDER_FIXED_ROLE}</td>
                    </tr>
                  </tbody>
                </table>
                <p className="contract-clause-body">
                  Selanjutnya disebut sebagai <strong>PIHAK PERTAMA</strong>.
                </p>
              </div>

              {/* Identitas Pihak Kedua */}
              <div className="contract-party-box">
                <p className="contract-party-heading">2. PIHAK KEDUA (Klien / Pengguna Layanan)</p>
                <table className="contract-identity-table">
                  <tbody>
                    <tr>
                      <td className="contract-identity-label">Nama Lengkap</td>
                      <td className="contract-identity-colon">:</td>
                      <td>
                        <strong>{displayClientName}</strong>
                      </td>
                    </tr>
                    <tr>
                      <td className="contract-identity-label">Nama Usaha / Toko</td>
                      <td className="contract-identity-colon">:</td>
                      <td>
                        <strong>{displayBusinessName}</strong>
                      </td>
                    </tr>
                    <tr>
                      <td className="contract-identity-label">NIK</td>
                      <td className="contract-identity-colon">:</td>
                      <td>{displayClientNik}</td>
                    </tr>
                    <tr>
                      <td className="contract-identity-label">Alamat Usaha / Gudang</td>
                      <td className="contract-identity-colon">:</td>
                      <td>{displayBusinessAddress}</td>
                    </tr>
                  </tbody>
                </table>
                <p className="contract-clause-body">
                  Selanjutnya disebut sebagai <strong>PIHAK KEDUA</strong>.
                </p>
              </div>

              <p className="contract-lead">
                Kedua belah pihak secara bersama-sama disebut <strong>PARA PIHAK</strong> dan
                sepakat untuk mengikatkan diri dalam ketentuan pasal-pasal berikut:
              </p>

              {/* PASAL 1 */}
              <div className="contract-clause">
                <h2 className="contract-clause-title">
                  PASAL 1
                  <br />
                  RUANG LINGKUP &amp; BATAS WAKTU SETUP
                </h2>
                <ol className="contract-list">
                  <li>
                    <strong>PIHAK PERTAMA</strong> menyediakan akses sistem aplikasi web{' '}
                    <strong>GudangIn</strong> untuk <strong>PIHAK KEDUA</strong> dengan rincian
                    pilihan modul berikut (<em>coret yang tidak dipilih</em>):
                    <div className="contract-module-line">
                      {moduleStok ? (
                        <strong className="contract-module-active">{MODULE_STOK_LABEL}</strong>
                      ) : (
                        <del className="contract-module-strike">{MODULE_STOK_LABEL}</del>
                      )}
                      <span> / </span>
                      {moduleAbsensi ? (
                        <strong className="contract-module-active">{MODULE_ABSENSI_LABEL}</strong>
                      ) : (
                        <del className="contract-module-strike">{MODULE_ABSENSI_LABEL}</del>
                      )}
                    </div>
                  </li>
                  <li>
                    Pekerjaan persiapan sistem (<em>setup awal</em>) diselesaikan oleh{' '}
                    <strong>PIHAK PERTAMA</strong> dalam waktu maksimal{' '}
                    <strong>3 (tiga) hingga 5 (lima) hari kerja</strong> terhitung sejak
                    pembayaran awal diterima dan seluruh data produk/karyawan awal diserahkan
                    oleh <strong>PIHAK KEDUA</strong>.
                  </li>
                  <li>
                    Layanan <em>setup awal</em> mencakup pembuatan workspace toko terisolasi,
                    pengisian data master awal maksimal <strong>{safeSkuLimit} SKU/item</strong>,
                    konfigurasi format label barcode &amp; pengujian scanner, serta pendampingan
                    berupa <strong>{safeTraining} kali sesi training</strong>{' '}
                    penggunaan sistem bagi Admin Toko dan Staff Gudang.
                  </li>
                </ol>
              </div>

              {/* PASAL 2 */}
              <div className="contract-clause">
                <h2 className="contract-clause-title">
                  PASAL 2
                  <br />
                  BIAYA &amp; CARA PEMBAYARAN
                </h2>
                <ol className="contract-list">
                  <li>
                    <strong>Biaya Setup Awal:</strong> Sebesar{' '}
                    <strong>{formatRupiah(safeSetupFee)}</strong> dengan skema pembayaran:{' '}
                    {setupScheme === 'dp50' ? (
                      <>
                        <strong>DP 50% ({formatRupiah(dpAmount)})</strong> dibayarkan di muka
                        saat penandatanganan perjanjian ini untuk memulai pengerjaan setup, dan{' '}
                        <strong>Pelunasan 50% ({formatRupiah(settlementAmount)})</strong>{' '}
                        dibayarkan setelah sistem selesai disiapkan dan diserahterimakan.
                      </>
                    ) : (
                      <>
                        <strong>Lunas di muka 100% ({formatRupiah(safeSetupFee)})</strong>{' '}
                        dibayarkan pada saat penandatanganan perjanjian ini sebelum proses
                        setup dimulai.
                      </>
                    )}
                  </li>
                  <li>
                    <strong>Biaya Perpanjangan Langganan:</strong> Untuk periode langganan
                    berikutnya dikenakan biaya sebesar{' '}
                    <strong>
                      {formatRupiah(safeRenewalFee)} per {periodUnit}
                    </strong>{' '}
                    sesuai paket modul aktif yang disepakati pada Pasal 1.
                  </li>
                  <li>
                    Seluruh pembayaran dilakukan melalui transfer bank ke rekening resmi{' '}
                    <strong>PIHAK PERTAMA</strong> berikut:
                    <div className="contract-bank-box">
                      Bank: <strong>{displayBankName}</strong> &nbsp;|&nbsp; No. Rekening:{' '}
                      <strong>{displayBankAcc}</strong> &nbsp;|&nbsp; Atas Nama:{' '}
                      <strong>{displayBankHolder}</strong>
                    </div>
                  </li>
                </ol>
              </div>

              {/* PASAL 3 */}
              <div className="contract-clause">
                <h2 className="contract-clause-title">
                  PASAL 3
                  <br />
                  JANGKA WAKTU BERLANGGANAN, MASA TENGGANG, &amp; PENGAKHIRAN
                </h2>
                <ol className="contract-list">
                  <li>
                    Masa berlangganan awal berlaku selama{' '}
                    <strong>
                      {safeDuration} ({periodUnit})
                    </strong>{' '}
                    terhitung sejak tanggal aktivasi akun toko pada sistem GudangIn.
                  </li>
                  <li>
                    <strong>Masa Tenggang (Grace Period):</strong> Apabila pada tanggal jatuh
                    tempo pembayaran perpanjangan belum diterima, akses seluruh pengguna toko{' '}
                    <strong>PIHAK KEDUA</strong> akan otomatis ditangguhkan sementara selama
                    masa tenggang maksimal <strong>30 (tiga puluh) hari kalender</strong> tanpa
                    menghapus data yang telah tersimpan.
                  </li>
                  <li>
                    Apabila hingga melewati <strong>hari ke-30 (tiga puluh)</strong> pasca-jatuh
                    tempo tidak terdapat pelunasan perpanjangan, <strong>PIHAK PERTAMA</strong>{' '}
                    berhak menghapus seluruh data workspace toko tersebut secara permanen untuk
                    efisiensi kapasitas penyimpanan server.
                  </li>
                  <li>
                    Masing-masing pihak dapat mengakhiri kerja sama dengan pemberitahuan tertulis
                    minimal <strong>H-7 (tujuh hari kalender)</strong> sebelum masa aktif
                    berlangganan berakhir.
                  </li>
                </ol>
              </div>

              {/* PASAL 4 */}
              <div className="contract-clause">
                <h2 className="contract-clause-title">
                  PASAL 4
                  <br />
                  PEMELIHARAAN (MAINTENANCE) &amp; PERMINTAAN FITUR BARU
                </h2>
                <ol className="contract-list">
                  <li>
                    <strong>PIHAK PERTAMA</strong> memberikan dukungan teknis, pemantauan
                    kestabilan server, serta perbaikan kendala/bug sistem pada hari dan jam kerja
                    operasional tanpa biaya tambahan.
                  </li>
                  <li>
                    Permintaan penambahan fitur khusus (<em>custom request</em>) atau modifikasi
                    alur kerja di luar cakupan standar sistem <strong>GudangIn</strong> akan
                    dibahas dan dikenakan biaya pengembangan terpisah berdasarkan kesepakatan
                    tertulis tambahan antara <strong>PARA PIHAK</strong>.
                  </li>
                </ol>
              </div>

              {/* PASAL 5 */}
              <div className="contract-clause">
                <h2 className="contract-clause-title">
                  PASAL 5
                  <br />
                  KEPEMILIKAN DATA &amp; KERAHASIAAN
                </h2>
                <ol className="contract-list">
                  <li>
                    Seluruh data produk, stok, transaksi keluar/masuk, data mitra reseller,
                    riwayat hutang stok, serta data absensi karyawan yang diinput ke dalam sistem
                    adalah <strong>100% milik PIHAK KEDUA</strong>.
                  </li>
                  <li>
                    <strong>PIHAK PERTAMA</strong> wajib menjaga kerahasiaan seluruh data usaha{' '}
                    <strong>PIHAK KEDUA</strong> dan dilarang menyebarluaskan, menjual, atau
                    mempergunakannya untuk kepentingan pihak ketiga tanpa izin tertulis dari{' '}
                    <strong>PIHAK KEDUA</strong>.
                  </li>
                  <li>
                    Selama masa berlangganan aktif, <strong>PIHAK KEDUA</strong> memiliki hak
                    penuh untuk mengunduh salinan cadangan (<em>backup</em>) laporan data dalam
                    format Excel (<code>.xlsx</code>) secara mandiri kapan saja melalui panel Admin
                    Toko.
                  </li>
                </ol>
              </div>

              {/* PASAL 6 */}
              <div className="contract-clause">
                <h2 className="contract-clause-title">
                  PASAL 6
                  <br />
                  BATASAN TANGGUNG JAWAB
                </h2>
                <p className="contract-clause-body">
                  <strong>PIHAK PERTAMA</strong> tidak bertanggung jawab atas kerugian yang
                  timbul akibat kelalaian penggunaan akun oleh internal{' '}
                  <strong>PIHAK KEDUA</strong>, kerusakan perangkat keras lokal (PC, HP,
                  scanner, printer thermal), gangguan koneksi internet di lokasi{' '}
                  <strong>PIHAK KEDUA</strong>, maupun kondisi kahar (<em>force majeure</em>)
                  pada infrastruktur cloud pihak ketiga.
                </p>
              </div>

              {/* PASAL 7 */}
              <div className="contract-clause">
                <h2 className="contract-clause-title">
                  PASAL 7
                  <br />
                  PENYELESAIAN PERSELISIHAN
                </h2>
                <p className="contract-clause-body">
                  Apabila terjadi perbedaan penafsiran atau perselisihan dalam pelaksanaan
                  perjanjian ini, <strong>PARA PIHAK</strong> sepakat untuk menyelesaikannya
                  terlebih dahulu secara musyawarah untuk mufakat. Apabila musyawarah tidak
                  mencapai kesepakatan dalam waktu 14 (empat belas) hari kerja, perselisihan akan
                  diselesaikan sesuai ketentuan hukum yang berlaku di Republik Indonesia.
                </p>
              </div>

              {/* Penutup & Blok Tanda Tangan Rangkap 2 */}
              <div className="contract-signature-block">
                <p className="contract-lead">
                  Demikian Surat Perjanjian Kerja Sama ini dibuat dalam{' '}
                  <strong>2 (dua) rangkap</strong> bermeterai cukup yang masing-masing
                  mempunyai kekuatan hukum yang sama bagi <strong>PIHAK PERTAMA</strong> dan{' '}
                  <strong>PIHAK KEDUA</strong>.
                </p>

                <div className="contract-signature-date">
                  {displayCity}, {displayShortDate}
                </div>

                <div className="contract-signature-grid">
                  <div>
                    <p className="contract-sign-party">PIHAK PERTAMA</p>
                    <p className="contract-sign-org">
                      Penyedia Layanan GudangIn
                    </p>
                    <div className="contract-stamp-box">[Meterai Rp 10.000]</div>
                    <p className="contract-sign-name">{displayProviderName}</p>
                    <p className="contract-sign-role">Pengembang &amp; Penyedia Sistem</p>
                  </div>

                  <div>
                    <p className="contract-sign-party">PIHAK KEDUA</p>
                    <p className="contract-sign-org">
                      {displayBusinessName}
                    </p>
                    <div className="contract-stamp-box">[Meterai Rp 10.000]</div>
                    <p className="contract-sign-name">{displayClientName}</p>
                    <p className="contract-sign-role">Pemilik / Perwakilan Klien</p>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
