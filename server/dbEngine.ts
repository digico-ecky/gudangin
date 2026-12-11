import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import mysql from 'mysql2/promise';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import type {
  AggregateRequestBody,
  QueryFilterInput,
  QueryOrderInput,
  QueryRequestBody,
  TransactionCommitBody,
  WriteOp,
} from './types.ts';

export interface StoredDoc {
  id: string;
  data: Record<string, unknown>;
  version: number;
}

interface ColumnDef {
  col: string;
  kind: 'string' | 'number' | 'boolean' | 'timestamp' | 'json';
}

interface TableSpec {
  table: string;
  hasStoreId: boolean;
  cols: Record<string, ColumnDef>;
  timestampFields: Set<string>;
}

const TABLE_SPECS: Record<string, TableSpec> = {
  stores: {
    table: 'stores',
    hasStoreId: false,
    timestampFields: new Set(['subscriptionExpiresAt', 'createdAt', 'updatedAt']),
    cols: {
      name: { col: 'name', kind: 'string' },
      slug: { col: 'slug', kind: 'string' },
      features: { col: 'features', kind: 'json' },
      isActive: { col: 'is_active', kind: 'boolean' },
      subscriptionPlan: { col: 'subscription_plan', kind: 'string' },
      subscriptionExpiresAt: { col: 'subscription_expires_at', kind: 'timestamp' },
      adminUid: { col: 'admin_uid', kind: 'string' },
      adminUsername: { col: 'admin_username', kind: 'string' },
      createdByUid: { col: 'created_by_uid', kind: 'string' },
      createdAt: { col: 'created_at', kind: 'timestamp' },
      updatedAt: { col: 'updated_at', kind: 'timestamp' },
    },
  },
  users: {
    table: 'users',
    hasStoreId: false,
    timestampFields: new Set(['activeSessionAt', 'createdAt', 'updatedAt']),
    cols: {
      uid: { col: 'uid', kind: 'string' },
      username: { col: 'username', kind: 'string' },
      email: { col: 'email', kind: 'string' },
      passwordHash: { col: 'password_hash', kind: 'string' },
      displayName: { col: 'display_name', kind: 'string' },
      role: { col: 'role', kind: 'string' },
      storeId: { col: 'store_id', kind: 'string' },
      isActive: { col: 'is_active', kind: 'boolean' },
      activeDeviceId: { col: 'active_device_id', kind: 'string' },
      activeDeviceLabel: { col: 'active_device_label', kind: 'string' },
      activeSessionAt: { col: 'active_session_at', kind: 'timestamp' },
      activeSessions: { col: 'active_sessions', kind: 'json' },
      createdAt: { col: 'created_at', kind: 'timestamp' },
      updatedAt: { col: 'updated_at', kind: 'timestamp' },
    },
  },
  username_lookup: {
    table: 'username_lookup',
    hasStoreId: false,
    timestampFields: new Set(['updatedAt']),
    cols: {
      authEmail: { col: 'auth_email', kind: 'string' },
      storeId: { col: 'store_id', kind: 'string' },
      storeName: { col: 'store_name', kind: 'string' },
      role: { col: 'role', kind: 'string' },
      updatedAt: { col: 'updated_at', kind: 'timestamp' },
    },
  },
  system: {
    table: 'system_meta',
    hasStoreId: false,
    timestampFields: new Set(['updatedAt', 'createdAt']),
    cols: {
      updatedAt: { col: 'updated_at', kind: 'timestamp' },
    },
  },
  settings: {
    table: 'store_settings',
    hasStoreId: true,
    timestampFields: new Set(['updatedAt', 'now']),
    cols: {
      updatedAt: { col: 'updated_at', kind: 'timestamp' },
    },
  },
  products: {
    table: 'products',
    hasStoreId: true,
    timestampFields: new Set(['createdAt', 'updatedAt']),
    cols: {
      barcodeCode: { col: 'barcode_code', kind: 'string' },
      name: { col: 'name', kind: 'string' },
      nama_lower: { col: 'nama_lower', kind: 'string' },
      keywords: { col: 'keywords', kind: 'json' },
      category: { col: 'category', kind: 'string' },
      baseType: { col: 'base_type', kind: 'string' },
      customSpecs: { col: 'custom_specs', kind: 'json' },
      stock: { col: 'stock', kind: 'number' },
      minStock: { col: 'min_stock', kind: 'number' },
      isLowStock: { col: 'is_low_stock', kind: 'boolean' },
      debtStockQty: { col: 'debt_stock_qty', kind: 'number' },
      costPrice: { col: 'cost_price', kind: 'number' },
      price: { col: 'price', kind: 'number' },
      resellerPrice: { col: 'reseller_price', kind: 'number' },
      createdByUid: { col: 'created_by_uid', kind: 'string' },
      createdAt: { col: 'created_at', kind: 'timestamp' },
      updatedAt: { col: 'updated_at', kind: 'timestamp' },
    },
  },
  resellers: {
    table: 'resellers',
    hasStoreId: true,
    timestampFields: new Set(['createdAt', 'updatedAt']),
    cols: {
      name: { col: 'name', kind: 'string' },
      phone: { col: 'phone', kind: 'string' },
      isActive: { col: 'is_active', kind: 'boolean' },
      createdByUid: { col: 'created_by_uid', kind: 'string' },
      createdAt: { col: 'created_at', kind: 'timestamp' },
      updatedAt: { col: 'updated_at', kind: 'timestamp' },
    },
  },
  stockMovements: {
    table: 'stock_movements',
    hasStoreId: true,
    timestampFields: new Set(['debtUpdatedAt', 'createdAt']),
    cols: {
      type: { col: 'type', kind: 'string' },
      productId: { col: 'product_id', kind: 'string' },
      barcodeCode: { col: 'barcode_code', kind: 'string' },
      productName: { col: 'product_name', kind: 'string' },
      typeSummary: { col: 'type_summary', kind: 'string' },
      qty: { col: 'qty', kind: 'number' },
      inQty: { col: 'in_qty', kind: 'number' },
      unitPrice: { col: 'unit_price', kind: 'number' },
      totalAmount: { col: 'total_amount', kind: 'number' },
      shopeeResi: { col: 'shopee_resi', kind: 'string' },
      orderSource: { col: 'order_source', kind: 'string' },
      resellerId: { col: 'reseller_id', kind: 'string' },
      resellerName: { col: 'reseller_name', kind: 'string' },
      debtStatus: { col: 'debt_status', kind: 'string' },
      debtPaidQty: { col: 'debt_paid_qty', kind: 'number' },
      debtNote: { col: 'debt_note', kind: 'string' },
      debtUpdatedAt: { col: 'debt_updated_at', kind: 'timestamp' },
      dateKey: { col: 'date_key', kind: 'string' },
      operatorUid: { col: 'operator_uid', kind: 'string' },
      operatorName: { col: 'operator_name', kind: 'string' },
      createdAt: { col: 'created_at', kind: 'timestamp' },
    },
  },
  salesOrders: {
    table: 'sales_orders',
    hasStoreId: true,
    timestampFields: new Set(['createdAt']),
    cols: {
      resiNumber: { col: 'resi_number', kind: 'string' },
      items: { col: 'items', kind: 'json' },
      totalQty: { col: 'total_qty', kind: 'number' },
      totalRevenue: { col: 'total_revenue', kind: 'number' },
      totalCost: { col: 'total_cost', kind: 'number' },
      totalProfit: { col: 'total_profit', kind: 'number' },
      orderSource: { col: 'order_source', kind: 'string' },
      resellerId: { col: 'reseller_id', kind: 'string' },
      resellerName: { col: 'reseller_name', kind: 'string' },
      dateKey: { col: 'date_key', kind: 'string' },
      packedByUid: { col: 'packed_by_uid', kind: 'string' },
      packedByName: { col: 'packed_by_name', kind: 'string' },
      createdAt: { col: 'created_at', kind: 'timestamp' },
    },
  },
  dailySummaries: {
    table: 'daily_summaries',
    hasStoreId: true,
    timestampFields: new Set(['updatedAt']),
    cols: {
      dateKey: { col: 'date_key', kind: 'string' },
      totalOrders: { col: 'total_orders', kind: 'number' },
      totalRevenue: { col: 'total_revenue', kind: 'number' },
      totalCost: { col: 'total_cost', kind: 'number' },
      totalProfit: { col: 'total_profit', kind: 'number' },
      totalItemsOut: { col: 'total_items_out', kind: 'number' },
      totalItemsIn: { col: 'total_items_in', kind: 'number' },
      mainStore: { col: 'main_store', kind: 'json' },
      resellers: { col: 'resellers', kind: 'json' },
      productSales: { col: 'product_sales', kind: 'json' },
      updatedAt: { col: 'updated_at', kind: 'timestamp' },
    },
  },
  employees: {
    table: 'employees',
    hasStoreId: true,
    timestampFields: new Set(['createdAt', 'updatedAt']),
    cols: {
      employeeCode: { col: 'employee_code', kind: 'string' },
      name: { col: 'name', kind: 'string' },
      position: { col: 'position', kind: 'string' },
      department: { col: 'department', kind: 'string' },
      dailyWage: { col: 'daily_wage', kind: 'number' },
      overtimeRatePerHour: { col: 'overtime_rate_per_hour', kind: 'number' },
      isActive: { col: 'is_active', kind: 'boolean' },
      createdByUid: { col: 'created_by_uid', kind: 'string' },
      createdAt: { col: 'created_at', kind: 'timestamp' },
      updatedAt: { col: 'updated_at', kind: 'timestamp' },
    },
  },
  attendanceLogs: {
    table: 'attendance_logs',
    hasStoreId: true,
    timestampFields: new Set(['createdAt', 'updatedAt']),
    cols: {
      dateKey: { col: 'date_key', kind: 'string' },
      employeeId: { col: 'employee_id', kind: 'string' },
      employeeCode: { col: 'employee_code', kind: 'string' },
      employeeName: { col: 'employee_name', kind: 'string' },
      checkInTime: { col: 'check_in_time', kind: 'string' },
      checkOutTime: { col: 'check_out_time', kind: 'string' },
      normalStart: { col: 'normal_start', kind: 'string' },
      normalEnd: { col: 'normal_end', kind: 'string' },
      overtimeMinutes: { col: 'overtime_minutes', kind: 'number' },
      overtimeHours: { col: 'overtime_hours', kind: 'number' },
      overtimeRate: { col: 'overtime_rate', kind: 'number' },
      overtimePay: { col: 'overtime_pay', kind: 'number' },
      dailyWage: { col: 'daily_wage', kind: 'number' },
      wagePaid: { col: 'wage_paid', kind: 'boolean' },
      wasLate: { col: 'was_late', kind: 'boolean' },
      manualNote: { col: 'manual_note', kind: 'string' },
      isManualEntry: { col: 'is_manual_entry', kind: 'boolean' },
      status: { col: 'status', kind: 'string' },
      recordedByUid: { col: 'recorded_by_uid', kind: 'string' },
      createdAt: { col: 'created_at', kind: 'timestamp' },
      updatedAt: { col: 'updated_at', kind: 'timestamp' },
    },
  },
  quota_daily: {
    table: 'quota_daily',
    hasStoreId: false,
    timestampFields: new Set(['updatedAt']),
    cols: {
      dateKey: { col: 'date_key', kind: 'string' },
      reads: { col: 'reads_count', kind: 'number' },
      writes: { col: 'writes_count', kind: 'number' },
      deletes: { col: 'deletes_count', kind: 'number' },
      updatedAt: { col: 'updated_at', kind: 'timestamp' },
    },
  },
  storage_summary: {
    table: 'storage_summary',
    hasStoreId: false,
    timestampFields: new Set(['lastCalibratedAt', 'updatedAt']),
    cols: {
      total_docs_produk: { col: 'total_docs_produk', kind: 'number' },
      total_docs_transaksi: { col: 'total_docs_transaksi', kind: 'number' },
      total_docs_absen: { col: 'total_docs_absen', kind: 'number' },
      estimated_bytes: { col: 'estimated_bytes', kind: 'number' },
      lastCalibratedAt: { col: 'last_calibrated_at', kind: 'timestamp' },
      updatedAt: { col: 'updated_at', kind: 'timestamp' },
    },
  },
  system_metrics: {
    table: 'system_metrics',
    hasStoreId: false,
    timestampFields: new Set(['lastCalibratedAt', 'updatedAt']),
    cols: {
      dateKey: { col: 'date_key', kind: 'string' },
      reads: { col: 'reads_count', kind: 'number' },
      writes: { col: 'writes_count', kind: 'number' },
      deletes: { col: 'deletes_count', kind: 'number' },
      total_docs_produk: { col: 'total_docs_produk', kind: 'number' },
      total_docs_transaksi: { col: 'total_docs_transaksi', kind: 'number' },
      total_docs_absen: { col: 'total_docs_absen', kind: 'number' },
      estimated_bytes: { col: 'estimated_bytes', kind: 'number' },
      lastCalibratedAt: { col: 'last_calibrated_at', kind: 'timestamp' },
      updatedAt: { col: 'updated_at', kind: 'timestamp' },
    },
  },
};

