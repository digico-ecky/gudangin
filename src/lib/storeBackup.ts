import {
  collection,
  type CollectionReference,
  db,
  doc,
  type DocumentData,
  documentId,
  type DocumentReference,
  getDoc,
  getDocs,
  limit,
  orderBy,
  type Query,
  type QueryDocumentSnapshot,
  type QuerySnapshot,
  query,
  serverTimestamp,
  startAfter,
  Timestamp,
  where,
  writeBatch,
} from './db';
import {
  applyMetricsToBatch,
  calibrateStorageSummary,
  flushPendingReads,
  trackReads,
} from './quotaTracker';
import {
  storeAttendanceConfigDocRef,
  storeAttendanceLogDocRef,
  storeAttendanceLogsCol,
  storeDailySummariesCol,
  storeDailySummaryDocRef,
  storeDocRef,
  storeEmployeeDocRef,
  storeEmployeesCol,
  storeMovementDocRef,
  storeMovementsCol,
  storeProductDocRef,
  storeProductsCol,
  storeResellerDocRef,
  storeResellersCol,
  storeSalesOrderDocRef,
  storeSalesOrdersCol,
} from './storeRefs';
import {
  getCutoffDateKey,
  getLocalDateKey,
  normalizeUsername,
  SUPERADMIN_USERNAME,
} from './utils';
import type { UserAccount } from '../types';

export const BACKUP_SCHEMA_VERSION = 1;
export const BACKUP_APP_ID = 'GudangIn';
const BACKUP_LOCAL_PREFIX = 'gudangin_store_json_backup_';
const VALID_DOC_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const ISO_UTC_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const MAX_BATCH_OPS = 450;
const EXPORT_PAGE_SIZE = 300;
const MAX_TRANSACTIONS_PER_COLLECTION = 10000;

export interface SerializedDocRecord {
  id: string;
  data: Record<string, unknown>;
}

export interface StoreBackupCounts {
  users: number;
  usernameLookup: number;
  products: number;
  resellers: number;
  employees: number;
  settings: number;
  stockMovements: number;
  salesOrders: number;
  attendanceLogs: number;
  totalDocs: number;
}

export type StoreBackupMode = 'incremental' | 'full_3months';

export interface StoreBackupPayload {
  schemaVersion: number;
  app: string;
  scope: 'master_and_3months' | 'incremental_store';
  exportedAt: string;
  exportedByUid: string;
  cutoffDateKey: string;
  sinceExportedAt?: string;
  storeId: string;
  storeName: string;
  counts: StoreBackupCounts;
  store: Record<string, unknown>;
  users: SerializedDocRecord[];
  usernameLookup: SerializedDocRecord[];
  master: {
    products: SerializedDocRecord[];
    resellers: SerializedDocRecord[];
    employees: SerializedDocRecord[];
    settings: SerializedDocRecord[];
  };
  transactions3Months: {
    stockMovements: SerializedDocRecord[];
    salesOrders: SerializedDocRecord[];
    attendanceLogs: SerializedDocRecord[];
    dailySummaries?: SerializedDocRecord[];
  };
}

export interface StoreSubcollectionsBundle {
  products: SerializedDocRecord[];
  resellers: SerializedDocRecord[];
  employees: SerializedDocRecord[];
  settings: SerializedDocRecord[];
  stockMovements: SerializedDocRecord[];
  salesOrders: SerializedDocRecord[];
  attendanceLogs: SerializedDocRecord[];
  dailySummaries?: SerializedDocRecord[];
}

export interface FullDatabaseBackupPayload {
  schemaVersion: number;
  app: string;
  scope: 'full_database';
  exportedAt: string;
  exportedByUid: string;
  counts: {
    stores: number;
    users: number;
    usernameLookup: number;
    system: number;
    totalSku: number;
    totalTransactions: number;
    totalDocs: number;
  };
  root: {
    system: SerializedDocRecord[];
    stores: SerializedDocRecord[];
    users: SerializedDocRecord[];
    usernameLookup: SerializedDocRecord[];
  };
  storeData: Record<string, StoreSubcollectionsBundle>;
}

export interface BackupStoreSummaryItem {
  storeId: string;
  storeName: string;
  skuCount: number;
  transactionsCount: number;
  totalDocs: number;
}

export interface ParsedBackupPreview {
  kind: 'full_database' | 'single_store';
  exportedAt: string;
  cutoffDateKey?: string;
  isIncremental?: boolean;
  sinceExportedAt?: string;
  totalSku: number;
  totalTransactions: number;
  totalDocs: number;
  stores: BackupStoreSummaryItem[];
  singleStorePayload?: StoreBackupPayload;
  fullDatabasePayload?: FullDatabaseBackupPayload;
}

export interface StoreBackupLocalRecord {
  exportedAt: string;
  dateKey: string;
  totalDocs: number;
  lastMode?: StoreBackupMode;
}

export interface BackupProgress {
  stage: string;
  completedDocs?: number;
  totalDocs?: number;
  currentBatch?: number;
  totalBatches?: number;
}

export interface RestoreResult {
  mode: 'single_store' | 'all_stores';
  storeId?: string;
  storeName?: string;
  restoredStoresCount: number;
  restoredDocs: number;
  batchesCommitted: number;
}

interface PendingWriteOp {
  ref: DocumentReference<DocumentData>;
  data: Record<string, unknown>;
}

function isLegacySerializedTimestamp(val: unknown): val is { __fsTimestampMs: number } {
  return (
    typeof val === 'object' &&
    val !== null &&
    '__fsTimestampMs' in val &&
    typeof (val as { __fsTimestampMs: unknown }).__fsTimestampMs === 'number' &&
    Number.isFinite((val as { __fsTimestampMs: number }).__fsTimestampMs)
  );
}

