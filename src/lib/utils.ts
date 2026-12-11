import type {
  MonthPeriodOption,
  Product,
  ProductSpec,
  SubscriptionPlan,
} from '../types';

export const SUPERADMIN_USERNAME = 'admin';
export const PLATFORM_STORE_ID = 'platform';

export const SPARK_LIMITS = {
  DAILY_READS: 50000,
  DAILY_WRITES: 20000,
  DAILY_DELETES: 20000,
  STORAGE_BYTES: 1024 * 1024 * 1024, // 1 GiB (1.024 MiB)
  STORAGE_MB: 1024,
  BYTES_PER_PRODUCT: 700,
  BYTES_PER_LOG: 550,
} as const;

export function slugifyStoreId(name: string): string {
  const base = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return base.length >= 2 ? base : `toko-${Date.now().toString(36)}`;
}

export const JAKARTA_TIMEZONE = 'Asia/Jakarta';

const jakartaDateFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: JAKARTA_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const jakartaTimeFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: JAKARTA_TIMEZONE,
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

function getJakartaDateParts(date: Date = new Date()): {
  year: string;
  month: string;
  day: string;
  yearNum: number;
  monthNum: number;
  dayNum: number;
} {
  const parts = jakartaDateFormatter.formatToParts(date);
  let year = '1970';
  let month = '01';
  let day = '01';
  for (const p of parts) {
    if (p.type === 'year') year = p.value;
    else if (p.type === 'month') month = p.value;
    else if (p.type === 'day') day = p.value;
  }
  return {
    year,
    month,
    day,
    yearNum: Number.parseInt(year, 10) || 1970,
    monthNum: Number.parseInt(month, 10) || 1,
    dayNum: Number.parseInt(day, 10) || 1,
  };
}

function getJakartaTimeParts(date: Date = new Date()): {
  hour: string;
  minute: string;
  second: string;
} {
  const parts = jakartaTimeFormatter.formatToParts(date);
  let hour = '00';
  let minute = '00';
  let second = '00';
  for (const p of parts) {
    if (p.type === 'hour') hour = p.value === '24' ? '00' : p.value;
    else if (p.type === 'minute') minute = p.value;
    else if (p.type === 'second') second = p.value;
  }
  return { hour, minute, second };
}

export function computeSubscriptionEndDate(
  plan: SubscriptionPlan,
  customDateStr?: string,
  baseDate: Date = new Date(),
): Date {
  if (plan === 'custom' && customDateStr) {
    const parsed = new Date(`${customDateStr}T23:59:59+07:00`);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed;
    }
  }
  const { yearNum, monthNum, dayNum } = getJakartaDateParts(baseDate);
  const targetYear = plan === '1_year' ? yearNum + 1 : yearNum;
  const targetMonthIndex = plan === '1_year' ? monthNum - 1 : monthNum; // 0-based next month
  const probe = new Date(Date.UTC(targetYear, targetMonthIndex, 1, 16, 59, 59, 999));
  const probeParts = getJakartaDateParts(probe);
  const lastDay = new Date(Date.UTC(probeParts.yearNum, probeParts.monthNum, 0)).getUTCDate();
  const clampedDay = Math.min(dayNum, lastDay);
  const mm = String(probeParts.monthNum).padStart(2, '0');
  const dd = String(clampedDay).padStart(2, '0');
  return new Date(`${probeParts.yearNum}-${mm}-${dd}T23:59:59+07:00`);
}

export function formatDateShortID(date: Date): string {
  return date.toLocaleDateString('id-ID', {
    timeZone: JAKARTA_TIMEZONE,
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

export function normalizeUsername(username: string): string {
  return username.trim().toLowerCase().replace(/[^a-z0-9._-]/g, '');
}

export function usernameToEmail(username: string): string {
  const trimmed = username.trim().toLowerCase();
  if (trimmed.includes('@')) return trimmed;
  return `${normalizeUsername(trimmed)}@stokku.local`;
}

export function usernameToUniqueAliasEmail(username: string): string {
  const clean = normalizeUsername(username);
  const rand = Math.random().toString(36).slice(2, 6);
  const ts = Date.now().toString(36);
  return `${clean}.${ts}${rand}@stokku.local`;
}

export function sanitizeId(raw: string): string {
  return raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '-');
}

export function formatRupiah(amount: number): string {
  return new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    maximumFractionDigits: 0,
  }).format(Number.isFinite(amount) ? amount : 0);
}