export interface ParsedCollection {
  collectionKey: string;
  spec: TableSpec;
  storeId: string;
}

export interface ParsedDocPath extends ParsedCollection {
  id: string;
}

export function parseCollectionPath(rawPath: string): ParsedCollection {
  const parts = rawPath.split('/').filter(Boolean);
  if (parts.length === 1) {
    const colName = parts[0];
    const spec = TABLE_SPECS[colName];
    if (!spec) {
      throw new Error(`Koleksi tidak dikenal: ${colName}`);
    }
    return {
      collectionKey: colName,
      spec,
      storeId: '',
    };
  }
  if (parts.length === 3 && parts[0] === 'stores') {
    const storeId = parts[1];
    const colName = parts[2];
    const spec = TABLE_SPECS[colName];
    if (!spec || !spec.hasStoreId) {
      throw new Error(`Sub-koleksi tidak dikenal: ${rawPath}`);
    }
    return {
      collectionKey: colName,
      spec,
      storeId,
    };
  }
  throw new Error(`Path koleksi tidak valid: ${rawPath}`);
}

export function parseDocPath(rawPath: string): ParsedDocPath {
  const parts = rawPath.split('/').filter(Boolean);
  if (parts.length === 2) {
    const col = parseCollectionPath(parts[0]);
    return { ...col, id: parts[1] };
  }
  if (parts.length === 4 && parts[0] === 'stores') {
    const col = parseCollectionPath(`stores/${parts[1]}/${parts[2]}`);
    return { ...col, id: parts[3] };
  }
  throw new Error(`Path dokumen tidak valid: ${rawPath}`);
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  if ('__tsMs' in val || '__op' in val) return false;
  return true;
}

