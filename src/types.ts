import type { Timestamp } from './lib/db';

export type UserRole = 'admin' | 'staff' | 'attendance';

export type SubscriptionPlan = '1_month' | '1_year' | 'custom';

export interface StoreFeatures {
  stok: boolean;
  absensi: boolean;
}

export interface StoreAccount {
  id: string;
  name: string;
  slug: string;
  features: StoreFeatures;
  isActive: boolean;
  subscriptionPlan: SubscriptionPlan;
  subscriptionExpiresAt: Timestamp;
  adminUid?: string;
  adminUsername?: string;
  createdByUid: string;
  createdAt?: Timestamp | null;
  updatedAt?: Timestamp | null;
}

export interface AdminDeviceSession {
  sessionId: string;
  deviceLabel: string;
  startedAt: number;
  lastSeenAt: number;
}

export interface UserAccount {
  id: string;
  uid: string;
  username: string;
  email: string;
  displayName: string;
  role: UserRole;
  storeId?: string;
  isActive: boolean;
  activeDeviceId?: string;
  activeDeviceLabel?: string;
  activeSessionAt?: Timestamp | null;
  activeSessions?: AdminDeviceSession[];
  createdAt?: Timestamp | null;
  updatedAt?: Timestamp | null;
}

export interface ProductSpec {
  key: string;
  value: string;
}

export interface Product {
  id: string;
  barcodeCode: string;
  name: string;
  nama_lower?: string;
  keywords?: string[];
  category: string;
  baseType: string;
  customSpecs: ProductSpec[];
  stock: number;
  minStock: number;
  isLowStock?: boolean;
  debtStockQty?: number;
  costPrice?: number;
  price: number;
  resellerPrice?: number;
  createdByUid: string;
  createdAt?: Timestamp | null;
  updatedAt?: Timestamp | null;
}

export interface StoreCounters {
  barcodeSeq: Record<string, number>;
  updatedByUid: string;
  updatedAt?: Timestamp | null;
}

export type OrderSource = 'main' | 'reseller';

export interface Reseller {
  id: string;
  name: string;
  phone: string;
  isActive: boolean;
  createdByUid: string;
  createdAt?: Timestamp | null;
  updatedAt?: Timestamp | null;
}

export type StockDebtStatus = 'paid' | 'debt' | 'partial';

export interface StockMovement {
  id: string;
  type: 'in' | 'out';
  productId: string;
  barcodeCode: string;
  productName: string;
  typeSummary: string;
  qty: number;
  inQty?: number;
  unitPrice: number;
  totalAmount: number;
  shopeeResi: string;
  orderSource?: OrderSource;
  resellerId?: string;
  resellerName?: string;
  debtStatus?: StockDebtStatus;
  debtPaidQty?: number;
  debtNote?: string;
  debtUpdatedAt?: Timestamp | null;
  dateKey: string;
  operatorUid: string;
  operatorName: string;
  createdAt?: Timestamp | null;
}

export interface SalesOrderItem {
  productId: string;
  productName: string;
  barcodeCode: string;
  qty: number;
  unitPrice: number;
  costPrice?: number;
  subtotalRevenue?: number;
  subtotalCost?: number;
  profit?: number;
}

export interface SalesOrder {
  id: string;
  resiNumber: string;
  items: SalesOrderItem[];
  totalQty: number;
  totalRevenue: number;
  totalCost?: number;
  totalProfit?: number;
  orderSource?: OrderSource;
  resellerId?: string;
  resellerName?: string;
  dateKey: string;
  packedByUid: string;
  packedByName: string;
  createdAt?: Timestamp | null;
}

export interface DailySummaryResellerStat {
  name: string;
  orders: number;
  items?: number;
  revenue: number;
  cost?: number;
  profit?: number;
}

export interface DailySummaryProductStat {
  name: string;
  sku: string;
  qty: number;
  revenue: number;
  profit?: number;
}

export interface DailySummary {
  id: string;
  dateKey: string;
  totalOrders?: number;
  totalRevenue?: number;
  totalCost?: number;
  totalProfit?: number;
  totalItemsOut?: number;
  totalItemsIn?: number;
  mainStore?: DailySummaryResellerStat;
  resellers?: Record<string, DailySummaryResellerStat>;
  productSales?: Record<string, DailySummaryProductStat>;
  updatedAt?: Timestamp | null;
}

export interface Employee {
  id: string;
  employeeCode: string;
  name: string;
  position: string;
  department: string;
  dailyWage?: number;
  overtimeRatePerHour?: number;
  isActive: boolean;
  createdByUid: string;
  createdAt?: Timestamp | null;
  updatedAt?: Timestamp | null;
}

export interface AttendanceConfig {
  workStartTime: string;
  workEndTime: string;
  overtimeRatePerHour: number;
  graceMinutes: number;
  overtimeBufferMinutes?: number;
  doubleScanCooldownMinutes?: number;
  updatedByUid: string;
  updatedAt?: Timestamp | null;
}

export type AttendanceStatus =
  | 'present'
  | 'late'
  | 'completed'
  | 'overtime'
  | 'izin'
  | 'sakit';

export interface AttendanceLog {
  id: string;
  dateKey: string;
  employeeId: string;
  employeeCode: string;
  employeeName: string;
  checkInTime: string;
  checkOutTime: string;
  normalStart: string;
  normalEnd: string;
  overtimeMinutes: number;
  overtimeHours: number;
  overtimeRate: number;
  overtimePay: number;
  dailyWage?: number;
  wagePaid?: boolean;
  wasLate?: boolean;
  manualNote?: string;
  isManualEntry?: boolean;
  status: AttendanceStatus;
  recordedByUid: string;
  createdAt?: Timestamp | null;
  updatedAt?: Timestamp | null;
}

export interface QuotaDailyMetric {
  dateKey: string;
  reads: number;
  writes: number;
  deletes: number;
  updatedAt?: Timestamp | null;
}

export interface StorageSummaryMetric {
  total_docs_produk: number;
  total_docs_transaksi: number;
  total_docs_absen: number;
  estimated_bytes: number;
  lastCalibratedAt?: Timestamp | null;
  updatedAt?: Timestamp | null;
}

export interface MonthPeriodOption {
  monthKey: string;
  label: string;
  startDate: string;
  endDate: string;
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}