function isFirestoreTimestampLike(val: unknown): val is { toMillis: () => number } {
  return (
    typeof val === 'object' &&
    val !== null &&
    'toMillis' in val &&
    typeof (val as { toMillis: unknown }).toMillis === 'function'
  );
}

export function encodeFirestoreValue(val: unknown): unknown {
  if (val === null || val === undefined) return val;
  if (val instanceof Timestamp || isFirestoreTimestampLike(val)) {
    return new Date(val.toMillis()).toISOString();
  }
  if (val instanceof Date) {
    return val.toISOString();
  }
  if (Array.isArray(val)) {
    return val.map((item) => encodeFirestoreValue(item));
  }
  if (typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = encodeFirestoreValue(v);
      }
    }
    return out;
  }
  return val;
}

export function decodeFirestoreValue(val: unknown): unknown {
  if (val === null || val === undefined) return val;
  if (isLegacySerializedTimestamp(val)) {
    return Timestamp.fromMillis(val.__fsTimestampMs);
  }
  if (typeof val === 'string' && ISO_UTC_DATE_RE.test(val)) {
    const parsedMs = Date.parse(val);
    if (!Number.isNaN(parsedMs)) {
      return Timestamp.fromMillis(parsedMs);
    }
  }
  if (Array.isArray(val)) {
    return val.map((item) => decodeFirestoreValue(item));
  }
  if (typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = decodeFirestoreValue(v);
      }
    }
    return out;
  }
  return val;
}

function encodeDocData(data: DocumentData): Record<string, unknown> {
  return encodeFirestoreValue(data) as Record<string, unknown>;
}

function decodeDocData(data: Record<string, unknown>): Record<string, unknown> {
  return decodeFirestoreValue(data) as Record<string, unknown>;
}