function isServerTimestampSentinel(val: unknown): boolean {
  return (
    typeof val === 'object' &&
    val !== null &&
    '__op' in val &&
    (val as { __op: unknown }).__op === 'serverTimestamp'
  );
}

function isIncrementSentinel(val: unknown): val is { __op: 'increment'; value: number } {
  return (
    typeof val === 'object' &&
    val !== null &&
    '__op' in val &&
    (val as { __op: unknown }).__op === 'increment'
  );
}

function resolveValue(existingVal: unknown, incomingVal: unknown, nowMs: number): unknown {
  if (isServerTimestampSentinel(incomingVal)) {
    return { __tsMs: nowMs };
  }
  if (isIncrementSentinel(incomingVal)) {
    const base = typeof existingVal === 'number' && Number.isFinite(existingVal) ? existingVal : 0;
    return base + Number(incomingVal.value || 0);
  }
  if (isPlainObject(incomingVal)) {
    const existingObj = isPlainObject(existingVal) ? existingVal : {};
    const out: Record<string, unknown> = { ...existingObj };
    for (const [k, v] of Object.entries(incomingVal)) {
      if (v === undefined) continue;
      out[k] = resolveValue(existingObj[k], v, nowMs);
    }
    return out;
  }
  return incomingVal;
}

function resolveFreshValue(incomingVal: unknown, nowMs: number): unknown {
  if (isServerTimestampSentinel(incomingVal)) {
    return { __tsMs: nowMs };
  }
  if (isIncrementSentinel(incomingVal)) {
    return Number(incomingVal.value || 0);
  }
  if (isPlainObject(incomingVal)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(incomingVal)) {
      if (v === undefined) continue;
      out[k] = resolveFreshValue(v, nowMs);
    }
    return out;
  }
  return incomingVal;
}

