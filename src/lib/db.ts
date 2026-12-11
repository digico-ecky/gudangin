import { auth, getAuthBearerToken } from './mysqlAuth';
import { type FirestoreErrorInfo, OperationType } from '../types';

export class Timestamp {
  readonly seconds: number;
  readonly nanoseconds: number;

  constructor(seconds: number, nanoseconds = 0) {
    this.seconds = Math.floor(seconds);
    this.nanoseconds = Math.floor(nanoseconds);
  }

  toMillis(): number {
    return this.seconds * 1000 + Math.floor(this.nanoseconds / 1e6);
  }

  toDate(): Date {
    return new Date(this.toMillis());
  }

  static now(): Timestamp {
    return Timestamp.fromMillis(Date.now());
  }

  static fromMillis(ms: number): Timestamp {
    const safeMs = Number.isFinite(ms) ? ms : Date.now();
    const seconds = Math.floor(safeMs / 1000);
    const nanoseconds = Math.floor((safeMs - seconds * 1000) * 1e6);
    return new Timestamp(seconds, nanoseconds);
  }

  static fromDate(date: Date): Timestamp {
    return Timestamp.fromMillis(date.getTime());
  }
}

export type DocumentData = Record<string, any>;
export type Unsubscribe = () => void;

export interface DocumentReference<T = DocumentData> {
  readonly kind: 'doc';
  readonly id: string;
  readonly path: string;
  readonly _type?: T;
}

export interface CollectionReference<T = DocumentData> {
  readonly kind: 'collection';
  readonly id: string;
  readonly path: string;
  readonly _type?: T;
}

export type QueryOperator =
  | '=='
  | '!='
  | '<'
  | '<='
  | '>'
  | '>='
  | 'in'
  | 'array-contains';

export interface WhereConstraint {
  readonly kind: 'where';
  readonly field: string;
  readonly op: QueryOperator;
  readonly value: unknown;
}

export interface OrderByConstraint {
  readonly kind: 'orderBy';
  readonly field: string;
  readonly dir: 'asc' | 'desc';
}

export interface LimitConstraint {
  readonly kind: 'limit';
  readonly limit: number;
}

export interface StartAfterConstraint {
  readonly kind: 'startAfter';
  readonly cursorId: string;
}

export type QueryConstraint =
  | WhereConstraint
  | OrderByConstraint
  | LimitConstraint
  | StartAfterConstraint;

export interface Query<T = DocumentData> {
  readonly kind: 'query';
  readonly path: string;
  readonly constraints: QueryConstraint[];
  readonly _type?: T;
}

export interface DocumentSnapshot<T = DocumentData> {
  readonly id: string;
  readonly ref: DocumentReference<T>;
  readonly metadata: { fromCache: boolean };
  readonly _version?: number;
  exists(): this is QueryDocumentSnapshot<T>;
  data(): T | undefined;
}

export interface QueryDocumentSnapshot<T = DocumentData> extends DocumentSnapshot<T> {
  exists(): this is QueryDocumentSnapshot<T>;
  data(): T;
}

export interface QuerySnapshot<T = DocumentData> {
  readonly docs: Array<QueryDocumentSnapshot<T>>;
  readonly empty: boolean;
  readonly size: number;
  readonly metadata: { fromCache: boolean };
  docChanges(): Array<{ type: 'added' | 'modified' | 'removed'; doc: QueryDocumentSnapshot<T> }>;
}

export interface DbInstance {
  readonly kind: 'mysql-api';
}

export const db: DbInstance = { kind: 'mysql-api' };