export function getStoreLastBackupInfo(storeId: string): StoreBackupLocalRecord | null {
  try {
    const raw = window.localStorage.getItem(`${BACKUP_LOCAL_PREFIX}${storeId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoreBackupLocalRecord>;
    if (
      typeof parsed.exportedAt === 'string' &&
      typeof parsed.dateKey === 'string' &&
      typeof parsed.totalDocs === 'number'
    ) {
      return parsed as StoreBackupLocalRecord;
    }
    return null;
  } catch {
    return null;
  }
}

export function markStoreBackedUp(
  storeId: string,
  totalDocs: number,
  lastMode: StoreBackupMode = 'full_3months',
): StoreBackupLocalRecord {
  const record: StoreBackupLocalRecord = {
    exportedAt: new Date().toISOString(),
    dateKey: getLocalDateKey(),
    totalDocs,
    lastMode,
  };
  try {
    window.localStorage.setItem(`${BACKUP_LOCAL_PREFIX}${storeId}`, JSON.stringify(record));
  } catch {
    // Ignore storage quota errors
  }
  return record;
}

async function fetchAllCollectionDocs(
  colRef: CollectionReference<DocumentData>,
): Promise<SerializedDocRecord[]> {
  const results: SerializedDocRecord[] = [];
  let cursor: QueryDocumentSnapshot<DocumentData> | null = null;

  while (true) {
    const base = query(colRef, orderBy(documentId(), 'asc'));
    const q: Query<DocumentData> = cursor
      ? query(base, startAfter(cursor), limit(EXPORT_PAGE_SIZE))
      : query(base, limit(EXPORT_PAGE_SIZE));
    const snap: QuerySnapshot<DocumentData> = await getDocs(q);
    trackReads(Math.max(1, snap.docs.length));
    if (snap.empty) break;

    for (const d of snap.docs) {
      results.push({ id: d.id, data: encodeDocData(d.data()) });
    }
    if (snap.docs.length < EXPORT_PAGE_SIZE) break;
    cursor = snap.docs[snap.docs.length - 1];
  }

  return results;
}

async function fetchRecentTransactionDocs(
  colRef: CollectionReference<DocumentData>,
  cutoffDateKey: string,
): Promise<SerializedDocRecord[]> {
  const results: SerializedDocRecord[] = [];
  let cursor: QueryDocumentSnapshot<DocumentData> | null = null;

  while (results.length < MAX_TRANSACTIONS_PER_COLLECTION) {
    const base = query(
      colRef,
      where('dateKey', '>=', cutoffDateKey),
      orderBy('dateKey', 'asc'),
    );
    const q: Query<DocumentData> = cursor
      ? query(base, startAfter(cursor), limit(EXPORT_PAGE_SIZE))
      : query(base, limit(EXPORT_PAGE_SIZE));
    const snap: QuerySnapshot<DocumentData> = await getDocs(q);
    trackReads(Math.max(1, snap.docs.length));
    if (snap.empty) break;

    for (const d of snap.docs) {
      results.push({ id: d.id, data: encodeDocData(d.data()) });
    }
    if (snap.docs.length < EXPORT_PAGE_SIZE) break;
    cursor = snap.docs[snap.docs.length - 1];
  }

  return results;
}

async function fetchDocsAfterTimestamp(
  colRef: CollectionReference<DocumentData>,
  fieldName: 'createdAt' | 'updatedAt' | 'debtUpdatedAt',
  sinceTs: Timestamp,
): Promise<SerializedDocRecord[]> {
  const results: SerializedDocRecord[] = [];
  let cursor: QueryDocumentSnapshot<DocumentData> | null = null;

  while (results.length < MAX_TRANSACTIONS_PER_COLLECTION) {
    const base = query(
      colRef,
      where(fieldName, '>', sinceTs),
      orderBy(fieldName, 'asc'),
    );
    const q: Query<DocumentData> = cursor
      ? query(base, startAfter(cursor), limit(EXPORT_PAGE_SIZE))
      : query(base, limit(EXPORT_PAGE_SIZE));
    const snap: QuerySnapshot<DocumentData> = await getDocs(q);
    trackReads(Math.max(1, snap.docs.length));
    if (snap.empty) break;

    for (const d of snap.docs) {
      results.push({ id: d.id, data: encodeDocData(d.data()) });
    }
    if (snap.docs.length < EXPORT_PAGE_SIZE) break;
    cursor = snap.docs[snap.docs.length - 1];
  }

  return results;
}

async function fetchIncrementalStockMovements(
  storeId: string,
  sinceTs: Timestamp,
): Promise<SerializedDocRecord[]> {
  const colRef = storeMovementsCol(storeId);
  const [createdDocs, debtUpdatedDocs] = await Promise.all([
    fetchDocsAfterTimestamp(colRef, 'createdAt', sinceTs),
    fetchDocsAfterTimestamp(colRef, 'debtUpdatedAt', sinceTs).catch(() => []),
  ]);
  const mergedMap = new Map<string, SerializedDocRecord>();
  for (const rec of createdDocs) mergedMap.set(rec.id, rec);
  for (const rec of debtUpdatedDocs) mergedMap.set(rec.id, rec);
  return Array.from(mergedMap.values());
}

async function fetchUsernameLookupsByNames(
  usernames: Set<string>,
): Promise<SerializedDocRecord[]> {
  const cleanList = Array.from(usernames).filter(
    (u) => Boolean(u) && u !== SUPERADMIN_USERNAME,
  );
  const lookupResults = await Promise.all(
    cleanList.map(async (uname) => {
      try {
        const snap = await getDoc(doc(db, 'username_lookup', uname));
        trackReads(1);
        if (snap.exists()) {
          return { id: snap.id, data: encodeDocData(snap.data()) } as SerializedDocRecord;
        }
      } catch {
        // Ignore missing lookup docs
      }
      return null;
    }),
  );
  return lookupResults.filter((x): x is SerializedDocRecord => x !== null);
}

async function fetchStoreUsersAndLookups(
  storeId: string,
  adminUsername?: string,
): Promise<{
  users: SerializedDocRecord[];
  usernameLookup: SerializedDocRecord[];
}> {
  const users: SerializedDocRecord[] = [];
  let cursor: QueryDocumentSnapshot<DocumentData> | null = null;

  while (true) {
    const base = query(collection(db, 'users'), where('storeId', '==', storeId));
    const q: Query<DocumentData> = cursor
      ? query(base, startAfter(cursor), limit(100))
      : query(base, limit(100));
    const snap: QuerySnapshot<DocumentData> = await getDocs(q);
    trackReads(Math.max(1, snap.docs.length));
    if (snap.empty) break;

    for (const d of snap.docs) {
      users.push({ id: d.id, data: encodeDocData(d.data()) });
    }
    if (snap.docs.length < 100) break;
    cursor = snap.docs[snap.docs.length - 1];
  }

  const usernames = new Set<string>();
  if (adminUsername) {
    const clean = normalizeUsername(adminUsername);
    if (clean && clean !== SUPERADMIN_USERNAME) usernames.add(clean);
  }
  for (const u of users) {
    const rawUname = (u.data as Partial<UserAccount>).username || '';
    const clean = normalizeUsername(String(rawUname));
    if (clean && clean !== SUPERADMIN_USERNAME) usernames.add(clean);
  }

  const usernameLookup = await fetchUsernameLookupsByNames(usernames);
  return { users, usernameLookup };
}

export async function exportStoreBackup(
  storeId: string,
  exportedByUid: string,
  onProgress?: (progress: BackupProgress) => void,
  options?: { mode?: StoreBackupMode },
): Promise<{
  payload: StoreBackupPayload;
  fileName: string;
  localRecord: StoreBackupLocalRecord;
  modeUsed: StoreBackupMode;
}> {
  const prevBackup = getStoreLastBackupInfo(storeId);
  const parsedPrevMs = prevBackup ? Date.parse(prevBackup.exportedAt) : Number.NaN;
  const canUseIncremental =
    options?.mode === 'incremental' && Boolean(prevBackup) && !Number.isNaN(parsedPrevMs);
  const modeUsed: StoreBackupMode = canUseIncremental ? 'incremental' : 'full_3months';

  onProgress?.({ stage: 'Membaca profil toko & akun pengguna...' });
  const storeSnap = await getDoc(storeDocRef(storeId));
  trackReads(1);
  if (!storeSnap.exists()) {
    throw new Error(`Toko "${storeId}" tidak ditemukan di database.`);
  }
  const storeData = encodeDocData(storeSnap.data());
  const storeName =
    typeof storeData.name === 'string' && storeData.name.trim()
      ? storeData.name.trim()
      : storeId;
  const adminUsername =
    typeof storeData.adminUsername === 'string' ? storeData.adminUsername : undefined;

  const cutoffDateKey = getCutoffDateKey(3);

  const [{ users, usernameLookup }, products, resellers, employees, settings] =
    await Promise.all([
      fetchStoreUsersAndLookups(storeId, adminUsername),
      fetchAllCollectionDocs(storeProductsCol(storeId)),
      fetchAllCollectionDocs(storeResellersCol(storeId)),
      fetchAllCollectionDocs(storeEmployeesCol(storeId)),
      fetchAllCollectionDocs(collection(db, 'stores', storeId, 'settings')),
    ]);

  let stockMovements: SerializedDocRecord[] = [];
  let salesOrders: SerializedDocRecord[] = [];
  let attendanceLogs: SerializedDocRecord[] = [];
  let dailySummaries: SerializedDocRecord[] = [];

  if (modeUsed === 'incremental' && prevBackup) {
    const sinceTs = Timestamp.fromMillis(parsedPrevMs);
    onProgress?.({
      stage: `Mode Inkremental: mengambil transaksi baru/diubah sejak ${new Date(parsedPrevMs).toLocaleString('id-ID')}...`,
    });
    [stockMovements, salesOrders, attendanceLogs, dailySummaries] = await Promise.all([
      fetchIncrementalStockMovements(storeId, sinceTs),
      fetchDocsAfterTimestamp(storeSalesOrdersCol(storeId), 'createdAt', sinceTs),
      fetchDocsAfterTimestamp(storeAttendanceLogsCol(storeId), 'updatedAt', sinceTs),
      fetchDocsAfterTimestamp(storeDailySummariesCol(storeId), 'updatedAt', sinceTs),
    ]);
  } else {
    onProgress?.({ stage: `Membaca transaksi 3 bulan terakhir (mulai ${cutoffDateKey})...` });
    [stockMovements, salesOrders, attendanceLogs, dailySummaries] = await Promise.all([
      fetchRecentTransactionDocs(storeMovementsCol(storeId), cutoffDateKey),
      fetchRecentTransactionDocs(storeSalesOrdersCol(storeId), cutoffDateKey),
      fetchRecentTransactionDocs(storeAttendanceLogsCol(storeId), cutoffDateKey),
      fetchRecentTransactionDocs(storeDailySummariesCol(storeId), cutoffDateKey),
    ]);
  }

  await flushPendingReads(true);

  const totalDocs =
    1 +
    users.length +
    usernameLookup.length +
    products.length +
    resellers.length +
    employees.length +
    settings.length +
    stockMovements.length +
    salesOrders.length +
    attendanceLogs.length +
    dailySummaries.length;

  const counts: StoreBackupCounts = {
    users: users.length,
    usernameLookup: usernameLookup.length,
    products: products.length,
    resellers: resellers.length,
    employees: employees.length,
    settings: settings.length,
    stockMovements: stockMovements.length,
    salesOrders: salesOrders.length,
    attendanceLogs: attendanceLogs.length,
    totalDocs,
  };

  const payload: StoreBackupPayload = {
    schemaVersion: BACKUP_SCHEMA_VERSION,
    app: BACKUP_APP_ID,
    scope: modeUsed === 'incremental' ? 'incremental_store' : 'master_and_3months',
    exportedAt: new Date().toISOString(),
    exportedByUid,
    cutoffDateKey,
    ...(modeUsed === 'incremental' && prevBackup
      ? { sinceExportedAt: prevBackup.exportedAt }
      : {}),
    storeId,
    storeName,
    counts,
    store: storeData,
    users,
    usernameLookup,
    master: {
      products,
      resellers,
      employees,
      settings,
    },
    transactions3Months: {
      stockMovements,
      salesOrders,
      attendanceLogs,
      dailySummaries,
    },
  };

  const dateStr = getLocalDateKey();
  const fileName =
    modeUsed === 'incremental'
      ? `gudangin-backup-inc-${storeId}-${dateStr}.json`
      : `gudangin-backup-${storeId}-${dateStr}.json`;
  const localRecord = markStoreBackedUp(storeId, totalDocs, modeUsed);

  return { payload, fileName, localRecord, modeUsed };
}

export async function exportFullDatabaseBackup(
  exportedByUid: string,
  onProgress?: (progress: BackupProgress) => void,
): Promise<{
  payload: FullDatabaseBackupPayload;
  fileName: string;
}> {
  onProgress?.({ stage: 'Membaca koleksi root (/stores, /users, /system)...' });

  const [bootstrapSnap, storesRecords, usersRecords] = await Promise.all([
    getDoc(doc(db, 'system', 'bootstrap')).catch(() => null),
    fetchAllCollectionDocs(collection(db, 'stores')),
    fetchAllCollectionDocs(collection(db, 'users')),
  ]);
  if (bootstrapSnap) trackReads(1);

  const systemRecords: SerializedDocRecord[] =
    bootstrapSnap && bootstrapSnap.exists()
      ? [{ id: bootstrapSnap.id, data: encodeDocData(bootstrapSnap.data()) }]
      : [];

  const usernames = new Set<string>();
  for (const s of storesRecords) {
    const adminUname = typeof s.data.adminUsername === 'string' ? s.data.adminUsername : '';
    const clean = normalizeUsername(adminUname);
    if (clean && clean !== SUPERADMIN_USERNAME) usernames.add(clean);
  }
  for (const u of usersRecords) {
    const uname = typeof u.data.username === 'string' ? u.data.username : '';
    const clean = normalizeUsername(uname);
    if (clean && clean !== SUPERADMIN_USERNAME) usernames.add(clean);
  }

  onProgress?.({ stage: 'Membaca peta /username_lookup...' });
  const usernameLookupRecords = await fetchUsernameLookupsByNames(usernames);

  const storeData: Record<string, StoreSubcollectionsBundle> = {};
  let totalSku = 0;
  let totalTransactions = 0;

  for (let i = 0; i < storesRecords.length; i += 1) {
    const storeRec = storesRecords[i];
    const storeLabel =
      typeof storeRec.data.name === 'string' && storeRec.data.name.trim()
        ? storeRec.data.name.trim()
        : storeRec.id;

    onProgress?.({
      stage: `Mengekspor data toko ${i + 1}/${storesRecords.length}: ${storeLabel}...`,
      completedDocs: i,
      totalDocs: storesRecords.length,
    });

    const [
      products,
      resellers,
      employees,
      settings,
      stockMovements,
      salesOrders,
      attendanceLogs,
      dailySummaries,
    ] = await Promise.all([
      fetchAllCollectionDocs(storeProductsCol(storeRec.id)),
      fetchAllCollectionDocs(storeResellersCol(storeRec.id)),
      fetchAllCollectionDocs(storeEmployeesCol(storeRec.id)),
      fetchAllCollectionDocs(collection(db, 'stores', storeRec.id, 'settings')),
      fetchAllCollectionDocs(storeMovementsCol(storeRec.id)),
      fetchAllCollectionDocs(storeSalesOrdersCol(storeRec.id)),
      fetchAllCollectionDocs(storeAttendanceLogsCol(storeRec.id)),
      fetchAllCollectionDocs(storeDailySummariesCol(storeRec.id)),
    ]);

    storeData[storeRec.id] = {
      products,
      resellers,
      employees,
      settings,
      stockMovements,
      salesOrders,
      attendanceLogs,
      dailySummaries,
    };

    const storeTxCount =
      stockMovements.length + salesOrders.length + attendanceLogs.length;
    totalSku += products.length;
    totalTransactions += storeTxCount;

    const storeDocTotal =
      1 +
      products.length +
      resellers.length +
      employees.length +
      settings.length +
      dailySummaries.length +
      storeTxCount;
    markStoreBackedUp(storeRec.id, storeDocTotal);
  }

  await flushPendingReads(true);

  const subcollectionsTotal = Object.values(storeData).reduce(
    (sum, b) =>
      sum +
      b.products.length +
      b.resellers.length +
      b.employees.length +
      b.settings.length +
      (b.dailySummaries?.length || 0) +
      b.stockMovements.length +
      b.salesOrders.length +
      b.attendanceLogs.length,
    0,
  );

  const totalDocs =
    systemRecords.length +
    storesRecords.length +
    usersRecords.length +
    usernameLookupRecords.length +
    subcollectionsTotal;

  const payload: FullDatabaseBackupPayload = {
    schemaVersion: BACKUP_SCHEMA_VERSION,
    app: BACKUP_APP_ID,
    scope: 'full_database',
    exportedAt: new Date().toISOString(),
    exportedByUid,
    counts: {
      stores: storesRecords.length,
      users: usersRecords.length,
      usernameLookup: usernameLookupRecords.length,
      system: systemRecords.length,
      totalSku,
      totalTransactions,
      totalDocs,
    },
    root: {
      system: systemRecords,
      stores: storesRecords,
      users: usersRecords,
      usernameLookup: usernameLookupRecords,
    },
    storeData,
  };

  const fileName = `gudangin-backup-${getLocalDateKey()}.json`;
  return { payload, fileName };
}

export function triggerJsonBackupDownload(
  payload: StoreBackupPayload | FullDatabaseBackupPayload,
  fileName: string,
): void {
  const json = JSON.stringify(payload, null, 2);
  const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function isValidRecordArray(arr: unknown): arr is SerializedDocRecord[] {
  if (!Array.isArray(arr)) return false;
  for (const item of arr) {
    if (
      typeof item !== 'object' ||
      item === null ||
      typeof (item as SerializedDocRecord).id !== 'string' ||
      !VALID_DOC_ID_RE.test((item as SerializedDocRecord).id) ||
      typeof (item as SerializedDocRecord).data !== 'object' ||
      (item as SerializedDocRecord).data === null ||
      Array.isArray((item as SerializedDocRecord).data)
    ) {
      return false;
    }
  }
  return true;
}

function parseSingleStoreObject(obj: Partial<StoreBackupPayload>): StoreBackupPayload {
  if (typeof obj.storeId !== 'string' || !VALID_DOC_ID_RE.test(obj.storeId)) {
    throw new Error('ID toko di dalam file backup tidak valid.');
  }
  if (typeof obj.store !== 'object' || obj.store === null || Array.isArray(obj.store)) {
    throw new Error('Data profil toko di dalam file backup tidak ditemukan.');
  }
  if (
    !obj.master ||
    !obj.transactions3Months ||
    !isValidRecordArray(obj.users) ||
    !isValidRecordArray(obj.usernameLookup) ||
    !isValidRecordArray(obj.master.products) ||
    !isValidRecordArray(obj.master.resellers) ||
    !isValidRecordArray(obj.master.employees) ||
    !isValidRecordArray(obj.master.settings) ||
    !isValidRecordArray(obj.transactions3Months.stockMovements) ||
    !isValidRecordArray(obj.transactions3Months.salesOrders) ||
    !isValidRecordArray(obj.transactions3Months.attendanceLogs)
  ) {
    throw new Error(
      'Beberapa koleksi wajib atau ID dokumen pada file backup toko rusak atau tidak lengkap.',
    );
  }

  const totalDocs =
    1 +
    obj.users.length +
    obj.usernameLookup.length +
    obj.master.products.length +
    obj.master.resellers.length +
    obj.master.employees.length +
    obj.master.settings.length +
    obj.transactions3Months.stockMovements.length +
    obj.transactions3Months.salesOrders.length +
    obj.transactions3Months.attendanceLogs.length;

  const storeName =
    typeof obj.storeName === 'string' && obj.storeName.trim()
      ? obj.storeName.trim()
      : typeof obj.store.name === 'string' && obj.store.name.trim()
        ? obj.store.name.trim()
        : obj.storeId;

  const normalizedScope: StoreBackupPayload['scope'] =
    obj.scope === 'incremental_store' ? 'incremental_store' : 'master_and_3months';

  return {
    schemaVersion: BACKUP_SCHEMA_VERSION,
    app: BACKUP_APP_ID,
    scope: normalizedScope,
    exportedAt: typeof obj.exportedAt === 'string' ? obj.exportedAt : new Date().toISOString(),
    exportedByUid: typeof obj.exportedByUid === 'string' ? obj.exportedByUid : '',
    cutoffDateKey: typeof obj.cutoffDateKey === 'string' ? obj.cutoffDateKey : '',
    ...(typeof obj.sinceExportedAt === 'string'
      ? { sinceExportedAt: obj.sinceExportedAt }
      : {}),
    storeId: obj.storeId,
    storeName,
    counts: {
      users: obj.users.length,
      usernameLookup: obj.usernameLookup.length,
      products: obj.master.products.length,
      resellers: obj.master.resellers.length,
      employees: obj.master.employees.length,
      settings: obj.master.settings.length,
      stockMovements: obj.transactions3Months.stockMovements.length,
      salesOrders: obj.transactions3Months.salesOrders.length,
      attendanceLogs: obj.transactions3Months.attendanceLogs.length,
      totalDocs,
    },
    store: obj.store,
    users: obj.users,
    usernameLookup: obj.usernameLookup,
    master: obj.master,
    transactions3Months: obj.transactions3Months,
  };
}

function parseFullDatabaseObject(
  obj: Partial<FullDatabaseBackupPayload>,
): FullDatabaseBackupPayload {
  if (
    !obj.root ||
    !isValidRecordArray(obj.root.system) ||
    !isValidRecordArray(obj.root.stores) ||
    !isValidRecordArray(obj.root.users) ||
    !isValidRecordArray(obj.root.usernameLookup) ||
    typeof obj.storeData !== 'object' ||
    obj.storeData === null ||
    Array.isArray(obj.storeData)
  ) {
    throw new Error('Struktur koleksi root atau subkoleksi file Full Backup tidak valid.');
  }

  let totalSku = 0;
  let totalTransactions = 0;
  let subDocs = 0;
  const normalizedStoreData: Record<string, StoreSubcollectionsBundle> = {};

  for (const storeRec of obj.root.stores) {
    const rawBundle = (obj.storeData as Record<string, Partial<StoreSubcollectionsBundle>>)[
      storeRec.id
    ];
    if (!rawBundle) {
      throw new Error(`Data subkoleksi untuk toko "${storeRec.id}" tidak ditemukan.`);
    }
    const products = rawBundle.products || [];
    const resellers = rawBundle.resellers || [];
    const employees = rawBundle.employees || [];
    const settings = rawBundle.settings || [];
    const stockMovements = rawBundle.stockMovements || [];
    const salesOrders = rawBundle.salesOrders || [];
    const attendanceLogs = rawBundle.attendanceLogs || [];
    const dailySummaries = rawBundle.dailySummaries || [];

    if (
      !isValidRecordArray(products) ||
      !isValidRecordArray(resellers) ||
      !isValidRecordArray(employees) ||
      !isValidRecordArray(settings) ||
      !isValidRecordArray(stockMovements) ||
      !isValidRecordArray(salesOrders) ||
      !isValidRecordArray(attendanceLogs) ||
      !isValidRecordArray(dailySummaries)
    ) {
      throw new Error(`Dokumen subkoleksi pada toko "${storeRec.id}" tidak valid.`);
    }

    normalizedStoreData[storeRec.id] = {
      products,
      resellers,
      employees,
      settings,
      stockMovements,
      salesOrders,
      attendanceLogs,
      dailySummaries,
    };

    const tx = stockMovements.length + salesOrders.length + attendanceLogs.length;
    totalSku += products.length;
    totalTransactions += tx;
    subDocs +=
      products.length +
      resellers.length +
      employees.length +
      settings.length +
      dailySummaries.length +
      tx;
  }

  const totalDocs =
    obj.root.system.length +
    obj.root.stores.length +
    obj.root.users.length +
    obj.root.usernameLookup.length +
    subDocs;

  return {
    schemaVersion: BACKUP_SCHEMA_VERSION,
    app: BACKUP_APP_ID,
    scope: 'full_database',
    exportedAt: typeof obj.exportedAt === 'string' ? obj.exportedAt : new Date().toISOString(),
    exportedByUid: typeof obj.exportedByUid === 'string' ? obj.exportedByUid : '',
    counts: {
      stores: obj.root.stores.length,
      users: obj.root.users.length,
      usernameLookup: obj.root.usernameLookup.length,
      system: obj.root.system.length,
      totalSku,
      totalTransactions,
      totalDocs,
    },
    root: {
      system: obj.root.system,
      stores: obj.root.stores,
      users: obj.root.users,
      usernameLookup: obj.root.usernameLookup,
    },
    storeData: normalizedStoreData,
  };
}

export function parseAndValidateBackupFile(rawJson: string): ParsedBackupPreview {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error('File bukan format JSON yang valid.');
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Struktur root file backup tidak valid.');
  }

  const header = parsed as { app?: unknown; schemaVersion?: unknown; scope?: unknown };
  if (header.app !== BACKUP_APP_ID) {
    throw new Error('File ini bukan backup database GudangIn.');
  }
  if (header.schemaVersion !== BACKUP_SCHEMA_VERSION) {
    throw new Error(`Versi skema backup (${String(header.schemaVersion)}) tidak didukung.`);
  }

  if (header.scope === 'full_database') {
    const full = parseFullDatabaseObject(parsed as Partial<FullDatabaseBackupPayload>);
    const stores: BackupStoreSummaryItem[] = full.root.stores.map((s) => {
      const b = full.storeData[s.id];
      const txCount =
        b.stockMovements.length + b.salesOrders.length + b.attendanceLogs.length;
      const storeName =
        typeof s.data.name === 'string' && s.data.name.trim() ? s.data.name.trim() : s.id;
      const storeUsersCount = full.root.users.filter((u) => u.data.storeId === s.id).length;
      const storeLookupCount = full.root.usernameLookup.filter(
        (l) => l.data.storeId === s.id,
      ).length;
      return {
        storeId: s.id,
        storeName,
        skuCount: b.products.length,
        transactionsCount: txCount,
        totalDocs:
          1 +
          storeUsersCount +
          storeLookupCount +
          b.products.length +
          b.resellers.length +
          b.employees.length +
          b.settings.length +
          txCount,
      };
    });

    return {
      kind: 'full_database',
      exportedAt: full.exportedAt,
      totalSku: full.counts.totalSku,
      totalTransactions: full.counts.totalTransactions,
      totalDocs: full.counts.totalDocs,
      stores,
      fullDatabasePayload: full,
    };
  }

  const single = parseSingleStoreObject(parsed as Partial<StoreBackupPayload>);
  const txCount =
    single.counts.stockMovements +
    single.counts.salesOrders +
    single.counts.attendanceLogs;

  return {
    kind: 'single_store',
    exportedAt: single.exportedAt,
    cutoffDateKey: single.cutoffDateKey,
    isIncremental: single.scope === 'incremental_store',
    sinceExportedAt: single.sinceExportedAt,
    totalSku: single.counts.products,
    totalTransactions: txCount,
    totalDocs: single.counts.totalDocs,
    stores: [
      {
        storeId: single.storeId,
        storeName: single.storeName,
        skuCount: single.counts.products,
        transactionsCount: txCount,
        totalDocs: single.counts.totalDocs,
      },
    ],
    singleStorePayload: single,
  };
}

function ensureTimestamp(val: unknown): Timestamp {
  if (val instanceof Timestamp) return val;
  if (isFirestoreTimestampLike(val)) return Timestamp.fromMillis(val.toMillis());
  return Timestamp.now();
}

function buildStorePhaseWrites(
  params: {
    storeId: string;
    storeData: Record<string, unknown>;
    users: SerializedDocRecord[];
    usernameLookup: SerializedDocRecord[];
    bundle: StoreSubcollectionsBundle;
  },
  superAdminUid: string,
): { phase1: PendingWriteOp[]; phase2: PendingWriteOp[] } {
  const { storeId, storeData, users, usernameLookup, bundle } = params;
  const phase1: PendingWriteOp[] = [];
  const phase2: PendingWriteOp[] = [];

  // 1. Store doc (must be first so store exists for subsequent checks)
  const storePayload = decodeDocData(storeData);
  storePayload.createdByUid =
    typeof storePayload.createdByUid === 'string' && VALID_DOC_ID_RE.test(storePayload.createdByUid)
      ? storePayload.createdByUid
      : superAdminUid;
  storePayload.createdAt = ensureTimestamp(storePayload.createdAt);
  storePayload.subscriptionExpiresAt = ensureTimestamp(storePayload.subscriptionExpiresAt);
  storePayload.updatedAt = serverTimestamp();
  phase1.push({ ref: storeDocRef(storeId), data: storePayload });

  // 2. Store Users
  for (const rec of users) {
    const data = decodeDocData(rec.data);
    if (String(data.username || '') === SUPERADMIN_USERNAME) continue;
    data.uid = typeof data.uid === 'string' && VALID_DOC_ID_RE.test(data.uid) ? data.uid : rec.id;
    data.storeId = storeId;
    data.createdAt = ensureTimestamp(data.createdAt);
    data.updatedAt = serverTimestamp();
    phase1.push({ ref: doc(db, 'users', rec.id), data });
  }

  // 3. Username Lookups
  for (const rec of usernameLookup) {
    const cleanUname = normalizeUsername(rec.id);
    if (!cleanUname || cleanUname === SUPERADMIN_USERNAME) continue;
    const data = decodeDocData(rec.data);
    data.storeId = storeId;
    data.updatedAt = serverTimestamp();
    phase1.push({ ref: doc(db, 'username_lookup', cleanUname), data });
  }

  // 4. Master: Products
  for (const rec of bundle.products) {
    const data = decodeDocData(rec.data);
    data.createdAt = ensureTimestamp(data.createdAt);
    data.updatedAt = serverTimestamp();
    phase1.push({ ref: storeProductDocRef(storeId, rec.id), data });
  }

  // 5. Master: Resellers
  for (const rec of bundle.resellers) {
    const data = decodeDocData(rec.data);
    data.createdAt = ensureTimestamp(data.createdAt);
    data.updatedAt = serverTimestamp();
    phase1.push({ ref: storeResellerDocRef(storeId, rec.id), data });
  }

  // 6. Master: Employees
  for (const rec of bundle.employees) {
    const data = decodeDocData(rec.data);
    data.createdAt = ensureTimestamp(data.createdAt);
    data.updatedAt = serverTimestamp();
    phase1.push({ ref: storeEmployeeDocRef(storeId, rec.id), data });
  }

  // 7. Master: Settings
  for (const rec of bundle.settings) {
    const data = decodeDocData(rec.data);
    if (rec.id === 'server_clock') {
      data.serverNow = serverTimestamp();
    } else {
      data.updatedAt = serverTimestamp();
    }
    const ref =
      rec.id === 'attendance'
        ? storeAttendanceConfigDocRef(storeId)
        : doc(db, 'stores', storeId, 'settings', rec.id);
    phase1.push({ ref, data });
  }

  // 8. Transactions (Phase 2 — after store & master exist)
  for (const rec of bundle.stockMovements) {
    const data = decodeDocData(rec.data);
    data.createdAt = ensureTimestamp(data.createdAt);
    phase2.push({ ref: storeMovementDocRef(storeId, rec.id), data });
  }

  for (const rec of bundle.salesOrders) {
    const data = decodeDocData(rec.data);
    data.resiNumber = rec.id;
    data.createdAt = ensureTimestamp(data.createdAt);
    phase2.push({ ref: storeSalesOrderDocRef(storeId, rec.id), data });
  }

  for (const rec of bundle.attendanceLogs) {
    const data = decodeDocData(rec.data);
    data.createdAt = ensureTimestamp(data.createdAt);
    data.updatedAt = serverTimestamp();
    phase2.push({ ref: storeAttendanceLogDocRef(storeId, rec.id), data });
  }

  for (const rec of bundle.dailySummaries || []) {
    const data = decodeDocData(rec.data);
    data.dateKey = typeof data.dateKey === 'string' && data.dateKey ? data.dateKey : rec.id;
    data.updatedAt = serverTimestamp();
    phase2.push({ ref: storeDailySummaryDocRef(storeId, rec.id), data });
  }

  return { phase1, phase2 };
}

function chunkOps<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

export async function restoreFromParsedBackup(
  params: {
    preview: ParsedBackupPreview;
    mode: 'single_store' | 'all_stores';
    targetStoreId?: string;
    superAdminUid: string;
  },
  onProgress?: (progress: BackupProgress) => void,
): Promise<RestoreResult> {
  const { preview, mode, targetStoreId, superAdminUid } = params;
  const phase1: PendingWriteOp[] = [];
  const phase2: PendingWriteOp[] = [];
  let restoredStoresCount = 0;
  let singleStoreName: string | undefined;
  let singleStoreId: string | undefined;

  if (preview.kind === 'single_store' && preview.singleStorePayload) {
    const b = preview.singleStorePayload;
    const ops = buildStorePhaseWrites(
      {
        storeId: b.storeId,
        storeData: b.store,
        users: b.users,
        usernameLookup: b.usernameLookup,
        bundle: {
          products: b.master.products,
          resellers: b.master.resellers,
          employees: b.master.employees,
          settings: b.master.settings,
          stockMovements: b.transactions3Months.stockMovements,
          salesOrders: b.transactions3Months.salesOrders,
          attendanceLogs: b.transactions3Months.attendanceLogs,
          dailySummaries: b.transactions3Months.dailySummaries || [],
        },
      },
      superAdminUid,
    );
    phase1.push(...ops.phase1);
    phase2.push(...ops.phase2);
    restoredStoresCount = 1;
    singleStoreId = b.storeId;
    singleStoreName = b.storeName;
  } else if (preview.kind === 'full_database' && preview.fullDatabasePayload) {
    const full = preview.fullDatabasePayload;
    const selectedStores =
      mode === 'single_store'
        ? full.root.stores.filter((s) => s.id === targetStoreId)
        : full.root.stores;

    if (selectedStores.length === 0) {
      throw new Error('Toko target yang dipilih tidak ditemukan dalam file backup.');
    }

    for (const sRec of selectedStores) {
      const bundle = full.storeData[sRec.id];
      if (!bundle) continue;
      const storeUsers = full.root.users.filter((u) => u.data.storeId === sRec.id);
      const storeLookups = full.root.usernameLookup.filter(
        (l) => l.data.storeId === sRec.id,
      );
      const ops = buildStorePhaseWrites(
        {
          storeId: sRec.id,
          storeData: sRec.data,
          users: storeUsers,
          usernameLookup: storeLookups,
          bundle,
        },
        superAdminUid,
      );
      phase1.push(...ops.phase1);
      phase2.push(...ops.phase2);
      restoredStoresCount += 1;
      if (selectedStores.length === 1) {
        singleStoreId = sRec.id;
        singleStoreName =
          typeof sRec.data.name === 'string' && sRec.data.name.trim()
            ? sRec.data.name.trim()
            : sRec.id;
      }
    }
  } else {
    throw new Error('Data backup tidak lengkap untuk dipulihkan.');
  }

  const phase1Chunks = chunkOps(phase1, MAX_BATCH_OPS);
  const phase2Chunks = chunkOps(phase2, MAX_BATCH_OPS);

  const totalDocs = phase1.length + phase2.length;
  const totalBatches = phase1Chunks.length + phase2Chunks.length;
  let completedDocs = 0;
  let committedBatches = 0;

  for (const chunk of phase1Chunks) {
    committedBatches += 1;
    onProgress?.({
      stage: `Memulihkan profil toko, user & master (batch ${committedBatches}/${totalBatches})...`,
      completedDocs,
      totalDocs,
      currentBatch: committedBatches,
      totalBatches,
    });
    const batch = writeBatch(db);
    for (const op of chunk) {
      batch.set(op.ref, op.data);
    }
    applyMetricsToBatch(batch, { writes: chunk.length });
    await batch.commit();
    completedDocs += chunk.length;
  }

  for (const chunk of phase2Chunks) {
    committedBatches += 1;
    onProgress?.({
      stage: `Memulihkan riwayat transaksi & absensi (batch ${committedBatches}/${totalBatches})...`,
      completedDocs,
      totalDocs,
      currentBatch: committedBatches,
      totalBatches,
    });
    const batch = writeBatch(db);
    for (const op of chunk) {
      batch.set(op.ref, op.data);
    }
    applyMetricsToBatch(batch, { writes: chunk.length });
    await batch.commit();
    completedDocs += chunk.length;
  }

  onProgress?.({
    stage: 'Menyelaraskan statistik penyimpanan Firestore...',
    completedDocs,
    totalDocs,
    currentBatch: totalBatches,
    totalBatches,
  });
  await calibrateStorageSummary().catch(() => undefined);

  return {
    mode: restoredStoresCount === 1 && mode === 'single_store' ? 'single_store' : 'all_stores',
    storeId: singleStoreId,
    storeName: singleStoreName,
    restoredStoresCount,
    restoredDocs: completedDocs,
    batchesCommitted: committedBatches,
  };
}