export function getLocalDateKey(date: Date = new Date()): string {
  const { year, month, day } = getJakartaDateParts(date);
  return `${year}-${month}-${day}`;
}

export function getLocalMonthKey(date: Date = new Date()): string {
  const { year, month } = getJakartaDateParts(date);
  return `${year}-${month}`;
}

export function getMonthRange(monthKey: string): { startDate: string; endDate: string } {
  const { yearNum, monthNum } = getJakartaDateParts(new Date());
  const [yStr, mStr] = monthKey.split('-');
  const y = Number.parseInt(yStr || String(yearNum), 10);
  const m = Number.parseInt(mStr || String(monthNum), 10);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const mm = String(m).padStart(2, '0');
  return {
    startDate: `${y}-${mm}-01`,
    endDate: `${y}-${mm}-${String(lastDay).padStart(2, '0')}`,
  };
}

export function getAvailableMonths(maxMonths = 3): MonthPeriodOption[] {
  const options: MonthPeriodOption[] = [];
  const { yearNum, monthNum } = getJakartaDateParts(new Date());
  for (let i = 0; i < maxMonths; i += 1) {
    // 12:00 WIB on the 1st of target month
    const d = new Date(Date.UTC(yearNum, monthNum - 1 - i, 1, 5, 0, 0));
    const monthKey = getLocalMonthKey(d);
    const { startDate, endDate } = getMonthRange(monthKey);
    const label = d.toLocaleDateString('id-ID', {
      timeZone: JAKARTA_TIMEZONE,
      month: 'long',
      year: 'numeric',
    });
    options.push({
      monthKey,
      label: i === 0 ? `${label} (Bulan Ini)` : label,
      startDate,
      endDate,
    });
  }
  return options;
}

export function getRollingArchiveMonths(
  minMonthsOld: number,
  totalMonths = 18,
): MonthPeriodOption[] {
  const options: MonthPeriodOption[] = [];
  const { yearNum, monthNum } = getJakartaDateParts(new Date());
  for (let i = minMonthsOld; i < minMonthsOld + totalMonths; i += 1) {
    const d = new Date(Date.UTC(yearNum, monthNum - 1 - i, 1, 5, 0, 0));
    const monthKey = getLocalMonthKey(d);
    const { startDate, endDate } = getMonthRange(monthKey);
    const label = d.toLocaleDateString('id-ID', {
      timeZone: JAKARTA_TIMEZONE,
      month: 'long',
      year: 'numeric',
    });
    options.push({
      monthKey,
      label: `${label} (${i} bln lalu)`,
      startDate,
      endDate,
    });
  }
  return options;
}

export function formatBytesToMB(bytes: number): string {
  const mb = Math.max(0, bytes) / (1024 * 1024);
  return mb.toFixed(2);
}

export function getLocalTimeHHMM(date: Date = new Date()): string {
  const { hour, minute } = getJakartaTimeParts(date);
  return `${hour}:${minute}`;
}

export function getLocalTimeHHMMSS(date: Date = new Date()): string {
  const { hour, minute, second } = getJakartaTimeParts(date);
  return `${hour}:${minute}:${second}`;
}

export function isValidHHMM(value: string): boolean {
  return /^[0-2][0-9]:[0-5][0-9]$/.test(value.trim());
}

export function timeHHMMToMinutes(hhmm: string): number {
  const [hStr, mStr] = hhmm.split(':');
  const h = Number.parseInt(hStr || '0', 10);
  const m = Number.parseInt(mStr || '0', 10);
  return h * 60 + m;
}

export function calculateOvertime(
  checkOutHHMM: string,
  normalEndHHMM: string,
  overtimeRatePerHour: number,
  overtimeBufferMinutes = 0,
): { overtimeMinutes: number; overtimeHours: number; overtimePay: number } {
  if (!isValidHHMM(checkOutHHMM) || !isValidHHMM(normalEndHHMM)) {
    return { overtimeMinutes: 0, overtimeHours: 0, overtimePay: 0 };
  }
  const outMin = timeHHMMToMinutes(checkOutHHMM);
  const endMin = timeHHMMToMinutes(normalEndHHMM);
  const rawAfterEnd = Math.max(0, outMin - endMin);
  const safeBuffer = Math.max(0, Math.floor(overtimeBufferMinutes || 0));
  const overtimeMinutes = rawAfterEnd > safeBuffer ? rawAfterEnd - safeBuffer : 0;
  const overtimeHours = Math.round((overtimeMinutes / 60) * 100) / 100;
  const overtimePay = Math.round(overtimeHours * Math.max(0, overtimeRatePerHour || 0));
  return { overtimeMinutes, overtimeHours, overtimePay };
}