function applyDottedUpdate(
  existing: Record<string, unknown>,
  patch: Record<string, unknown>,
  nowMs: number,
): Record<string, unknown> {
  const next: Record<string, unknown> = structuredClone(existing);
  for (const [rawKey, rawVal] of Object.entries(patch)) {
    if (rawVal === undefined) continue;
    if (rawKey.includes('.')) {
      const segments = rawKey.split('.');
      let cursor: Record<string, unknown> = next;
      for (let i = 0; i < segments.length - 1; i += 1) {
        const seg = segments[i];
        if (!isPlainObject(cursor[seg])) {
          cursor[seg] = {};
        }
        cursor = cursor[seg] as Record<string, unknown>;
      }
      const last = segments[segments.length - 1];
      cursor[last] = resolveValue(cursor[last], rawVal, nowMs);
    } else {
      next[rawKey] = resolveValue(next[rawKey], rawVal, nowMs);
    }
  }
  return next;
}

export function applyWriteData(
  existing: Record<string, unknown> | null,
  op: WriteOp,
  nowMs: number,
): Record<string, unknown> {
  const incoming = op.data || {};
  if (op.type === 'set' && !op.merge) {
    return resolveFreshValue(incoming, nowMs) as Record<string, unknown>;
  }
  if (op.type === 'set' && op.merge) {
    const base = existing ? structuredClone(existing) : {};
    for (const [k, v] of Object.entries(incoming)) {
      if (v === undefined) continue;
      base[k] = resolveValue(base[k], v, nowMs);
    }
    return base;
  }
  if (!existing) {
    throw new Error(`Dokumen tidak ditemukan: ${op.path}`);
  }
  return applyDottedUpdate(existing, incoming, nowMs);
}

function comparableValue(val: unknown): number | string | boolean | null {
  if (val === null || val === undefined) return null;
  if (typeof val === 'object' && val !== null && '__tsMs' in val) {
    return Number((val as { __tsMs: unknown }).__tsMs || 0);
  }
  if (typeof val === 'boolean') return val ? 1 : 0;
  if (typeof val === 'number') return val;
  if (typeof val === 'string') return val;
  return JSON.stringify(val);
}

function matchesFilter(doc: StoredDoc, filter: QueryFilterInput): boolean {
  const fieldVal = filter.field === '__name__' ? doc.id : doc.data[filter.field];
  if (filter.op === 'array-contains') {
    return Array.isArray(fieldVal) && fieldVal.includes(filter.value);
  }
  if (filter.op === 'in') {
    const arr = Array.isArray(filter.value) ? filter.value : [];
    const target = comparableValue(fieldVal);
    return arr.some((item) => comparableValue(item) === target);
  }
  const left = comparableValue(fieldVal);
  const right = comparableValue(filter.value);
  switch (filter.op) {
    case '==':
      return left === right;
    case '!=':
      return left !== right;
    case '<':
      return left !== null && right !== null && left < right;
    case '<=':
      return left !== null && right !== null && left <= right;
    case '>':
      return left !== null && right !== null && left > right;
    case '>=':
      return left !== null && right !== null && left >= right;
    default:
      return false;
  }
}

function compareDocs(a: StoredDoc, b: StoredDoc, orders: QueryOrderInput[]): number {
  for (const o of orders) {
    const va = o.field === '__name__' ? a.id : comparableValue(a.data[o.field]);
    const vb = o.field === '__name__' ? b.id : comparableValue(b.data[o.field]);
    let cmp = 0;
    if (va === vb) cmp = 0;
    else if (va === null) cmp = -1;
    else if (vb === null) cmp = 1;
    else if (typeof va === 'number' && typeof vb === 'number') cmp = va - vb;
    else cmp = String(va).localeCompare(String(vb), 'en');
    if (cmp !== 0) {
      return o.dir === 'desc' ? -cmp : cmp;
    }
  }
  return a.id.localeCompare(b.id, 'en');
}

export function sanitizeUserDocForClient(
  collectionKey: string,
  doc: StoredDoc,
): StoredDoc {
  if (collectionKey !== 'users') return doc;
  const copy = { ...doc.data };
  delete copy.passwordHash;
  return { id: doc.id, data: copy, version: doc.version };
}

// ============================================================================
// MySQL Pool Management (Active when MYSQL_HOST & MYSQL_DATABASE are set)
// ============================================================================

let mysqlPool: Pool | null = null;
let schemaInitPromise: Promise<void> | null = null;

export function isMysqlConfigured(): boolean {
  return Boolean(
    process.env.MYSQL_HOST?.trim() && process.env.MYSQL_DATABASE?.trim(),
  );
}

function buildPoolOptions(useSsl: boolean): mysql.PoolOptions {
  const opts: mysql.PoolOptions = {
    host: process.env.MYSQL_HOST!.trim(),
    port: Number.parseInt(process.env.MYSQL_PORT || '3306', 10) || 3306,
    user: process.env.MYSQL_USER?.trim() || 'root',
    password: process.env.MYSQL_PASSWORD || '',
    database: process.env.MYSQL_DATABASE!.trim(),
    waitForConnections: true,
    connectionLimit: 10,
    connectTimeout: 10000,
    namedPlaceholders: false,
    multipleStatements: false,
    supportBigNumbers: true,
    bigNumberStrings: false,
  };
  if (useSsl) {
    opts.ssl = {
      rejectUnauthorized: process.env.MYSQL_SSL_REJECT_UNAUTHORIZED === 'true',
    };
  }
  return opts;
}

