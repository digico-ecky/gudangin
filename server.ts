import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import {
  bootstrapSuperadminIfNeeded,
  canAccessCollection,
  canAccessDoc,
  clearSessionCookie,
  findUserForLogin,
  getTokenFromRequest,
  hashPassword,
  normalizeUsername,
  requireAuth,
  setSessionCookie,
  signAuthToken,
  verifyPassword,
  type AuthenticatedRequest,
} from './server/auth.ts';
import {
  dbApplyBatch,
  dbAggregate,
  dbCommitTransaction,
  dbGetDoc,
  dbQuery,
  generateDocId,
  isMysqlConfigured,
  parseCollectionPath,
  parseDocPath,
  sanitizeUserDocForClient,
} from './server/dbEngine.ts';
import type {
  AggregateRequestBody,
  AuthTokenPayload,
  QueryRequestBody,
  TransactionCommitBody,
  UserRole,
  WriteOp,
} from './server/types.ts';

const PORT = Number.parseInt(process.env.PORT || '3000', 10) || 3000;
const HOST = process.env.HOST?.trim() || '127.0.0.1';
const SUPERADMIN_USERNAME = 'admin';
const ADMIN_MAX_DEVICES = 3;
const ADMIN_SESSION_TTL_MS = 15 * 60 * 1000;

const LOGIN_RATE_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_RATE_MAX_FAILURES = 10;
const LOGIN_RATE_BLOCK_MS = 15 * 60 * 1000;

interface LoginRateEntry {
  failures: number;
  firstFailureAt: number;
  blockedUntil: number;
}

const loginRateMap = new Map<string, LoginRateEntry>();

function getClientIp(req: express.Request): string {
  const cfIp = String(req.headers['cf-connecting-ip'] || '').trim();
  if (cfIp) return cfIp;
  const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  if (xff) return xff;
  return req.ip || req.socket.remoteAddress || 'unknown';
}

function getLoginBlockRemainingMs(ip: string): number {
  const now = Date.now();
  const entry = loginRateMap.get(ip);
  if (!entry) return 0;
  if (entry.blockedUntil > now) return entry.blockedUntil - now;
  if (now - entry.firstFailureAt > LOGIN_RATE_WINDOW_MS) {
    loginRateMap.delete(ip);
  }
  return 0;
}

function recordLoginFailure(ip: string): void {
  const now = Date.now();
  if (loginRateMap.size > 5000) {
    for (const [k, v] of loginRateMap.entries()) {
      if (v.blockedUntil <= now && now - v.firstFailureAt > LOGIN_RATE_WINDOW_MS) {
        loginRateMap.delete(k);
      }
    }
  }
  const existing = loginRateMap.get(ip);
  if (!existing || now - existing.firstFailureAt > LOGIN_RATE_WINDOW_MS) {
    loginRateMap.set(ip, { failures: 1, firstFailureAt: now, blockedUntil: 0 });
    return;
  }
  existing.failures += 1;
  if (existing.failures >= LOGIN_RATE_MAX_FAILURES) {
    existing.blockedUntil = now + LOGIN_RATE_BLOCK_MS;
  }
}