export function getEffectiveEmployeeOvertimeRate(
  employeeRate: number | undefined,
  storeDefaultRate: number,
): number {
  return employeeRate && employeeRate > 0 ? employeeRate : Math.max(0, storeDefaultRate || 0);
}

export function generateProductBarcodeCode(name: string, baseType: string): string {
  const cleanPrefix = (name.replace(/[^a-zA-Z0-9]/g, '').slice(0, 3) || 'PRD').toUpperCase();
  const cleanType = (baseType.replace(/[^a-zA-Z0-9]/g, '').slice(0, 3) || 'GEN').toUpperCase();
  const randomSuffix = Math.random().toString(36).substring(2, 7).toUpperCase();
  return `${cleanPrefix}-${cleanType}-${randomSuffix}`;
}

export function generateEmployeeCode(): string {
  const num = Math.floor(1000 + Math.random() * 9000);
  return `KRY-${num}`;
}

export function formatProductTypeSummary(product: Pick<Product, 'baseType' | 'customSpecs'>): string {
  const specs = (product.customSpecs || [])
    .filter((s: ProductSpec) => s.key.trim() && s.value.trim())
    .map((s: ProductSpec) => `${s.key}: ${s.value}`)
    .join(' · ');
  return specs ? `${product.baseType} · ${specs}` : product.baseType;
}

export function getLastNDaysKeys(days: number): string[] {
  const result: string[] = [];
  const { yearNum, monthNum, dayNum } = getJakartaDateParts(new Date());
  for (let i = days - 1; i >= 0; i -= 1) {
    const d = new Date(Date.UTC(yearNum, monthNum - 1, dayNum - i, 5, 0, 0));
    result.push(getLocalDateKey(d));
  }
  return result;
}

export function getCutoffDateKey(monthsAgo: number, fromDate: Date = new Date()): string {
  const { yearNum, monthNum, dayNum } = getJakartaDateParts(fromDate);
  const targetFirst = new Date(Date.UTC(yearNum, monthNum - 1 - monthsAgo, 1, 5, 0, 0));
  const targetParts = getJakartaDateParts(targetFirst);
  const lastDayOfTargetMonth = new Date(
    Date.UTC(targetParts.yearNum, targetParts.monthNum, 0),
  ).getUTCDate();
  const clampedDay = Math.min(dayNum, lastDayOfTargetMonth);
  const mm = String(targetParts.monthNum).padStart(2, '0');
  const dd = String(clampedDay).padStart(2, '0');
  return `${targetParts.yearNum}-${mm}-${dd}`;
}

export function buildBarcodePrefix(name: string, baseType: string): string {
  const cleanPrefix = (name.replace(/[^a-zA-Z0-9]/g, '').slice(0, 3) || 'PRD').toUpperCase();
  const cleanType = (baseType.replace(/[^a-zA-Z0-9]/g, '').slice(0, 3) || 'GEN').toUpperCase();
  return `${cleanPrefix}-${cleanType}`;
}

export function formatSequentialBarcode(prefix: string, seq: number): string {
  const safeSeq = Math.max(1, Math.floor(seq));
  return `${prefix}-${String(safeSeq).padStart(4, '0')}`;
}

export function generateProductKeywords(
  name: string,
  category: string,
  baseType: string,
  customSpecs: ProductSpec[] = [],
): string[] {
  const rawParts = [
    name,
    category,
    baseType,
    ...customSpecs.map((s) => `${s.key} ${s.value}`),
  ]
    .join(' ')
    .toLowerCase();
  const tokens = rawParts.match(/[a-z0-9]+/g) || [];
  const seen = new Set<string>();
  for (const t of tokens) {
    const clean = t.slice(0, 40);
    if (clean.length >= 1) {
      seen.add(clean);
      if (seen.size >= 40) break;
    }
  }
  return Array.from(seen);
}

export function getEffectiveResellerPrice(
  product: Pick<Product, 'price' | 'resellerPrice'>,
): number {
  return product.resellerPrice && product.resellerPrice > 0
    ? product.resellerPrice
    : product.price;
}