async function getMysqlPool(): Promise<Pool> {
  const explicitSsl = process.env.MYSQL_SSL?.trim().toLowerCase();
  const initialUseSsl = explicitSsl !== 'false';

  if (!mysqlPool) {
    mysqlPool = mysql.createPool(buildPoolOptions(initialUseSsl));
  }
  if (!schemaInitPromise) {
    schemaInitPromise = (async () => {
      try {
        await mysqlPool!.query('SELECT 1');
      } catch (err) {
        const code =
          typeof err === 'object' && err !== null && 'code' in err
            ? String((err as { code: unknown }).code)
            : '';
        if (!explicitSsl && code === 'HANDSHAKE_NO_SSL_SUPPORT') {
          await mysqlPool!.end().catch(() => {});
          mysqlPool = mysql.createPool(buildPoolOptions(false));
        } else {
          throw err;
        }
      }

      const schemaPath = path.resolve(process.cwd(), 'mysql', 'schema.sql');
      if (!fs.existsSync(schemaPath)) return;
      const rawSql = fs.readFileSync(schemaPath, 'utf8');
      const cleanedSql = rawSql
        .split(/\r?\n/)
        .filter((line) => !line.trimStart().startsWith('--'))
        .join('\n');
      const statements = cleanedSql
        .split(/;\s*(?:\r?\n|$)/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      for (const stmt of statements) {
        await mysqlPool!.query(stmt);
      }
    })().catch((err) => {
      schemaInitPromise = null;
      throw err;
    });
  }
  await schemaInitPromise;
  return mysqlPool;
}

function toTimestampMs(val: unknown): number | null {
  if (val === null || val === undefined) return null;
  if (typeof val === 'number' && Number.isFinite(val)) return Math.floor(val);
  if (typeof val === 'object' && val !== null && '__tsMs' in val) {
    const n = Number((val as { __tsMs: unknown }).__tsMs);
    return Number.isFinite(n) ? Math.floor(n) : null;
  }
  if (val instanceof Date) return val.getTime();
  return null;
}

function rowToDoc(spec: TableSpec, row: RowDataPacket): StoredDoc {
  const extraRaw = row.extra_data;
  let extraObj: Record<string, unknown> = {};
  if (typeof extraRaw === 'string' && extraRaw.trim()) {
    try {
      extraObj = JSON.parse(extraRaw) as Record<string, unknown>;
    } catch {
      extraObj = {};
    }
  } else if (extraRaw && typeof extraRaw === 'object') {
    extraObj = extraRaw as Record<string, unknown>;
  }

  const data: Record<string, unknown> = { ...extraObj };
  for (const [field, def] of Object.entries(spec.cols)) {
    const raw = row[def.col];
    if (raw === null || raw === undefined) continue;
    if (def.kind === 'boolean') {
      data[field] = Boolean(Number(raw));
    } else if (def.kind === 'number') {
      data[field] = Number(raw);
    } else if (def.kind === 'timestamp') {
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0) {
        data[field] = { __tsMs: n };
      } else {
        data[field] = null;
      }
    } else if (def.kind === 'json') {
      if (typeof raw === 'string') {
        try {
          data[field] = JSON.parse(raw);
        } catch {
          data[field] = raw;
        }
      } else {
        data[field] = raw;
      }
    } else {
      data[field] = String(raw);
    }
  }

  return {
    id: String(row.id),
    data,
    version: Number(row.version || 1),
  };
}

function docToRowColumns(
  spec: TableSpec,
  id: string,
  storeId: string,
  data: Record<string, unknown>,
): { colNames: string[]; values: unknown[] } {
  const colNames: string[] = [];
  const values: unknown[] = [];
  if (spec.hasStoreId) {
    colNames.push('store_id');
    values.push(storeId);
  }
  colNames.push('id');
  values.push(id);

  const extraData: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined) continue;
    const def = spec.cols[k];
    if (!def) {
      extraData[k] = v;
    }
  }

  for (const [field, def] of Object.entries(spec.cols)) {
    const val = data[field];
    colNames.push(def.col);
    if (val === undefined || val === null) {
      if (def.kind === 'boolean') values.push(0);
      else if (def.kind === 'number') {
        const nullableNum =
          field === 'costPrice' ||
          field === 'resellerPrice' ||
          field === 'inQty' ||
          field === 'debtPaidQty' ||
          field === 'totalCost' ||
          field === 'totalProfit' ||
          field === 'dailyWage' ||
          field === 'overtimeRatePerHour';
        values.push(nullableNum ? null : 0);
      } else if (def.kind === 'timestamp') {
        const nullableTs =
          field === 'activeSessionAt' ||
          field === 'debtUpdatedAt' ||
          field === 'lastCalibratedAt';
        values.push(nullableTs ? null : 0);
      } else if (def.kind === 'json') {
        values.push(
          field === 'features' ||
            field === 'items' ||
            field === 'activeSessions' ||
            field === 'keywords' ||
            field === 'customSpecs'
            ? JSON.stringify(field === 'features' ? { stok: true, absensi: false } : [])
            : null,
        );
      } else {
        const nullableStr =
          field === 'storeId' ||
          field === 'adminUid' ||
          field === 'adminUsername' ||
          field === 'storeName' ||
          field === 'orderSource' ||
          field === 'resellerId' ||
          field === 'resellerName' ||
          field === 'debtStatus' ||
          field === 'debtNote' ||
          field === 'manualNote';
        values.push(nullableStr ? null : '');
      }
      continue;
    }

    if (def.kind === 'boolean') {
      values.push(val ? 1 : 0);
    } else if (def.kind === 'number') {
      values.push(Number(val) || 0);
    } else if (def.kind === 'timestamp') {
      values.push(toTimestampMs(val) ?? 0);
    } else if (def.kind === 'json') {
      values.push(JSON.stringify(val));
    } else {
      values.push(String(val));
    }
  }

  colNames.push('extra_data');
  values.push(JSON.stringify(extraData));

  return { colNames, values };
}

