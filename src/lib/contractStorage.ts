export interface ContractProviderProfile {
  fullName: string;
  nik: string;
  address: string;
  bankName: string;
  bankAccountNumber: string;
  bankAccountHolder: string;
  defaultCity: string;
  lastSeq: number;
}

const CONTRACT_PROVIDER_STORAGE_KEY = 'gudangin_contract_provider_v1';
const SUPERADMIN_STORES_CACHE_KEY = 'gudangin_superadmin_stores_cache_v1';

export const PROVIDER_FIXED_ROLE =
  'Pengembang & Penyedia Layanan Sistem "GudangIn"';

const ROMAN_MONTHS = [
  'I',
  'II',
  'III',
  'IV',
  'V',
  'VI',
  'VII',
  'VIII',
  'IX',
  'X',
  'XI',
  'XII',
] as const;

export function getDefaultProviderProfile(): ContractProviderProfile {
  return {
    fullName: '',
    nik: '',
    address: '',
    bankName: 'BCA',
    bankAccountNumber: '',
    bankAccountHolder: '',
    defaultCity: 'Pasuruan',
    lastSeq: 0,
  };
}

export function loadContractProviderProfile(): ContractProviderProfile {
  const fallback = getDefaultProviderProfile();
  try {
    const raw = window.localStorage.getItem(CONTRACT_PROVIDER_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<ContractProviderProfile>;
    return {
      fullName: typeof parsed.fullName === 'string' ? parsed.fullName : fallback.fullName,
      nik: typeof parsed.nik === 'string' ? parsed.nik : fallback.nik,
      address: typeof parsed.address === 'string' ? parsed.address : fallback.address,
      bankName: typeof parsed.bankName === 'string' ? parsed.bankName : fallback.bankName,
      bankAccountNumber:
        typeof parsed.bankAccountNumber === 'string'
          ? parsed.bankAccountNumber
          : fallback.bankAccountNumber,
      bankAccountHolder:
        typeof parsed.bankAccountHolder === 'string'
          ? parsed.bankAccountHolder
          : fallback.bankAccountHolder,
      defaultCity:
        typeof parsed.defaultCity === 'string' && parsed.defaultCity.trim()
          ? parsed.defaultCity
          : fallback.defaultCity,
      lastSeq:
        typeof parsed.lastSeq === 'number' && Number.isFinite(parsed.lastSeq) && parsed.lastSeq >= 0
          ? Math.floor(parsed.lastSeq)
          : fallback.lastSeq,
    };
  } catch {
    return fallback;
  }
}

export function saveContractProviderProfile(profile: ContractProviderProfile): void {
  try {
    window.localStorage.setItem(CONTRACT_PROVIDER_STORAGE_KEY, JSON.stringify(profile));
  } catch {
    // Ignore restricted localStorage
  }
}

export function formatContractNumber(seq: number, date: Date = new Date()): string {
  const safeSeq = Math.max(1, Math.floor(seq));
  const padded = String(safeSeq).padStart(3, '0');
  const monthKey = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
  }).format(date);
  const [yearStr, monthStr] = monthKey.split('-');
  const monthIdx = Math.max(0, (Number.parseInt(monthStr || '1', 10) || 1) - 1);
  const romanMonth = ROMAN_MONTHS[monthIdx] || 'I';
  return `${padded}/GDN-SPK/${romanMonth}/${yearStr || date.getFullYear()}`;
}

export function formatIndonesianFullDate(date: Date = new Date()): string {
  const formatted = new Intl.DateTimeFormat('id-ID', {
    timeZone: 'Asia/Jakarta',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(date);
  return formatted;
}

export function formatIndonesianShortDate(date: Date = new Date()): string {
  return new Intl.DateTimeFormat('id-ID', {
    timeZone: 'Asia/Jakarta',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(date);
}

export function buildContractPdfFilename(businessName: string, contractNumber: string): string {
  const cleanBiz = (businessName || 'Klien')
    .trim()
    .replace(/[^a-zA-Z0-9\s_-]+/g, '')
    .replace(/\s+/g, '_')
    .slice(0, 48) || 'Klien';
  const cleanNo = (contractNumber || '001_GDN_SPK')
    .trim()
    .replace(/\//g, '-')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .slice(0, 40) || '001-GDN-SPK';
  return `Kontrak_GudangIn_${cleanBiz}_${cleanNo}.pdf`;
}

export interface CachedStoreSummary {
  id: string;
  name: string;
  adminName?: string;
  city?: string;
  features: {
    stok: boolean;
    absensi: boolean;
  };
  subscriptionPlan: '1_month' | '1_year' | 'custom';
}

export function saveSuperadminStoresSessionCache(items: CachedStoreSummary[]): void {
  try {
    window.sessionStorage.setItem(SUPERADMIN_STORES_CACHE_KEY, JSON.stringify(items));
  } catch {
    // Ignore storage error
  }
}

export function loadSuperadminStoresSessionCache(): CachedStoreSummary[] {
  try {
    const raw = window.sessionStorage.getItem(SUPERADMIN_STORES_CACHE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as CachedStoreSummary[]) : [];
  } catch {
    return [];
  }
}
