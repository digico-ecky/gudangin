import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import {
  dbCommitTransaction,
  dbGetDoc,
  dbQuery,
  generateDocId,
  parseCollectionPath,
  parseDocPath,
} from './dbEngine.ts';
import type { AuthTokenPayload, UserRole, WriteOp } from './types.ts';

const SUPERADMIN_USERNAME = 'admin';
const PLATFORM_STORE_ID = 'platform';
const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
export const SESSION_COOKIE_NAME = 'gudangin_session';

function isSecureRequest(req: Request): boolean {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return req.secure || proto === 'https';
}

export function setSessionCookie(req: Request, res: Response, token: string): void {
  const maxAgeSec = Math.floor(TOKEN_TTL_MS / 1000);
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSec}`,
  ];
  if (isSecureRequest(req)) {
    parts.push('Secure');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function clearSessionCookie(req: Request, res: Response): void {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
  ];
  if (isSecureRequest(req)) {
    parts.push('Secure');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function getTokenFromRequest(req: Request): string {
  const header = req.headers.authorization || '';
  if (header.startsWith('Bearer ')) {
    const bearer = header.slice(7).trim();
    if (bearer) return bearer;
  }
  const cookieHeader = req.headers.cookie || '';
  if (!cookieHeader) return '';
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const name = part.slice(0, idx).trim();
    if (name === SESSION_COOKIE_NAME) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return '';
}

// Ephemeral in-memory fallback signing key if SESSION_SECRET is not provided via env
const SESSION_SECRET =
  process.env.SESSION_SECRET?.trim() || crypto.randomBytes(32).toString('hex');

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, expectedHex] = storedHash.split(':');
  if (!salt || !expectedHex) return false;
  try {
    const derived = crypto.scryptSync(password, salt, 64);
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export function signAuthToken(payload: Omit<AuthTokenPayload, 'iat' | 'exp'>): string {
  const now = Date.now();
  const fullPayload: AuthTokenPayload = {
    ...payload,
    iat: now,
    exp: now + TOKEN_TTL_MS,
  };
  const body = Buffer.from(JSON.stringify(fullPayload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(body)
    .digest('base64url');
  return `${body}.${sig}`;
}

export function verifyAuthToken(token: string): AuthTokenPayload | null {
  if (!token || !token.includes('.')) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  if (!body || !sig) return null;
  const expectedSig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(body)
    .digest('base64url');
  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(
      Buffer.from(body, 'base64url').toString('utf8'),
    ) as AuthTokenPayload;
    if (!parsed.uid || !parsed.exp || Date.now() > parsed.exp) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export interface AuthenticatedRequest extends Request {
  authActor?: AuthTokenPayload;
}

export async function requireAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const token = getTokenFromRequest(req);
  const verified = verifyAuthToken(token);
  if (!verified) {
    res.status(401).json({ error: 'Sesi tidak valid atau telah berakhir.' });
    return;
  }

  try {
    const liveUser = await dbGetDoc(`users/${verified.uid}`);
    if (!liveUser) {
      res.status(401).json({ error: 'Akun pengguna tidak ditemukan.' });
      return;
    }
    const role = String(liveUser.data.role || 'staff') as UserRole;
    const username = String(liveUser.data.username || verified.username);
    const storeId = String(liveUser.data.storeId || '');
    req.authActor = {
      ...verified,
      username,
      email: String(liveUser.data.email || verified.email),
      role,
      storeId,
      isSuperAdmin: username === SUPERADMIN_USERNAME,
    };
    next();
  } catch {
    res.status(500).json({ error: 'Gagal memverifikasi sesi pengguna.' });
  }
}

export function normalizeUsername(username: string): string {
  return username.trim().toLowerCase().replace(/[^a-z0-9._-]/g, '');
}

const UNSAFE_WRITE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SELF_SESSION_ONLY_FIELDS = new Set([
  'activeDeviceId',
  'activeDeviceLabel',
  'activeSessionAt',
  'updatedAt',
]);
const SELF_ADMIN_ALLOWED_FIELDS = new Set([
  'activeSessions',
  'activeDeviceId',
  'activeDeviceLabel',
  'activeSessionAt',
  'updatedAt',
  'displayName',
  'username',
  'role',
  'isActive',
]);
const SELF_FORBIDDEN_FIELDS = new Set(['passwordHash', 'storeId', 'uid', 'email']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasUnsafeWriteKeys(
  data: Record<string, unknown>,
  forbiddenKeys?: Set<string>,
): boolean {
  for (const key of Object.keys(data)) {
    if (key.includes('.') || UNSAFE_WRITE_KEYS.has(key)) return true;
    if (forbiddenKeys?.has(key)) return true;
  }
  return false;
}

function hasValidStoreScope(actor: AuthTokenPayload): boolean {
  return Boolean(actor.storeId) && actor.storeId !== PLATFORM_STORE_ID;
}

async function canWriteSelfUserDoc(
  actor: AuthTokenPayload,
  docPath: string,
  writeOp?: WriteOp,
): Promise<boolean> {
  if (!writeOp || writeOp.type === 'delete') return false;
  if (writeOp.type === 'set' && !writeOp.merge) return false;
  if (!isPlainRecord(writeOp.data)) return false;

  const data = writeOp.data;
  if (hasUnsafeWriteKeys(data, SELF_FORBIDDEN_FIELDS)) return false;

  const existing = await dbGetDoc(docPath);
  if (!existing) return false;

  const allowedKeys =
    actor.role === 'admin' ? SELF_ADMIN_ALLOWED_FIELDS : SELF_SESSION_ONLY_FIELDS;
  for (const key of Object.keys(data)) {
    if (!allowedKeys.has(key)) return false;
  }

  if (actor.role === 'admin') {
    if ('role' in data && data.role !== existing.data.role) return false;
    if ('isActive' in data && data.isActive !== existing.data.isActive) return false;
    if ('username' in data) {
      if (typeof data.username !== 'string') return false;
      const clean = normalizeUsername(data.username);
      if (clean.length < 2 || clean === SUPERADMIN_USERNAME) return false;
    }
  }

  return true;
}

async function canWriteTenantUserDoc(
  actor: AuthTokenPayload,
  docPath: string,
  targetId: string,
  writeOp?: WriteOp,
): Promise<boolean> {
  if (!writeOp || actor.role !== 'admin' || !hasValidStoreScope(actor)) return false;

  const target = await dbGetDoc(docPath);
  if (!target) {
    if (writeOp.type !== 'set' || !isPlainRecord(writeOp.data)) return false;
    const data = writeOp.data;
    if (hasUnsafeWriteKeys(data, new Set(['passwordHash']))) return false;
    if (typeof data.storeId !== 'string' || data.storeId !== actor.storeId) return false;
    if ('uid' in data && data.uid !== targetId) return false;
    if ('role' in data && data.role !== 'staff' && data.role !== 'attendance') return false;
    if ('username' in data) {
      if (typeof data.username !== 'string') return false;
      if (normalizeUsername(data.username) === SUPERADMIN_USERNAME) return false;
    }
    return true;
  }

  if (
    !target.data.storeId ||
    String(target.data.storeId) !== actor.storeId ||
    String(target.data.username || '') === SUPERADMIN_USERNAME
  ) {
    return false;
  }

  if (writeOp.type === 'delete') {
    return String(target.data.role || '') !== 'admin';
  }
  if (writeOp.type === 'set' && !writeOp.merge) return false;
  if (!isPlainRecord(writeOp.data)) return false;

  const data = writeOp.data;
  if (hasUnsafeWriteKeys(data, new Set(['passwordHash']))) return false;
  if ('storeId' in data && data.storeId !== actor.storeId) return false;
  if ('uid' in data && data.uid !== targetId) return false;
  if ('email' in data && target.data.email && data.email !== target.data.email) return false;
  if ('username' in data) {
    if (typeof data.username !== 'string') return false;
    if (normalizeUsername(data.username) === SUPERADMIN_USERNAME) return false;
  }
  if ('role' in data) {
    if (target.data.role === 'admin') {
      if (data.role !== 'admin') return false;
    } else if (data.role !== 'staff' && data.role !== 'attendance') {
      return false;
    }
  }
  return true;
}

async function canAccessUsernameLookupDoc(
  actor: AuthTokenPayload,
  docPath: string,
  lookupId: string,
  mode: 'read' | 'write',
  writeOp?: WriteOp,
): Promise<boolean> {
  const isStoreAdmin = actor.role === 'admin' && hasValidStoreScope(actor);
  if (mode === 'read') return isStoreAdmin;
  if (!isStoreAdmin || !writeOp || lookupId === SUPERADMIN_USERNAME) return false;

  const target = await dbGetDoc(docPath);
  if (writeOp.type === 'delete') {
    if (!target) return true;
    return Boolean(target.data.storeId && String(target.data.storeId) === actor.storeId);
  }

  if (!isPlainRecord(writeOp.data) || hasUnsafeWriteKeys(writeOp.data)) return false;
  if (target && String(target.data.storeId || '') !== actor.storeId) return false;

  const data = writeOp.data;
  if (typeof data.storeId !== 'string' || data.storeId !== actor.storeId) return false;
  if ('role' in data) {
    const allowedSelfAdmin = data.role === 'admin' && data.authEmail === actor.email;
    if (data.role !== 'staff' && data.role !== 'attendance' && !allowedSelfAdmin) {
      return false;
    }
  }
  if (typeof data.authEmail === 'string' && data.authEmail !== actor.email) {
    const matched = await dbQuery({
      collectionPath: 'users',
      filters: [{ field: 'email', op: '==', value: data.authEmail }],
      limit: 1,
    });
    if (matched.length === 0 || String(matched[0].data.storeId || '') !== actor.storeId) {
      return false;
    }
  }
  return true;
}

export function canAccessCollection(
  actor: AuthTokenPayload,
  collectionPath: string,
  mode: 'read' | 'write',
): boolean {
  if (actor.isSuperAdmin) return true;
  const parsed = parseCollectionPath(collectionPath);

  if (parsed.spec.hasStoreId) {
    return Boolean(hasValidStoreScope(actor) && parsed.storeId === actor.storeId);
  }

  if (parsed.collectionKey === 'users') {
    return mode === 'read' && actor.role === 'admin' && hasValidStoreScope(actor);
  }

  return false;
}

export async function canAccessDoc(
  actor: AuthTokenPayload,
  docPath: string,
  mode: 'read' | 'write',
  writeOp?: WriteOp,
): Promise<boolean> {
  if (actor.isSuperAdmin) return true;
  const parsed = parseDocPath(docPath);

  if (parsed.spec.hasStoreId) {
    return Boolean(hasValidStoreScope(actor) && parsed.storeId === actor.storeId);
  }

  if (parsed.collectionKey === 'stores') {
    return Boolean(hasValidStoreScope(actor) && parsed.id === actor.storeId && mode === 'read');
  }

  if (parsed.collectionKey === 'users') {
    if (parsed.id === actor.uid) {
      return mode === 'read' ? true : canWriteSelfUserDoc(actor, docPath, writeOp);
    }
    if (mode === 'read') {
      if (actor.role !== 'admin' || !hasValidStoreScope(actor)) return false;
      const target = await dbGetDoc(docPath);
      return Boolean(target && String(target.data.storeId || '') === actor.storeId);
    }
    return canWriteTenantUserDoc(actor, docPath, parsed.id, writeOp);
  }

  if (parsed.collectionKey === 'username_lookup') {
    return canAccessUsernameLookupDoc(actor, docPath, parsed.id, mode, writeOp);
  }

  return false;
}

export async function bootstrapSuperadminIfNeeded(
  password: string,
): Promise<{ uid: string; email: string; username: string }> {
  const bootstrapDoc = await dbGetDoc('system/bootstrap');
  if (bootstrapDoc) {
    const err = new Error('Username atau password salah.');
    (err as Error & { code?: string }).code = 'auth/invalid-credential';
    throw err;
  }
  if (password.length < 6) {
    const err = new Error('Password minimal 6 karakter.');
    (err as Error & { code?: string }).code = 'auth/weak-password';
    throw err;
  }

  const uid = `adm-${generateDocId()}`;
  const email = `${SUPERADMIN_USERNAME}@stokku.local`;
  const passwordHash = hashPassword(password);

  await dbCommitTransaction(
    {
      reads: [
        { path: 'system/bootstrap', version: 0 },
        { path: `users/${uid}`, version: 0 },
      ],
      writes: [
        {
          type: 'set',
          path: 'system/bootstrap',
          data: {
            adminUid: uid,
            createdAt: { __op: 'serverTimestamp' },
            updatedAt: { __op: 'serverTimestamp' },
          },
        },
        {
          type: 'set',
          path: `users/${uid}`,
          data: {
            uid,
            username: SUPERADMIN_USERNAME,
            email,
            passwordHash,
            displayName: 'Superadmin',
            role: 'admin',
            storeId: PLATFORM_STORE_ID,
            isActive: true,
            activeDeviceId: '',
            activeDeviceLabel: '',
            activeSessionAt: null,
            activeSessions: [],
            createdAt: { __op: 'serverTimestamp' },
            updatedAt: { __op: 'serverTimestamp' },
          },
        },
      ],
    },
    { allowPasswordHashWrite: true },
  );

  return { uid, email, username: SUPERADMIN_USERNAME };
}

export async function findUserForLogin(usernameOrEmail: string) {
  const raw = usernameOrEmail.trim().toLowerCase();
  const cleanUsername = normalizeUsername(raw.includes('@') ? raw.split('@')[0] : raw);

  if (raw.includes('@')) {
    const byEmail = await dbQuery({
      collectionPath: 'users',
      filters: [{ field: 'email', op: '==', value: raw }],
      limit: 1,
    });
    if (byEmail.length > 0) return byEmail[0];
  }

  if (cleanUsername) {
    const lookup = await dbGetDoc(`username_lookup/${cleanUsername}`);
    if (lookup && typeof lookup.data.authEmail === 'string') {
      const byLookupEmail = await dbQuery({
        collectionPath: 'users',
        filters: [{ field: 'email', op: '==', value: lookup.data.authEmail }],
        limit: 1,
      });
      if (byLookupEmail.length > 0) return byLookupEmail[0];
    }

    const byUsername = await dbQuery({
      collectionPath: 'users',
      filters: [{ field: 'username', op: '==', value: cleanUsername }],
      limit: 5,
    });
    if (byUsername.length > 0) return byUsername[0];
  }

  return null;
}