function buildSqlWhere(
  spec: TableSpec,
  storeId: string,
  filters: QueryFilterInput[],
): { whereSql: string; params: unknown[]; postFilters: QueryFilterInput[] } {
  const clauses: string[] = [];
  const params: unknown[] = [];
  const postFilters: QueryFilterInput[] = [];

  if (spec.hasStoreId) {
    clauses.push('store_id = ?');
    params.push(storeId);
  }

  for (const f of filters) {
    if (f.field === '__name__') {
      if (f.op === 'in' && Array.isArray(f.value)) {
        if (f.value.length === 0) {
          clauses.push('1 = 0');
        } else {
          clauses.push(`id IN (${f.value.map(() => '?').join(',')})`);
          params.push(...f.value.map(String));
        }
      } else if (['==', '!=', '<', '<=', '>', '>='].includes(f.op)) {
        const sqlOp = f.op === '==' ? '=' : f.op;
        clauses.push(`id ${sqlOp} ?`);
        params.push(String(f.value));
      } else {
        postFilters.push(f);
      }
      continue;
    }

    const def = spec.cols[f.field];
    if (!def) {
      postFilters.push(f);
      continue;
    }

    if (f.op === 'array-contains') {
      if (def.kind === 'json') {
        clauses.push(`JSON_CONTAINS(${def.col}, ?)`);
        params.push(JSON.stringify(f.value));
      } else {
        postFilters.push(f);
      }
      continue;
    }

    if (f.op === 'in') {
      const arr = Array.isArray(f.value) ? f.value : [];
      if (arr.length === 0) {
        clauses.push('1 = 0');
      } else {
        clauses.push(`${def.col} IN (${arr.map(() => '?').join(',')})`);
        params.push(
          ...arr.map((v) =>
            def.kind === 'boolean'
              ? v
                ? 1
                : 0
              : def.kind === 'timestamp'
                ? toTimestampMs(v) ?? 0
                : v,
          ),
        );
      }
      continue;
    }

    const sqlOp = f.op === '==' ? '=' : f.op;
    if (!['=', '!=', '<', '<=', '>', '>='].includes(sqlOp)) {
      postFilters.push(f);
      continue;
    }

    if (f.value === null) {
      clauses.push(sqlOp === '=' ? `${def.col} IS NULL` : `${def.col} IS NOT NULL`);
      continue;
    }

    clauses.push(`${def.col} ${sqlOp} ?`);
    if (def.kind === 'boolean') params.push(f.value ? 1 : 0);
    else if (def.kind === 'timestamp') params.push(toTimestampMs(f.value) ?? 0);
    else params.push(f.value);
  }

  return {
    whereSql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
    params,
    postFilters,
  };
}

async function mysqlGetDoc(
  parsed: ParsedDocPath,
  conn?: PoolConnection,
  forUpdate = false,
): Promise<StoredDoc | null> {
  const executor = conn ?? (await getMysqlPool());
  const lockSql = forUpdate ? ' FOR UPDATE' : '';
  const sql = parsed.spec.hasStoreId
    ? `SELECT * FROM ${parsed.spec.table} WHERE store_id = ? AND id = ? LIMIT 1${lockSql}`
    : `SELECT * FROM ${parsed.spec.table} WHERE id = ? LIMIT 1${lockSql}`;
  const params = parsed.spec.hasStoreId ? [parsed.storeId, parsed.id] : [parsed.id];
  const [rows] = await executor.query<RowDataPacket[]>(sql, params);
  if (rows.length === 0) return null;
  return rowToDoc(parsed.spec, rows[0]);
}

async function mysqlUpsertDoc(
  parsed: ParsedDocPath,
  data: Record<string, unknown>,
  conn: PoolConnection,
): Promise<void> {
  const { colNames, values } = docToRowColumns(
    parsed.spec,
    parsed.id,
    parsed.storeId,
    data,
  );
  const placeholders = colNames.map(() => '?').join(', ');
  const updates = colNames
    .filter((c) => c !== 'id' && c !== 'store_id')
    .map((c) => `${c} = VALUES(${c})`);
  updates.push('version = version + 1');

  const sql = `INSERT INTO ${parsed.spec.table} (${colNames.join(', ')}) VALUES (${placeholders}) ON DUPLICATE KEY UPDATE ${updates.join(', ')}`;
  await conn.query(sql, values);
}

async function mysqlDeleteDoc(parsed: ParsedDocPath, conn: PoolConnection): Promise<void> {
  const sql = parsed.spec.hasStoreId
    ? `DELETE FROM ${parsed.spec.table} WHERE store_id = ? AND id = ?`
    : `DELETE FROM ${parsed.spec.table} WHERE id = ?`;
  const params = parsed.spec.hasStoreId ? [parsed.storeId, parsed.id] : [parsed.id];
  await conn.query(sql, params);
}

// ============================================================================
// Local File-Backed Persistence Fallback (Used when MYSQL_HOST is unset)
// ============================================================================

const LOCAL_DB_FILE = path.resolve(process.cwd(), '.data', 'gudangin-db.json');

interface LocalDbSnapshot {
  collections: Record<string, Record<string, { data: Record<string, unknown>; version: number }>>;
}

let localDbCache: LocalDbSnapshot | null = null;