function clearLoginFailures(ip: string): void {
  loginRateMap.delete(ip);
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '4mb' }));

  // Health endpoint
  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      storage: isMysqlConfigured() ? 'mysql' : 'local',
    });
  });

  // Public bootstrap check for first-run Superadmin claim
  app.get('/api/auth/bootstrap-status', async (_req, res) => {
    try {
      const bootstrap = await dbGetDoc('system/bootstrap');
      res.json({ needsBootstrap: !bootstrap });
    } catch {
      res.status(500).json({ error: 'Gagal memeriksa status sistem.' });
    }
  });

  // Public non-sensitive store greeting lookup by username
  app.get('/api/auth/username-lookup/:username', async (req, res) => {
    const clean = normalizeUsername(String(req.params.username || ''));
    if (clean.length < 2 || clean === SUPERADMIN_USERNAME) {
      res.json({ found: false });
      return;
    }
    try {
      const snap = await dbGetDoc(`username_lookup/${clean}`);
      if (!snap) {
        res.json({ found: false });
        return;
      }
      res.json({
        found: true,
        storeName: String(snap.data.storeName || '').trim(),
        role: snap.data.role || 'staff',
      });
    } catch {
      res.json({ found: false });
    }
  });

  // Login with username/email + password (claims first-run admin automatically if bootstrap unset)
  app.post('/api/auth/login', async (req, res) => {
    const clientIp = getClientIp(req);
    const blockedMs = getLoginBlockRemainingMs(clientIp);
    if (blockedMs > 0) {
      const waitMin = Math.max(1, Math.ceil(blockedMs / 60000));
      res.status(429).json({
        code: 'auth/too-many-requests',
        error: `Terlalu banyak percobaan login gagal. Coba lagi dalam ${waitMin} menit.`,
      });
      return;
    }

    try {
      const usernameInput = String(req.body?.username || '').trim();
      const password = String(req.body?.password || '');
      const cleanUsername = normalizeUsername(
        usernameInput.includes('@') ? usernameInput.split('@')[0] : usernameInput,
      );

      if (!cleanUsername || !password) {
        res.status(400).json({
          code: 'auth/missing-credentials',
          error: 'Username dan password wajib diisi.',
        });
        return;
      }

      let userDoc = await findUserForLogin(usernameInput);

      if (!userDoc && cleanUsername === SUPERADMIN_USERNAME) {
        const existingBootstrap = await dbGetDoc('system/bootstrap');
        if (!existingBootstrap) {
          const created = await bootstrapSuperadminIfNeeded(password);
          userDoc = await dbGetDoc(`users/${created.uid}`);
        }
      }

      if (!userDoc) {
        recordLoginFailure(clientIp);
        res.status(401).json({
          code: 'auth/invalid-credential',
          error: 'Username atau password salah.',
        });
        return;
      }

      const storedHash = String(userDoc.data.passwordHash || '');
      if (!verifyPassword(password, storedHash)) {
        recordLoginFailure(clientIp);
        res.status(401).json({
          code: 'auth/invalid-credential',
          error: 'Username atau password salah.',
        });
        return;
      }

      const role = String(userDoc.data.role || 'staff') as UserRole;
      const username = String(userDoc.data.username || cleanUsername);
      const email = String(userDoc.data.email || `${username}@stokku.local`);
      const storeId = String(userDoc.data.storeId || '');
      const isSuperAdmin = username === SUPERADMIN_USERNAME;

      const token = signAuthToken({
        uid: userDoc.id,
        username,
        email,
        role,
        storeId,
        isSuperAdmin,
      });

      clearLoginFailures(clientIp);
      setSessionCookie(req, res, token);

      res.json({
        token,
        user: {
          uid: userDoc.id,
          email,
          displayName: String(userDoc.data.displayName || username),
          username,
        },
      });
    } catch (error) {
      const code =
        typeof error === 'object' && error !== null && 'code' in error
          ? String((error as { code: unknown }).code)
          : 'auth/error';
      const msg =
        error instanceof Error ? error.message : 'Gagal memproses login.';
      const status = code === 'auth/weak-password' ? 400 : 401;
      if (status === 401) {
        recordLoginFailure(clientIp);
      }
      res.status(status).json({ code, error: msg });
    }
  });

  // Logout and clear session cookie
  app.post('/api/auth/logout', (req, res) => {
    clearSessionCookie(req, res);
    res.json({ ok: true });
  });

  // Verify current session
  app.get('/api/auth/me', requireAuth, async (req: AuthenticatedRequest, res) => {
    const actor = req.authActor!;
    const existingToken = getTokenFromRequest(req);
    const liveUser = await dbGetDoc(`users/${actor.uid}`).catch(() => null);
    const displayName = String(liveUser?.data.displayName || actor.username);
    res.json({
      token: existingToken,
      user: {
        uid: actor.uid,
        email: actor.email,
        displayName,
        username: actor.username,
        role: actor.role,
        storeId: actor.storeId,
        isSuperAdmin: actor.isSuperAdmin,
      },
    });
  });

  // Reauthenticate current user password (used for Admin 3-device session transfer)
  app.post('/api/auth/reauthenticate', requireAuth, async (req: AuthenticatedRequest, res) => {
    const clientIp = getClientIp(req);
    const blockedMs = getLoginBlockRemainingMs(clientIp);
    if (blockedMs > 0) {
      const waitMin = Math.max(1, Math.ceil(blockedMs / 60000));
      res.status(429).json({
        code: 'auth/too-many-requests',
        error: `Terlalu banyak percobaan gagal. Coba lagi dalam ${waitMin} menit.`,
      });
      return;
    }

    try {
      const actor = req.authActor!;
      const password = String(req.body?.password || '');
      const userDoc = await dbGetDoc(`users/${actor.uid}`);
      if (!userDoc || !verifyPassword(password, String(userDoc.data.passwordHash || ''))) {
        recordLoginFailure(clientIp);
        res.status(401).json({
          code: 'auth/wrong-password',
          error: 'Password salah. Masukkan password akun Admin Toko yang benar.',
        });
        return;
      }
      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: 'Gagal memverifikasi password.' });
    }
  });

  // Create a new auth user (Superadmin or Store Admin only)
  app.post('/api/auth/create-user', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const actor = req.authActor!;
      if (!actor.isSuperAdmin && (actor.role !== 'admin' || !actor.storeId || actor.storeId === 'platform')) {
        res.status(403).json({ error: 'Tidak memiliki izin membuat akun pengguna.' });
        return;
      }

      const email = String(req.body?.email || '').trim().toLowerCase();
      const password = String(req.body?.password || '');
      if (!email || !email.includes('@')) {
        res.status(400).json({ code: 'auth/invalid-email', error: 'Format email akun tidak valid.' });
        return;
      }
      const derivedUsername = normalizeUsername(email.split('@')[0] || '');
      if (derivedUsername.length < 2) {
        res.status(400).json({ code: 'auth/invalid-email', error: 'Prefix username pada email minimal 2 karakter.' });
        return;
      }
      if (!actor.isSuperAdmin && derivedUsername === SUPERADMIN_USERNAME) {
        res.status(403).json({ error: 'Username "admin" hanya diperuntukkan bagi Superadmin.' });
        return;
      }
      if (password.length < 6) {
        res.status(400).json({
          code: 'auth/weak-password',
          error: 'Password minimal 6 karakter.',
        });
        return;
      }

      const existing = await dbQuery({
        collectionPath: 'users',
        filters: [{ field: 'email', op: '==', value: email }],
        limit: 1,
      });
      if (existing.length > 0) {
        res.status(409).json({
          code: 'auth/email-already-in-use',
          error: 'Email akun sudah digunakan.',
        });
        return;
      }

      const newUid = `usr-${generateDocId()}`;
      const passwordHash = hashPassword(password);

      await dbCommitTransaction(
        {
          reads: [{ path: `users/${newUid}`, version: 0 }],
          writes: [
            {
              type: 'set',
              path: `users/${newUid}`,
              data: {
                uid: newUid,
                username: derivedUsername,
                email,
                passwordHash,
                displayName: derivedUsername,
                role: 'staff',
                storeId: actor.isSuperAdmin ? '' : actor.storeId,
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

      res.json({ uid: newUid, email });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Gagal membuat akun pengguna.',
      });
    }
  });

  // Update own password
  app.post('/api/auth/update-password', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const actor = req.authActor!;
      const newPassword = String(req.body?.newPassword || '');
      if (newPassword.length < 6) {
        res.status(400).json({
          code: 'auth/weak-password',
          error: 'Password baru minimal 6 karakter.',
        });
        return;
      }
      const passwordHash = hashPassword(newPassword);
      await dbApplyBatch(
        [
          {
            type: 'update',
            path: `users/${actor.uid}`,
            data: {
              passwordHash,
              updatedAt: { __op: 'serverTimestamp' },
            },
          },
        ],
        { allowPasswordHashWrite: true },
      );
      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: 'Gagal memperbarui password.' });
    }
  });

  // Keepalive release of an Admin tab session on pagehide/beforeunload
  app.post('/api/auth/keepalive-release', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const actor = req.authActor!;
      const sessionId = String(req.body?.sessionId || '').trim();
      if (!sessionId || actor.isSuperAdmin) {
        res.json({ ok: true });
        return;
      }
      const userDoc = await dbGetDoc(`users/${actor.uid}`);
      if (!userDoc) {
        res.json({ ok: true });
        return;
      }
      const now = Date.now();
      const rawSessions = Array.isArray(userDoc.data.activeSessions)
        ? (userDoc.data.activeSessions as Array<{
            sessionId: string;
            deviceLabel: string;
            startedAt: number;
            lastSeenAt: number;
          }>)
        : [];
      const remaining = rawSessions
        .filter((s) => s && s.sessionId !== sessionId && now - Number(s.lastSeenAt || 0) <= ADMIN_SESSION_TTL_MS)
        .slice(-ADMIN_MAX_DEVICES);
      const latest = remaining[remaining.length - 1];
      const activeDeviceId = latest ? latest.sessionId : '';
      const activeDeviceLabel =
        remaining.length === 0
          ? ''
          : remaining.length === 1
            ? latest.deviceLabel.slice(0, 80)
            : `${remaining.length}/${ADMIN_MAX_DEVICES} perangkat (${remaining.map((s) => s.deviceLabel).join(', ')})`.slice(0, 80);

      await dbApplyBatch([
        {
          type: 'update',
          path: `users/${actor.uid}`,
          data: {
            activeSessions: remaining,
            activeDeviceId,
            activeDeviceLabel,
            activeSessionAt: remaining.length > 0 ? { __tsMs: latest.lastSeenAt } : null,
            updatedAt: { __op: 'serverTimestamp' },
          },
        },
      ]);
      res.json({ ok: true });
    } catch {
      res.json({ ok: false });
    }
  });

  // =========================================================================
  // Protected Database REST Endpoints (Backed by MySQL / Local Store)
  // =========================================================================

  app.get('/api/db/doc', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const actor = req.authActor!;
      const docPath = String(req.query.path || '');
      const parsed = parseDocPath(docPath);
      const allowed = await canAccessDoc(actor, docPath, 'read');
      if (!allowed) {
        res.status(403).json({ error: 'Akses dokumen ditolak.' });
        return;
      }
      const doc = await dbGetDoc(docPath);
      if (!doc) {
        res.json({ exists: false, id: parsed.id, data: null, version: 0 });
        return;
      }
      const clean = sanitizeUserDocForClient(parsed.collectionKey, doc, actor);
      res.json({
        exists: true,
        id: clean.id,
        data: clean.data,
        version: clean.version,
      });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : 'Gagal membaca dokumen.',
      });
    }
  });

  function isValidWriteOp(op: unknown): op is WriteOp {
    if (typeof op !== 'object' || op === null) return false;
    const candidate = op as Partial<WriteOp>;
    return (
      typeof candidate.path === 'string' &&
      (candidate.type === 'set' || candidate.type === 'update' || candidate.type === 'delete')
    );
  }

  function scopeReadBody<T extends { collectionPath: string; filters?: QueryRequestBody['filters'] }>(
    actor: AuthTokenPayload,
    body: T,
  ): { ok: true; collectionKey: string; scopedBody: T } | { ok: false; status: number; error: string } {
    const parsed = parseCollectionPath(body.collectionPath);
    if (!canAccessCollection(actor, body.collectionPath, 'read')) {
      return { ok: false, status: 403, error: 'Akses koleksi ditolak.' };
    }
    if (!actor.isSuperAdmin && parsed.collectionKey === 'users') {
      const rawFilters = Array.isArray(body.filters) ? body.filters : [];
      for (const f of rawFilters) {
        if (f.field === 'storeId' && (f.op !== '==' || String(f.value || '') !== actor.storeId)) {
          return { ok: false, status: 403, error: 'Akses data user lintas toko ditolak.' };
        }
      }
      const scopedFilters = [
        ...rawFilters.filter((f) => f.field !== 'storeId'),
        { field: 'storeId' as const, op: '==' as const, value: actor.storeId },
      ];
      return {
        ok: true,
        collectionKey: parsed.collectionKey,
        scopedBody: { ...body, filters: scopedFilters },
      };
    }
    return { ok: true, collectionKey: parsed.collectionKey, scopedBody: body };
  }

  app.post('/api/db/query', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const actor = req.authActor!;
      const body = req.body as QueryRequestBody;
      const scoped = scopeReadBody(actor, body);
      if (!scoped.ok) {
        res.status(scoped.status).json({ error: scoped.error });
        return;
      }

      const docs = await dbQuery(scoped.scopedBody);
      res.json({
        docs: docs.map((d) => sanitizeUserDocForClient(scoped.collectionKey, d, actor)),
      });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : 'Gagal menjalankan query.',
      });
    }
  });

  app.post('/api/db/aggregate', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const actor = req.authActor!;
      const body = req.body as AggregateRequestBody;
      const scoped = scopeReadBody(actor, body);
      if (!scoped.ok) {
        res.status(scoped.status).json({ error: scoped.error });
        return;
      }
      const result = await dbAggregate(scoped.scopedBody);
      res.json({ data: result });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : 'Gagal menghitung agregasi.',
      });
    }
  });

  app.post('/api/db/batch', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const actor = req.authActor!;
      const writes = (req.body?.writes || []) as WriteOp[];
      if (!Array.isArray(writes) || writes.length === 0) {
        res.json({ ok: true });
        return;
      }
      for (const op of writes) {
        if (!isValidWriteOp(op)) {
          res.status(400).json({ error: 'Operasi batch tidak valid.' });
          return;
        }
        const allowed = await canAccessDoc(actor, op.path, 'write', op);
        if (!allowed) {
          res.status(403).json({ error: `Akses tulis ditolak untuk ${op.path}` });
          return;
        }
      }
      await dbApplyBatch(writes);
      res.json({ ok: true });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : 'Gagal menyimpan batch data.',
      });
    }
  });

  app.post('/api/db/tx/commit', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const actor = req.authActor!;
      const body = req.body as TransactionCommitBody;
      for (const r of body.reads || []) {
        const allowed = await canAccessDoc(actor, r.path, 'read');
        if (!allowed) {
          res.status(403).json({ error: `Akses baca transaksi ditolak untuk ${r.path}` });
          return;
        }
      }
      for (const op of body.writes || []) {
        if (!isValidWriteOp(op)) {
          res.status(400).json({ error: 'Operasi transaksi tidak valid.' });
          return;
        }
        const allowed = await canAccessDoc(actor, op.path, 'write', op);
        if (!allowed) {
          res.status(403).json({ error: `Akses tulis transaksi ditolak untuk ${op.path}` });
          return;
        }
      }
      await dbCommitTransaction(body);
      res.json({ ok: true });
    } catch (error) {
      const status =
        typeof error === 'object' && error !== null && 'statusCode' in error
          ? Number((error as { statusCode: unknown }).statusCode) || 400
          : 400;
      res.status(status).json({
        error: error instanceof Error ? error.message : 'Transaksi gagal.',
      });
    }
  });

  // Frontend Vite middleware (dev) or static dist serving (prod)
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build output not found.');
      }
    });
  }

  app.listen(PORT, HOST, () => {
    const mode = isMysqlConfigured() ? 'MySQL' : 'Local Store';
    console.log(`[GudangIn] Server running on http://${HOST}:${PORT} (${mode})`);
  });
}

void startServer();