function randomId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().replace(/-/g, '').slice(0, 20);
  }
  return `id${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

export function documentId(): string {
  return '__name__';
}

export function serverTimestamp(): { __op: 'serverTimestamp' } {
  return { __op: 'serverTimestamp' };
}

export function increment(value: number): { __op: 'increment'; value: number } {
  return { __op: 'increment', value };
}

export function collection(
  _dbOrCol: DbInstance | CollectionReference | DocumentReference,
  ...pathSegments: string[]
): CollectionReference {
  const fullPath =
    'path' in _dbOrCol && _dbOrCol.path
      ? [_dbOrCol.path, ...pathSegments].join('/')
      : pathSegments.join('/');
  const clean = fullPath.replace(/^\/+|\/+$/g, '');
  const parts = clean.split('/');
  return {
    kind: 'collection',
    id: parts[parts.length - 1] || '',
    path: clean,
  };
}

export function doc(
  refOrDb: DbInstance | CollectionReference | DocumentReference,
  ...pathSegments: string[]
): DocumentReference {
  if ('kind' in refOrDb && refOrDb.kind === 'collection' && pathSegments.length === 0) {
    const autoId = randomId();
    return {
      kind: 'doc',
      id: autoId,
      path: `${refOrDb.path}/${autoId}`,
    };
  }
  const base = 'path' in refOrDb && refOrDb.path ? refOrDb.path : '';
  const clean = [base, ...pathSegments]
    .filter(Boolean)
    .join('/')
    .replace(/^\/+|\/+$/g, '');
  const parts = clean.split('/');
  return {
    kind: 'doc',
    id: parts[parts.length - 1] || '',
    path: clean,
  };
}

export function where(
  field: string,
  op: QueryOperator,
  value: unknown,
): WhereConstraint {
  return { kind: 'where', field, op, value };
}

export function orderBy(
  field: string,
  dir: 'asc' | 'desc' = 'asc',
): OrderByConstraint {
  return { kind: 'orderBy', field, dir };
}

export function limit(n: number): LimitConstraint {
  return { kind: 'limit', limit: n };
}

export function startAfter(
  cursor: QueryDocumentSnapshot | DocumentSnapshot | string,
): StartAfterConstraint {
  const cursorId = typeof cursor === 'string' ? cursor : cursor.id;
  return { kind: 'startAfter', cursorId };
}

export function query<T = DocumentData>(
  base: CollectionReference<T> | Query<T>,
  ...constraints: QueryConstraint[]
): Query<T> {
  const existing = base.kind === 'query' ? base.constraints : [];
  return {
    kind: 'query',
    path: base.path,
    constraints: [...existing, ...constraints],
  };
}

function serializeValue(val: unknown): unknown {
  if (val === null || val === undefined) return val;
  if (val instanceof Timestamp) {
    return { __tsMs: val.toMillis() };
  }
  if (val instanceof Date) {
    return { __tsMs: val.getTime() };
  }
  if (Array.isArray(val)) {
    return val.map(serializeValue);
  }
  if (typeof val === 'object') {
    const obj = val as Record<string, unknown>;
    if ('__op' in obj || '__tsMs' in obj) return obj;
    if (typeof obj.toMillis === 'function') {
      return { __tsMs: (obj.toMillis as () => number)() };
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (v === undefined) continue;
      out[k] = serializeValue(v);
    }
    return out;
  }
  return val;
}

function hydrateValue(val: unknown): unknown {
  if (val === null || val === undefined) return val;
  if (Array.isArray(val)) {
    return val.map(hydrateValue);
  }
  if (typeof val === 'object') {
    const obj = val as Record<string, unknown>;
    if ('__tsMs' in obj && Object.keys(obj).length === 1) {
      return Timestamp.fromMillis(Number(obj.__tsMs || 0));
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      out[k] = hydrateValue(v);
    }
    return out;
  }
  return val;
}

function buildQueryBody<T = DocumentData>(qOrCol: CollectionReference<T> | Query<T>) {
  const constraints = qOrCol.kind === 'query' ? qOrCol.constraints : [];
  const filters: Array<{ field: string; op: QueryOperator; value: unknown }> = [];
  const orderByList: Array<{ field: string; dir: 'asc' | 'desc' }> = [];
  let limitNum: number | undefined;
  let startAfterId: string | undefined;

  for (const c of constraints) {
    if (c.kind === 'where') {
      filters.push({
        field: c.field,
        op: c.op,
        value: serializeValue(c.value),
      });
    } else if (c.kind === 'orderBy') {
      orderByList.push({ field: c.field, dir: c.dir });
    } else if (c.kind === 'limit') {
      limitNum = c.limit;
    } else if (c.kind === 'startAfter') {
      startAfterId = c.cursorId;
    }
  }

  return {
    collectionPath: qOrCol.path,
    filters,
    orderBy: orderByList,
    limit: limitNum,
    startAfterId,
  };
}

async function apiFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const token = getAuthBearerToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(init?.headers as Record<string, string> | undefined),
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const res = await fetch(url, { ...init, headers });
  const json = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) {
    throw new Error(json.error || `Permintaan database gagal (${res.status}).`);
  }
  return json;
}

// Local mutation notification bus so onSnapshot listeners refresh immediately
const mutationListeners = new Set<(changedPaths: string[]) => void>();

function notifyMutation(paths: string[]): void {
  for (const listener of mutationListeners) {
    try {
      listener(paths);
    } catch {
      // Ignore listener error
    }
  }
}

export async function getDoc<T = DocumentData>(
  ref: DocumentReference<T>,
): Promise<DocumentSnapshot<T>> {
  const payload = await apiFetch<{
    exists: boolean;
    id: string;
    data: Record<string, unknown> | null;
    version: number;
  }>(`/api/db/doc?path=${encodeURIComponent(ref.path)}`);

  const hydrated = payload.data
    ? (hydrateValue(payload.data) as T)
    : undefined;

  const snap: DocumentSnapshot<T> = {
    id: payload.id || ref.id,
    ref,
    metadata: { fromCache: false },
    _version: payload.version || 0,
    exists(): this is QueryDocumentSnapshot<T> {
      return Boolean(payload.exists && hydrated !== undefined);
    },
    data: () => hydrated,
  };
  return snap;
}

export async function getDocFromServer<T = DocumentData>(
  ref: DocumentReference<T>,
): Promise<DocumentSnapshot<T>> {
  return getDoc(ref);
}

export async function getDocs<T = DocumentData>(
  qOrCol: CollectionReference<T> | Query<T>,
): Promise<QuerySnapshot<T>> {
  const body = buildQueryBody(qOrCol);
  const payload = await apiFetch<{
    docs: Array<{ id: string; data: Record<string, unknown>; version: number }>;
  }>('/api/db/query', {
    method: 'POST',
    body: JSON.stringify(body),
  });

  const docs: Array<QueryDocumentSnapshot<T>> = (payload.docs || []).map((item) => {
    const docRef: DocumentReference<T> = {
      kind: 'doc',
      id: item.id,
      path: `${qOrCol.path}/${item.id}`,
    };
    const hydrated = hydrateValue(item.data) as T;
    const qDoc: QueryDocumentSnapshot<T> = {
      id: item.id,
      ref: docRef,
      metadata: { fromCache: false },
      _version: item.version,
      exists(): this is QueryDocumentSnapshot<T> {
        return true;
      },
      data: () => hydrated,
    };
    return qDoc;
  });

  return {
    docs,
    empty: docs.length === 0,
    size: docs.length,
    metadata: { fromCache: false },
    docChanges: () => docs.map((d) => ({ type: 'added' as const, doc: d })),
  };
}

export interface AggregateSpec {
  readonly kind: 'count' | 'sum';
  readonly field?: string;
}

export function count(): AggregateSpec {
  return { kind: 'count' };
}

export function sum(field: string): AggregateSpec {
  return { kind: 'sum', field };
}

export async function getCountFromServer(
  qOrCol: CollectionReference | Query,
): Promise<{ data: () => { count: number } }> {
  const qBody = buildQueryBody(qOrCol);
  const payload = await apiFetch<{ data: Record<string, number> }>('/api/db/aggregate', {
    method: 'POST',
    body: JSON.stringify({
      collectionPath: qBody.collectionPath,
      filters: qBody.filters,
      fields: [{ alias: 'count', type: 'count' }],
    }),
  });
  return {
    data: () => ({ count: Number(payload.data?.count || 0) }),
  };
}

export async function getAggregateFromServer<
  T extends Record<string, AggregateSpec>,
>(
  qOrCol: CollectionReference | Query,
  specMap: T,
): Promise<{ data: () => { [K in keyof T]: number } }> {
  const qBody = buildQueryBody(qOrCol);
  const fields = Object.entries(specMap).map(([alias, spec]) => ({
    alias,
    type: spec.kind,
    field: spec.field,
  }));
  const payload = await apiFetch<{ data: Record<string, number> }>('/api/db/aggregate', {
    method: 'POST',
    body: JSON.stringify({
      collectionPath: qBody.collectionPath,
      filters: qBody.filters,
      fields,
    }),
  });
  return {
    data: () => payload.data as { [K in keyof T]: number },
  };
}

interface PendingWrite {
  type: 'set' | 'update' | 'delete';
  path: string;
  data?: Record<string, unknown>;
  merge?: boolean;
}

export class WriteBatch {
  private writes: PendingWrite[] = [];

  set(
    ref: DocumentReference,
    data: Record<string, unknown>,
    options?: { merge?: boolean },
  ): this {
    this.writes.push({
      type: 'set',
      path: ref.path,
      data: serializeValue(data) as Record<string, unknown>,
      merge: Boolean(options?.merge),
    });
    return this;
  }

  update(ref: DocumentReference, data: Record<string, unknown>): this {
    this.writes.push({
      type: 'update',
      path: ref.path,
      data: serializeValue(data) as Record<string, unknown>,
    });
    return this;
  }

  delete(ref: DocumentReference): this {
    this.writes.push({
      type: 'delete',
      path: ref.path,
    });
    return this;
  }

  async commit(): Promise<void> {
    if (this.writes.length === 0) return;
    await apiFetch('/api/db/batch', {
      method: 'POST',
      body: JSON.stringify({ writes: this.writes }),
    });
    notifyMutation(this.writes.map((w) => w.path));
  }
}

export function writeBatch(_db: DbInstance): WriteBatch {
  return new WriteBatch();
}

export async function setDoc(
  ref: DocumentReference,
  data: Record<string, unknown>,
  options?: { merge?: boolean },
): Promise<void> {
  const batch = writeBatch(db);
  batch.set(ref, data, options);
  await batch.commit();
}

export async function updateDoc(
  ref: DocumentReference,
  data: Record<string, unknown>,
): Promise<void> {
  const batch = writeBatch(db);
  batch.update(ref, data);
  await batch.commit();
}

export async function deleteDoc(ref: DocumentReference): Promise<void> {
  const batch = writeBatch(db);
  batch.delete(ref);
  await batch.commit();
}

export class Transaction {
  private reads: Array<{ path: string; version: number }> = [];
  private readPaths = new Set<string>();
  private writes: PendingWrite[] = [];

  async get<T = DocumentData>(ref: DocumentReference<T>): Promise<DocumentSnapshot<T>> {
    const snap = await getDoc(ref);
    if (!this.readPaths.has(ref.path)) {
      this.readPaths.add(ref.path);
      this.reads.push({ path: ref.path, version: snap._version ?? 0 });
    }
    return snap;
  }

  set(
    ref: DocumentReference,
    data: Record<string, unknown>,
    options?: { merge?: boolean },
  ): this {
    this.writes.push({
      type: 'set',
      path: ref.path,
      data: serializeValue(data) as Record<string, unknown>,
      merge: Boolean(options?.merge),
    });
    return this;
  }

  update(ref: DocumentReference, data: Record<string, unknown>): this {
    this.writes.push({
      type: 'update',
      path: ref.path,
      data: serializeValue(data) as Record<string, unknown>,
    });
    return this;
  }

  delete(ref: DocumentReference): this {
    this.writes.push({
      type: 'delete',
      path: ref.path,
    });
    return this;
  }

  _buildCommitPayload() {
    return {
      reads: this.reads,
      writes: this.writes,
    };
  }
}

export async function runTransaction<T>(
  _db: DbInstance,
  updateFunction: (transaction: Transaction) => Promise<T>,
): Promise<T> {
  const maxAttempts = 3;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const tx = new Transaction();
    const result = await updateFunction(tx);
    const payload = tx._buildCommitPayload();
    if (payload.writes.length === 0) {
      return result;
    }
    const token = getAuthBearerToken();
    const res = await fetch('/api/db/tx/commit', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(payload),
    });
    if (res.status === 409 && attempt < maxAttempts - 1) {
      continue;
    }
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    if (!res.ok) {
      throw new Error(body.error || 'Transaksi database gagal.');
    }
    notifyMutation(payload.writes.map((w) => w.path));
    return result;
  }
  throw new Error('Transaksi gagal karena konflik data bersamaan.');
}

export function onSnapshot<T = DocumentData>(
  ref: DocumentReference<T>,
  onNext: (snapshot: DocumentSnapshot<T>) => void,
  onError?: (error: unknown) => void,
): Unsubscribe;
export function onSnapshot<T = DocumentData>(
  q: CollectionReference<T> | Query<T>,
  onNext: (snapshot: QuerySnapshot<T>) => void,
  onError?: (error: unknown) => void,
): Unsubscribe;
export function onSnapshot<T = DocumentData>(
  target: DocumentReference<T> | CollectionReference<T> | Query<T>,
  onNext: ((snapshot: DocumentSnapshot<T>) => void) | ((snapshot: QuerySnapshot<T>) => void),
  onError?: (error: unknown) => void,
): Unsubscribe {
  let active = true;
  const targetPath = target.path;

  const pull = async () => {
    if (!active || !getAuthBearerToken()) return;
    try {
      if (target.kind === 'doc') {
        const snap = await getDoc(target);
        if (active) (onNext as (s: DocumentSnapshot<T>) => void)(snap);
      } else {
        const snap = await getDocs(target);
        if (active) (onNext as (s: QuerySnapshot<T>) => void)(snap);
      }
    } catch (err) {
      if (active) onError?.(err);
    }
  };

  void pull();

  const onMutated = (paths: string[]) => {
    const relevant = paths.some(
      (p) => p === targetPath || p.startsWith(`${targetPath}/`) || targetPath.startsWith(`${p}/`),
    );
    if (relevant) {
      void pull();
    }
  };

  mutationListeners.add(onMutated);
  const timer = window.setInterval(() => {
    if (document.visibilityState === 'visible') {
      void pull();
    }
  }, 15000);

  return () => {
    active = false;
    mutationListeners.delete(onMutated);
    window.clearInterval(timer);
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null,
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: true,
      isAnonymous: false,
      tenantId: null,
      providerInfo: [],
    },
    operationType,
    path,
  };
  console.error('Database Error: ', JSON.stringify(errInfo));
  throw new Error(errInfo.error || 'Terjadi kesalahan operasi database.');
}