function loadLocalDb(): LocalDbSnapshot {
  if (localDbCache) return localDbCache;
  try {
    if (fs.existsSync(LOCAL_DB_FILE)) {
      const raw = fs.readFileSync(LOCAL_DB_FILE, 'utf8');
      const parsed = JSON.parse(raw) as LocalDbSnapshot;
      if (parsed && typeof parsed === 'object' && parsed.collections) {
        localDbCache = parsed;
        return localDbCache;
      }
    }
  } catch {
    // Initialize fresh store if file is missing or unreadable
  }
  localDbCache = { collections: {} };
  return localDbCache;
}

function saveLocalDb(snapshot: LocalDbSnapshot): void {
  localDbCache = snapshot;
  const dir = path.dirname(LOCAL_DB_FILE);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpFile = `${LOCAL_DB_FILE}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(snapshot, null, 2), 'utf8');
  fs.renameSync(tmpFile, LOCAL_DB_FILE);
}

function getLocalCollectionBucketKey(parsed: ParsedCollection): string {
  return parsed.spec.hasStoreId
    ? `stores/${parsed.storeId}/${parsed.collectionKey}`
    : parsed.collectionKey;
}

let localTxLock: Promise<void> = Promise.resolve();

async function withLocalLock<T>(fn: () => Promise<T>): Promise<T> {
  const prev = localTxLock;
  let release!: () => void;
  localTxLock = new Promise<void>((res) => {
    release = res;
  });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

// ============================================================================
// Unified Database Operations (MySQL or Local Server Store)
// ============================================================================

export function generateDocId(): string {
  return crypto.randomUUID().replace(/-/g, '').slice(0, 20);
}

export async function dbGetDoc(rawPath: string): Promise<StoredDoc | null> {
  const parsed = parseDocPath(rawPath);
  if (isMysqlConfigured()) {
    return mysqlGetDoc(parsed);
  }
  const store = loadLocalDb();
  const bucket = store.collections[getLocalCollectionBucketKey(parsed)];
  const entry = bucket?.[parsed.id];
  if (!entry) return null;
  return {
    id: parsed.id,
    data: structuredClone(entry.data),
    version: entry.version,
  };
}

export async function dbQuery(req: QueryRequestBody): Promise<StoredDoc[]> {
  const parsed = parseCollectionPath(req.collectionPath);
  const filters = req.filters || [];
  const orders = req.orderBy || [];
  const maxLimit = Math.min(Math.max(1, Number(req.limit || 200)), 500);

  let docs: StoredDoc[] = [];

  if (isMysqlConfigured()) {
    const pool = await getMysqlPool();
    const { whereSql, params, postFilters } = buildSqlWhere(
      parsed.spec,
      parsed.storeId,
      filters,
    );

    const orderClauses: string[] = [];
    let canSortInSql = postFilters.length === 0 && !req.startAfterId;
    for (const o of orders) {
      if (o.field === '__name__') {
        orderClauses.push(`id ${o.dir === 'desc' ? 'DESC' : 'ASC'}`);
      } else if (parsed.spec.cols[o.field]) {
        orderClauses.push(
          `${parsed.spec.cols[o.field].col} ${o.dir === 'desc' ? 'DESC' : 'ASC'}`,
        );
      } else {
        canSortInSql = false;
      }
    }

    const orderSql =
      canSortInSql && orderClauses.length > 0
        ? ` ORDER BY ${orderClauses.join(', ')}, id ASC`
        : '';
    const limitSql = canSortInSql ? ` LIMIT ${maxLimit}` : '';
    const sql = `SELECT * FROM ${parsed.spec.table} ${whereSql}${orderSql}${limitSql}`;
    const [rows] = await pool.query<RowDataPacket[]>(sql, params);
    docs = rows.map((r) => rowToDoc(parsed.spec, r));
    if (postFilters.length > 0) {
      docs = docs.filter((d) => postFilters.every((f) => matchesFilter(d, f)));
    }
    if (!canSortInSql) {
      if (orders.length > 0) {
        docs.sort((a, b) => compareDocs(a, b, orders));
      }
      if (req.startAfterId) {
        const idx = docs.findIndex((d) => d.id === req.startAfterId);
        if (idx >= 0) docs = docs.slice(idx + 1);
      }
      docs = docs.slice(0, maxLimit);
    }
    return docs;
  }

  const store = loadLocalDb();
  const bucket = store.collections[getLocalCollectionBucketKey(parsed)] || {};
  docs = Object.entries(bucket).map(([id, entry]) => ({
    id,
    data: structuredClone(entry.data),
    version: entry.version,
  }));

  if (filters.length > 0) {
    docs = docs.filter((d) => filters.every((f) => matchesFilter(d, f)));
  }
  if (orders.length > 0) {
    docs.sort((a, b) => compareDocs(a, b, orders));
  }
  if (req.startAfterId) {
    const idx = docs.findIndex((d) => d.id === req.startAfterId);
    if (idx >= 0) {
      docs = docs.slice(idx + 1);
    }
  }
  return docs.slice(0, maxLimit);
}

export async function dbAggregate(
  req: AggregateRequestBody,
): Promise<Record<string, number>> {
  const parsed = parseCollectionPath(req.collectionPath);
  const filters = req.filters || [];

  let docs: StoredDoc[] = [];
  if (isMysqlConfigured()) {
    const pool = await getMysqlPool();
    const { whereSql, params, postFilters } = buildSqlWhere(
      parsed.spec,
      parsed.storeId,
      filters,
    );
    if (postFilters.length === 0) {
      const selectParts: string[] = [];
      for (const spec of req.fields) {
        if (spec.type === 'count') {
          selectParts.push(`COUNT(*) AS \`${spec.alias.replace(/[^a-zA-Z0-9_]/g, '')}\``);
        } else if (spec.type === 'sum' && spec.field && parsed.spec.cols[spec.field]) {
          const col = parsed.spec.cols[spec.field].col;
          selectParts.push(
            `COALESCE(SUM(${col}), 0) AS \`${spec.alias.replace(/[^a-zA-Z0-9_]/g, '')}\``,
          );
        }
      }
      if (selectParts.length === req.fields.length && selectParts.length > 0) {
        const sql = `SELECT ${selectParts.join(', ')} FROM ${parsed.spec.table} ${whereSql}`;
        const [rows] = await pool.query<RowDataPacket[]>(sql, params);
        const out: Record<string, number> = {};
        const row = rows[0] || {};
        for (const spec of req.fields) {
          const safeAlias = spec.alias.replace(/[^a-zA-Z0-9_]/g, '');
          out[spec.alias] = Number(row[safeAlias] || 0);
        }
        return out;
      }
    }
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT * FROM ${parsed.spec.table} ${whereSql}`,
      params,
    );
    docs = rows
      .map((r) => rowToDoc(parsed.spec, r))
      .filter((d) => postFilters.every((f) => matchesFilter(d, f)));
  } else {
    const store = loadLocalDb();
    const bucket = store.collections[getLocalCollectionBucketKey(parsed)] || {};
    docs = Object.entries(bucket)
      .map(([id, entry]) => ({
        id,
        data: entry.data,
        version: entry.version,
      }))
      .filter((d) => filters.every((f) => matchesFilter(d, f)));
  }

  const result: Record<string, number> = {};
  for (const f of req.fields) {
    if (f.type === 'count') {
      result[f.alias] = docs.length;
    } else if (f.type === 'sum' && f.field) {
      result[f.alias] = docs.reduce(
        (acc, d) => acc + (Number(d.data[f.field!] || 0) || 0),
        0,
      );
    }
  }
  return result;
}

export async function dbCommitTransaction(
  body: TransactionCommitBody,
  options?: { allowPasswordHashWrite?: boolean },
): Promise<void> {
  const nowMs = Date.now();

  if (isMysqlConfigured()) {
    const pool = await getMysqlPool();
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const readCache = new Map<string, StoredDoc | null>();
      for (const r of body.reads || []) {
        const parsed = parseDocPath(r.path);
        const current = await mysqlGetDoc(parsed, conn, true);
        const actualVer = current ? current.version : 0;
        if (actualVer !== r.version) {
          const err = new Error('Konflik transaksi data (versi berubah).');
          (err as Error & { statusCode?: number }).statusCode = 409;
          throw err;
        }
        readCache.set(r.path, current);
      }

      for (const op of body.writes || []) {
        const parsed = parseDocPath(op.path);
        if (
          !options?.allowPasswordHashWrite &&
          parsed.collectionKey === 'users' &&
          op.data &&
          'passwordHash' in op.data
        ) {
          delete op.data.passwordHash;
        }

        if (op.type === 'delete') {
          await mysqlDeleteDoc(parsed, conn);
          readCache.set(op.path, null);
          continue;
        }

        let existing = readCache.has(op.path)
          ? readCache.get(op.path)!
          : await mysqlGetDoc(parsed, conn, true);
        const nextData = applyWriteData(existing?.data ?? null, op, nowMs);
        if (
          !options?.allowPasswordHashWrite &&
          parsed.collectionKey === 'users' &&
          op.type === 'set' &&
          !op.merge &&
          existing?.data?.passwordHash &&
          !nextData.passwordHash
        ) {
          nextData.passwordHash = existing.data.passwordHash;
        }
        await mysqlUpsertDoc(parsed, nextData, conn);
        readCache.set(op.path, {
          id: parsed.id,
          data: nextData,
          version: (existing?.version ?? 0) + 1,
        });
      }

      await conn.commit();
      return;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  await withLocalLock(async () => {
    const snapshot = structuredClone(loadLocalDb());

    for (const r of body.reads || []) {
      const parsed = parseDocPath(r.path);
      const bucket = snapshot.collections[getLocalCollectionBucketKey(parsed)];
      const current = bucket?.[parsed.id];
      const actualVer = current ? current.version : 0;
      if (actualVer !== r.version) {
        const err = new Error('Konflik transaksi data (versi berubah).');
        (err as Error & { statusCode?: number }).statusCode = 409;
        throw err;
      }
    }

    for (const op of body.writes || []) {
      const parsed = parseDocPath(op.path);
      if (
        !options?.allowPasswordHashWrite &&
        parsed.collectionKey === 'users' &&
        op.data &&
        'passwordHash' in op.data
      ) {
        delete op.data.passwordHash;
      }

      const bucketKey = getLocalCollectionBucketKey(parsed);
      if (!snapshot.collections[bucketKey]) {
        snapshot.collections[bucketKey] = {};
      }
      const bucket = snapshot.collections[bucketKey];

      if (op.type === 'delete') {
        delete bucket[parsed.id];
        continue;
      }

      const existing = bucket[parsed.id] ?? null;
      const nextData = applyWriteData(existing?.data ?? null, op, nowMs);
      if (
        !options?.allowPasswordHashWrite &&
        parsed.collectionKey === 'users' &&
        op.type === 'set' &&
        !op.merge &&
        existing?.data?.passwordHash &&
        !nextData.passwordHash
      ) {
        nextData.passwordHash = existing.data.passwordHash;
      }
      bucket[parsed.id] = {
        data: nextData,
        version: (existing?.version ?? 0) + 1,
      };
    }

    saveLocalDb(snapshot);
  });
}

export async function dbApplyBatch(
  writes: WriteOp[],
  options?: { allowPasswordHashWrite?: boolean },
): Promise<void> {
  return dbCommitTransaction({ reads: [], writes }, options);
}
