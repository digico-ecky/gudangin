import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import {
  ADMIN_BACKGROUND_SLEEP_THRESHOLD_MS,
  ADMIN_HEARTBEAT_INTERVAL_MS,
  ADMIN_MAX_DEVICES,
  ADMIN_VISIBLE_SLEEP_THRESHOLD_MS,
  clearAdminTabAuthState,
  getDeviceShortLabel,
  getOrCreateAdminTabSessionId,
  getOrCreateDeviceId,
  hasAdminTabAuthAlive,
  markAdminTabAuthAlive,
  pruneAndNormalizeAdminSessions,
  rotateAdminTabSessionId,
  sendAdminSessionKeepaliveRelease,
  summarizeAdminSessions,
} from '../lib/deviceSession';
import {
  db,
  doc,
  getDoc,
  handleFirestoreError,
  onSnapshot,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
} from '../lib/db';
import {
  auth,
  onAuthStateChanged,
  onIdTokenChanged,
  reauthenticateUserApi,
  signInWithCredentialsApi,
  signOut,
  type AppAuthUser as User,
} from '../lib/mysqlAuth';
import { clearMasterDataCaches } from '../lib/masterDataCache';
import { trackReads } from '../lib/quotaTracker';
import { storeDocRef } from '../lib/storeRefs';
import {
  formatDateShortID,
  normalizeUsername,
  PLATFORM_STORE_ID,
  SUPERADMIN_USERNAME,
  usernameToEmail,
} from '../lib/utils';
import {
  type AdminDeviceSession,
  OperationType,
  type StoreAccount,
  type UserAccount,
} from '../types';

export interface GraceLockInfo {
  storeName: string;
  expiredAtLabel: string;
}

export interface AdminDeviceTransferChallenge {
  uid: string;
  username: string;
  displayName: string;
  email: string;
  activeDeviceLabel: string;
  activeSessions: AdminDeviceSession[];
}

interface AuthContextValue {
  firebaseUser: User | null;
  userProfile: UserAccount | null;
  storeProfile: StoreAccount | null;
  isSuperAdmin: boolean;
  graceLockInfo: GraceLockInfo | null;
  authReady: boolean;
  loadingAuthAction: boolean;
  authError: string | null;
  needsEmailPasswordSetup: boolean;
  accessDeniedReason: string | null;
  deviceBlockedReason: string | null;
  adminDeviceTransferChallenge: AdminDeviceTransferChallenge | null;
  signInWithCredentials: (username: string, password: string) => Promise<void>;
  transferAdminDeviceSession: (
    password: string,
    targetSessionIdToReplace?: string,
  ) => Promise<void>;
  cancelAdminDeviceTransfer: () => Promise<void>;
  signOutUser: () => Promise<void>;
  refreshProfile: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

function evaluateGraceLock(store: StoreAccount | null, fallbackName: string): GraceLockInfo | null {
  if (!store) {
    return {
      storeName: fallbackName,
      expiredAtLabel: '-',
    };
  }
  const expiresMs = store.subscriptionExpiresAt?.toMillis?.() ?? 0;
  if (!store.isActive || expiresMs <= Date.now()) {
    const expiredDate = store.subscriptionExpiresAt?.toDate?.();
    return {
      storeName: store.name,
      expiredAtLabel: expiredDate ? formatDateShortID(expiredDate) : '-',
    };
  }
  return null;
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [userProfile, setUserProfile] = useState<UserAccount | null>(null);
  const [storeProfile, setStoreProfile] = useState<StoreAccount | null>(null);
  const [graceLockInfo, setGraceLockInfo] = useState<GraceLockInfo | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [loadingAuthAction, setLoadingAuthAction] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [needsEmailPasswordSetup, setNeedsEmailPasswordSetup] = useState(false);
  const [accessDeniedReason, setAccessDeniedReason] = useState<string | null>(null);
  const [deviceBlockedReason, setDeviceBlockedReason] = useState<string | null>(null);
  const [adminDeviceTransferChallenge, setAdminDeviceTransferChallenge] =
    useState<AdminDeviceTransferChallenge | null>(null);

  const manualSignOutRef = useRef(false);
  const freshSignInRef = useRef(false);
  const pendingNoticeRef = useRef<{ deviceBlockedReason?: string } | null>(null);
  const idTokenRef = useRef<string>('');
  const knownAdminSessionsRef = useRef<AdminDeviceSession[]>([]);

  const resolveUserProfile = useCallback(async (user: User) => {
    const email = (user.email || '').trim().toLowerCase();
    const userDocRef = doc(db, 'users', user.uid);
    const localDeviceId = getOrCreateDeviceId();
    const localDeviceLabel = getDeviceShortLabel();

    let existingUserSnap;
    try {
      existingUserSnap = await getDoc(userDocRef);
    } catch (error) {
      handleFirestoreError(error, OperationType.GET, `users/${user.uid}`);
    }

    let resolvedUser: UserAccount | null = null;

    if (existingUserSnap && existingUserSnap.exists()) {
      resolvedUser = { id: existingUserSnap.id, ...existingUserSnap.data() } as UserAccount;
    } else if (email === usernameToEmail(SUPERADMIN_USERNAME)) {
      const bootstrapRef = doc(db, 'system', 'bootstrap');
      let bootstrapSnap;
      try {
        bootstrapSnap = await getDoc(bootstrapRef);
      } catch (error) {
        handleFirestoreError(error, OperationType.GET, 'system/bootstrap');
      }

      if (!bootstrapSnap || !bootstrapSnap.exists()) {
        const adminTabSessionId = getOrCreateAdminTabSessionId();
        const now = Date.now();
        const initialSessions: AdminDeviceSession[] = [
          {
            sessionId: adminTabSessionId,
            deviceLabel: localDeviceLabel,
            startedAt: now,
            lastSeenAt: now,
          },
        ];
        const batch = writeBatch(db);
        batch.set(bootstrapRef, {
          adminUid: user.uid,
          createdAt: serverTimestamp(),
        });
        batch.set(userDocRef, {
          uid: user.uid,
          username: SUPERADMIN_USERNAME,
          email,
          displayName: 'Superadmin',
          role: 'admin',
          storeId: PLATFORM_STORE_ID,
          isActive: true,
          activeDeviceId: adminTabSessionId,
          activeDeviceLabel: localDeviceLabel,
          activeSessionAt: serverTimestamp(),
          activeSessions: initialSessions,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        try {
          await batch.commit();
          const createdSnap = await getDoc(userDocRef);
          if (createdSnap.exists()) {
            resolvedUser = { id: createdSnap.id, ...createdSnap.data() } as UserAccount;
          }
        } catch (error) {
          handleFirestoreError(error, OperationType.WRITE, 'system/bootstrap');
        }
      }
    }

    if (!resolvedUser) {
      freshSignInRef.current = false;
      setUserProfile(null);
      setStoreProfile(null);
      setGraceLockInfo(null);
      setAccessDeniedReason(
        'Akun Anda telah dihapus atau belum terdaftar di Manajemen User.',
      );
      return;
    }

    if (!resolvedUser.isActive) {
      freshSignInRef.current = false;
      setUserProfile(null);
      setStoreProfile(null);
      setGraceLockInfo(null);
      setAccessDeniedReason(
        `Akun "${resolvedUser.username}" sedang dinonaktifkan oleh Admin.`,
      );
      return;
    }

    const isSuper = resolvedUser.username === SUPERADMIN_USERNAME;

    // Enforce tab/browser-scoped persistence for all Admin roles (auto logout on tab/browser/laptop close)
    if (resolvedUser.role === 'admin') {
      const wasFreshSignIn = freshSignInRef.current;
      freshSignInRef.current = false;
      if (!wasFreshSignIn && !hasAdminTabAuthAlive()) {
        clearAdminTabAuthState();
        manualSignOutRef.current = true;
        await signOut(auth);
        return;
      }
      markAdminTabAuthAlive();
    } else {
      freshSignInRef.current = false;
    }

    if (isSuper) {
      setUserProfile({
        ...resolvedUser,
        storeId: resolvedUser.storeId || PLATFORM_STORE_ID,
      });
      setStoreProfile(null);
      setGraceLockInfo(null);
      setAccessDeniedReason(null);
      setDeviceBlockedReason(null);
      return;
    }

    // Store Admin: Multi-device support up to 3 concurrent tab-scoped sessions
    if (resolvedUser.role === 'admin') {
      const localTabSessionId = getOrCreateAdminTabSessionId();
      try {
        const txResult = await runTransaction(db, async (transaction) => {
          const freshSnap = await transaction.get(userDocRef);
          if (!freshSnap.exists()) {
            throw new Error('Akun pengguna tidak ditemukan.');
          }
          const data = freshSnap.data() as UserAccount;
          const now = Date.now();
          const currentSessions = pruneAndNormalizeAdminSessions(data.activeSessions, now);
          const existingIdx = currentSessions.findIndex(
            (s) => s.sessionId === localTabSessionId,
          );

          let nextSessions: AdminDeviceSession[];
          if (existingIdx >= 0) {
            nextSessions = currentSessions.map((s, idx) =>
              idx === existingIdx
                ? { ...s, deviceLabel: localDeviceLabel, lastSeenAt: now }
                : s,
            );
          } else if (currentSessions.length < ADMIN_MAX_DEVICES) {
            nextSessions = [
              ...currentSessions,
              {
                sessionId: localTabSessionId,
                deviceLabel: localDeviceLabel,
                startedAt: now,
                lastSeenAt: now,
              },
            ];
          } else {
            return {
              status: 'max_reached' as const,
              sessions: currentSessions,
            };
          }

          const summary = summarizeAdminSessions(nextSessions);
          transaction.update(userDocRef, {
            activeSessions: nextSessions,
            activeDeviceId: summary.activeDeviceId,
            activeDeviceLabel: summary.activeDeviceLabel,
            activeSessionAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });

          return {
            status: 'ok' as const,
            sessions: nextSessions,
            summary,
          };
        });

        if (txResult.status === 'max_reached') {
          knownAdminSessionsRef.current = txResult.sessions;
          setUserProfile(null);
          setStoreProfile(null);
          setGraceLockInfo(null);
          setAccessDeniedReason(null);
          setDeviceBlockedReason(null);
          setAdminDeviceTransferChallenge({
            uid: resolvedUser.uid,
            username: resolvedUser.username,
            displayName: resolvedUser.displayName,
            email: resolvedUser.email,
            activeDeviceLabel: txResult.sessions.map((s) => s.deviceLabel).join(', '),
            activeSessions: txResult.sessions,
          });
          return;
        }

        knownAdminSessionsRef.current = txResult.sessions;
        resolvedUser = {
          ...resolvedUser,
          activeSessions: txResult.sessions,
          activeDeviceId: txResult.summary.activeDeviceId,
          activeDeviceLabel: txResult.summary.activeDeviceLabel,
        };
      } catch (error) {
        handleFirestoreError(error, OperationType.UPDATE, `users/${user.uid}`);
      }
    } else {
      // Staff & Attendance remain strictly locked 1 Gadget 1 Akun
      if (resolvedUser.activeDeviceId && resolvedUser.activeDeviceId !== localDeviceId) {
        const holder = resolvedUser.activeDeviceLabel || 'Perangkat lain';
        pendingNoticeRef.current = {
          deviceBlockedReason: `Akun "${resolvedUser.username}" sedang aktif di perangkat lain (${holder}). Keluar dari perangkat tersebut terlebih dahulu atau minta Admin melakukan Reset Perangkat.`,
        };
        manualSignOutRef.current = true;
        await signOut(auth);
        return;
      }

      if (!resolvedUser.activeDeviceId) {
        try {
          await updateDoc(userDocRef, {
            activeDeviceId: localDeviceId,
            activeDeviceLabel: localDeviceLabel,
            activeSessionAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
          resolvedUser = {
            ...resolvedUser,
            activeDeviceId: localDeviceId,
            activeDeviceLabel: localDeviceLabel,
          };
        } catch (error) {
          handleFirestoreError(error, OperationType.UPDATE, `users/${user.uid}`);
        }
      }
    }

    setAdminDeviceTransferChallenge(null);

    // Resolve Tenant Store & Check Subscription Grace Period
    const tenantStoreId = resolvedUser.storeId || '';
    if (!tenantStoreId || tenantStoreId === PLATFORM_STORE_ID) {
      setUserProfile(resolvedUser);
      setStoreProfile(null);
      setGraceLockInfo({
        storeName: 'Belum Terhubung ke Toko',
        expiredAtLabel: '-',
      });
      setAccessDeniedReason(null);
      setDeviceBlockedReason(null);
      return;
    }

    let storeData: StoreAccount | null = null;
    try {
      const sSnap = await getDoc(storeDocRef(tenantStoreId));
      if (sSnap.exists()) {
        storeData = { id: sSnap.id, ...sSnap.data() } as StoreAccount;
      }
    } catch {
      storeData = null;
    }

    setUserProfile(resolvedUser);
    setStoreProfile(storeData);
    setGraceLockInfo(evaluateGraceLock(storeData, tenantStoreId));
    setAccessDeniedReason(null);
    setDeviceBlockedReason(null);

    if (
      resolvedUser.role === 'admin' &&
      storeData?.name &&
      storeData.isActive &&
      (storeData.subscriptionExpiresAt?.toMillis?.() ?? 0) > Date.now()
    ) {
      const syncKey = `gudangin_lookup_synced_${resolvedUser.username}`;
      try {
        if (window.sessionStorage.getItem(syncKey) !== storeData.name) {
          await setDoc(doc(db, 'username_lookup', resolvedUser.username), {
            authEmail: resolvedUser.email,
            storeId: tenantStoreId,
            storeName: storeData.name,
            role: resolvedUser.role,
            updatedAt: serverTimestamp(),
          });
          window.sessionStorage.setItem(syncKey, storeData.name);
        }
      } catch {
        // Non-blocking sync
      }
    }
  }, []);

  useEffect(() => {
    const unsubToken = onIdTokenChanged(auth, (user) => {
      if (!user) {
        idTokenRef.current = '';
        return;
      }
      void user.getIdToken().then((token) => {
        idTokenRef.current = token;
      });
    });

    const unsubAuth = onAuthStateChanged(auth, async (user) => {
      setFirebaseUser(user);
      setAuthError(null);
      if (user) {
        try {
          await resolveUserProfile(user);
        } catch (err) {
          setAuthError(
            err instanceof Error ? err.message : 'Gagal memuat profil pengguna.',
          );
          setUserProfile(null);
          setStoreProfile(null);
          setGraceLockInfo(null);
        }
      } else {
        clearMasterDataCaches();
        clearAdminTabAuthState();
        knownAdminSessionsRef.current = [];
        setUserProfile(null);
        setStoreProfile(null);
        setGraceLockInfo(null);
        setAccessDeniedReason(null);
        setAdminDeviceTransferChallenge(null);
        if (pendingNoticeRef.current?.deviceBlockedReason) {
          setDeviceBlockedReason(pendingNoticeRef.current.deviceBlockedReason);
          pendingNoticeRef.current = null;
        }
      }
      setAuthReady(true);
    });

    return () => {
      unsubToken();
      unsubAuth();
    };
  }, [resolveUserProfile]);

  const activeUid = userProfile?.uid;
  const activeUsername = userProfile?.username;
  const activeRole = userProfile?.role;
  const activeStoreId = userProfile?.storeId;
  const isSuperAdmin = activeUsername === SUPERADMIN_USERNAME;

  const autoSignOutAdminWithNotice = useCallback(
    async (reason: string) => {
      if (manualSignOutRef.current) return;
      manualSignOutRef.current = true;
      pendingNoticeRef.current = { deviceBlockedReason: reason };
      const uid = activeUid;
      const tabSessionId = getOrCreateAdminTabSessionId();
      clearMasterDataCaches();
      setUserProfile(null);
      setStoreProfile(null);
      setGraceLockInfo(null);
      try {
        if (uid && !isSuperAdmin) {
          try {
            await runTransaction(db, async (transaction) => {
              const userDocRef = doc(db, 'users', uid);
              const snap = await transaction.get(userDocRef);
              if (!snap.exists()) return;
              const data = snap.data() as UserAccount;
              const remaining = pruneAndNormalizeAdminSessions(
                data.activeSessions,
                Date.now(),
              ).filter((s) => s.sessionId !== tabSessionId);
              const summary = summarizeAdminSessions(remaining);
              transaction.update(userDocRef, {
                activeSessions: remaining,
                activeDeviceId: summary.activeDeviceId,
                activeDeviceLabel: summary.activeDeviceLabel,
                activeSessionAt: remaining.length > 0 ? serverTimestamp() : null,
                updatedAt: serverTimestamp(),
              });
            });
          } catch {
            // Proceed to local signOut even if offline
          }
        }
        clearAdminTabAuthState();
        rotateAdminTabSessionId();
        await signOut(auth);
      } finally {
        manualSignOutRef.current = false;
      }
    },
    [activeUid, isSuperAdmin],
  );

  // Single-document real-time watchdog on /users/{uid}
  useEffect(() => {
    if (!activeUid || isSuperAdmin) return;
    const localDeviceId = getOrCreateDeviceId();
    const localTabSessionId = getOrCreateAdminTabSessionId();

    const unsub = onSnapshot(
      doc(db, 'users', activeUid),
      (snap) => {
        if (manualSignOutRef.current || snap.metadata.fromCache) return;
        if (!snap.exists()) {
          pendingNoticeRef.current = {
            deviceBlockedReason: 'Akun Anda telah dihapus oleh Admin.',
          };
          clearMasterDataCaches();
          setUserProfile(null);
          void signOut(auth);
          return;
        }
        const live = snap.data() as UserAccount;
        if (!live.isActive) {
          clearMasterDataCaches();
          setUserProfile(null);
          setAccessDeniedReason(
            `Akun "${live.username}" dinonaktifkan oleh Admin.`,
          );
          return;
        }

        if (live.role === 'admin') {
          const liveSessions = pruneAndNormalizeAdminSessions(
            live.activeSessions,
            Date.now(),
          );
          knownAdminSessionsRef.current = liveSessions;
          const stillRegistered = liveSessions.some(
            (s) => s.sessionId === localTabSessionId,
          );
          if (!stillRegistered) {
            pendingNoticeRef.current = {
              deviceBlockedReason:
                'Sesi perangkat Admin ini telah direset atau digantikan oleh perangkat lain. Silakan login kembali.',
            };
            clearAdminTabAuthState();
            clearMasterDataCaches();
            setUserProfile(null);
            void signOut(auth);
          }
          return;
        }

        if (!live.activeDeviceId) {
          pendingNoticeRef.current = {
            deviceBlockedReason:
              'Sesi perangkat ini telah direset oleh Admin. Silakan login kembali.',
          };
          clearMasterDataCaches();
          setUserProfile(null);
          void signOut(auth);
          return;
        }
        if (live.activeDeviceId !== localDeviceId) {
          pendingNoticeRef.current = {
            deviceBlockedReason:
              'Akun ini telah dipindahkan ke perangkat lain.',
          };
          clearMasterDataCaches();
          setUserProfile(null);
          void signOut(auth);
        }
      },
      () => {
        // Ignore transient offline snapshot listeners
      },
    );
    return unsub;
  }, [activeUid, isSuperAdmin]);

  // Admin tab/browser/laptop close & sleep auto-logout + lightweight slot heartbeat
  useEffect(() => {
    if (!activeUid || activeRole !== 'admin') return;
    const localTabSessionId = getOrCreateAdminTabSessionId();
    const localDeviceLabel = getDeviceShortLabel();

    let lastTickAt = Date.now();
    let wasVisible = document.visibilityState === 'visible';
    let lastHeartbeatAt = Date.now();
    let heartbeatRunning = false;

    const sendHeartbeat = async () => {
      if (isSuperAdmin || heartbeatRunning || manualSignOutRef.current) return;
      heartbeatRunning = true;
      try {
        await runTransaction(db, async (transaction) => {
          const userDocRef = doc(db, 'users', activeUid);
          const snap = await transaction.get(userDocRef);
          if (!snap.exists()) return;
          const data = snap.data() as UserAccount;
          const now = Date.now();
          const current = pruneAndNormalizeAdminSessions(data.activeSessions, now);
          if (!current.some((s) => s.sessionId === localTabSessionId)) return;
          const next = current.map((s) =>
            s.sessionId === localTabSessionId
              ? { ...s, deviceLabel: localDeviceLabel, lastSeenAt: now }
              : s,
          );
          const summary = summarizeAdminSessions(next);
          knownAdminSessionsRef.current = next;
          transaction.update(userDocRef, {
            activeSessions: next,
            activeDeviceId: summary.activeDeviceId,
            activeDeviceLabel: summary.activeDeviceLabel,
            activeSessionAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        });
        lastHeartbeatAt = Date.now();
      } catch {
        // Ignore transient offline heartbeat error
      } finally {
        heartbeatRunning = false;
      }
    };

    const checkSleepOrHeartbeat = () => {
      const now = Date.now();
      const gap = now - lastTickAt;
      const isNowVisible = document.visibilityState === 'visible';

      if (
        (wasVisible && isNowVisible && gap > ADMIN_VISIBLE_SLEEP_THRESHOLD_MS) ||
        gap > ADMIN_BACKGROUND_SLEEP_THRESHOLD_MS
      ) {
        void autoSignOutAdminWithNotice(
          'Sesi Admin otomatis keluar karena tab, browser, atau laptop sempat ditutup.',
        );
        return;
      }

      lastTickAt = now;
      wasVisible = isNowVisible;

      if (!isSuperAdmin && now - lastHeartbeatAt >= ADMIN_HEARTBEAT_INTERVAL_MS) {
        void sendHeartbeat();
      }
    };

    const intervalId = window.setInterval(checkSleepOrHeartbeat, 15000);
    const handleVisibilityOrFocus = () => {
      checkSleepOrHeartbeat();
    };

    let unloadFired = false;
    const handleTabUnload = () => {
      if (unloadFired || manualSignOutRef.current || isSuperAdmin) return;
      unloadFired = true;
      if (idTokenRef.current) {
        sendAdminSessionKeepaliveRelease({
          uid: activeUid,
          idToken: idTokenRef.current,
          sessionId: localTabSessionId,
          knownSessions: knownAdminSessionsRef.current,
        });
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityOrFocus);
    window.addEventListener('focus', handleVisibilityOrFocus);
    window.addEventListener('pagehide', handleTabUnload);
    window.addEventListener('beforeunload', handleTabUnload);

    return () => {
      window.clearInterval(intervalId);
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
      window.removeEventListener('focus', handleVisibilityOrFocus);
      window.removeEventListener('pagehide', handleTabUnload);
      window.removeEventListener('beforeunload', handleTabUnload);
    };
  }, [activeUid, activeRole, isSuperAdmin, autoSignOutAdminWithNotice]);

  // Single-document real-time watchdog on /stores/{storeId} (enforces Masa Tenggang immediately)
  useEffect(() => {
    if (!activeUid || isSuperAdmin || !activeStoreId || activeStoreId === PLATFORM_STORE_ID) {
      return;
    }
    const unsub = onSnapshot(
      storeDocRef(activeStoreId),
      (snap) => {
        const liveStore = snap.exists()
          ? ({ id: snap.id, ...snap.data() } as StoreAccount)
          : null;
        setStoreProfile(liveStore);
        setGraceLockInfo(evaluateGraceLock(liveStore, activeStoreId));
      },
      () => {
        // Ignore transient offline snapshot listeners
      },
    );

    const timer = window.setInterval(() => {
      setStoreProfile((prev) => {
        if (prev) {
          setGraceLockInfo(evaluateGraceLock(prev, activeStoreId));
        }
        return prev;
      });
    }, 60000);

    return () => {
      unsub();
      window.clearInterval(timer);
    };
  }, [activeUid, activeStoreId, isSuperAdmin]);

  const signInWithCredentials = async (username: string, password: string) => {
    const cleanUsername = normalizeUsername(username);
    if (!cleanUsername || !password) {
      setAuthError('Username dan password wajib diisi.');
      return;
    }

    setLoadingAuthAction(true);
    setAuthError(null);
    setNeedsEmailPasswordSetup(false);
    setAccessDeniedReason(null);
    setDeviceBlockedReason(null);
    manualSignOutRef.current = false;
    pendingNoticeRef.current = null;

    try {
      markAdminTabAuthAlive();
      rotateAdminTabSessionId();
      freshSignInRef.current = true;
      await signInWithCredentialsApi(username, password);
    } catch (error) {
      freshSignInRef.current = false;
      const code =
        typeof error === 'object' && error !== null && 'code' in error
          ? String((error as { code: unknown }).code)
          : '';

      if (code === 'auth/weak-password') {
        setAuthError('Password minimal 6 karakter.');
      } else if (
        code === 'auth/wrong-password' ||
        code === 'auth/user-not-found' ||
        code === 'auth/invalid-credential'
      ) {
        setAuthError('Username atau password salah.');
      } else if (code === 'auth/too-many-requests') {
        setAuthError('Terlalu banyak percobaan login. Tunggu sebentar lalu coba lagi.');
      } else {
        setAuthError(
          error instanceof Error ? error.message : 'Gagal masuk ke aplikasi.',
        );
      }
    } finally {
      setLoadingAuthAction(false);
    }
  };

  const transferAdminDeviceSession = async (
    password: string,
    targetSessionIdToReplace?: string,
  ) => {
    if (!firebaseUser || !adminDeviceTransferChallenge) {
      setAuthError('Sesi verifikasi tidak ditemukan. Silakan login ulang.');
      return;
    }
    if (!password) {
      setAuthError('Masukkan password akun Admin Toko untuk mengganti sesi perangkat.');
      return;
    }

    setLoadingAuthAction(true);
    setAuthError(null);
    try {
      await reauthenticateUserApi(password);

      const localTabSessionId = getOrCreateAdminTabSessionId();
      const localDeviceLabel = getDeviceShortLabel();
      const userDocRef = doc(db, 'users', firebaseUser.uid);

      await runTransaction(db, async (transaction) => {
        const snap = await transaction.get(userDocRef);
        if (!snap.exists()) throw new Error('Akun pengguna tidak ditemukan.');
        const data = snap.data() as UserAccount;
        const now = Date.now();
        let activeList = pruneAndNormalizeAdminSessions(data.activeSessions, now).filter(
          (s) => s.sessionId !== localTabSessionId,
        );

        if (activeList.length >= ADMIN_MAX_DEVICES) {
          const removeId =
            targetSessionIdToReplace &&
            activeList.some((s) => s.sessionId === targetSessionIdToReplace)
              ? targetSessionIdToReplace
              : activeList[0]?.sessionId;
          activeList = activeList.filter((s) => s.sessionId !== removeId);
          while (activeList.length >= ADMIN_MAX_DEVICES) {
            activeList.shift();
          }
        }

        const nextSessions: AdminDeviceSession[] = [
          ...activeList,
          {
            sessionId: localTabSessionId,
            deviceLabel: localDeviceLabel,
            startedAt: now,
            lastSeenAt: now,
          },
        ];
        const summary = summarizeAdminSessions(nextSessions);

        transaction.update(userDocRef, {
          activeSessions: nextSessions,
          activeDeviceId: summary.activeDeviceId,
          activeDeviceLabel: summary.activeDeviceLabel,
          activeSessionAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      });

      markAdminTabAuthAlive();
      freshSignInRef.current = true;
      setAdminDeviceTransferChallenge(null);
      await resolveUserProfile(firebaseUser);
    } catch (error) {
      const code =
        typeof error === 'object' && error !== null && 'code' in error
          ? String((error as { code: unknown }).code)
          : '';
      if (
        code === 'auth/wrong-password' ||
        code === 'auth/invalid-credential' ||
        code === 'auth/user-mismatch'
      ) {
        setAuthError('Password salah. Masukkan password akun Admin Toko yang benar.');
      } else if (code === 'auth/too-many-requests') {
        setAuthError('Terlalu banyak percobaan. Tunggu sebentar lalu coba lagi.');
      } else {
        setAuthError(
          error instanceof Error ? error.message : 'Gagal mengganti sesi perangkat.',
        );
      }
    } finally {
      setLoadingAuthAction(false);
    }
  };

  const cancelAdminDeviceTransfer = async () => {
    manualSignOutRef.current = true;
    try {
      clearAdminTabAuthState();
      await signOut(auth);
      setAdminDeviceTransferChallenge(null);
      setAuthError(null);
      setDeviceBlockedReason(null);
    } finally {
      manualSignOutRef.current = false;
    }
  };

  const signOutUser = async () => {
    setLoadingAuthAction(true);
    manualSignOutRef.current = true;
    const currentUser = firebaseUser;
    const currentProfile = userProfile;
    clearMasterDataCaches();
    setUserProfile(null);
    setStoreProfile(null);
    setGraceLockInfo(null);
    setAccessDeniedReason(null);
    setDeviceBlockedReason(null);
    setAdminDeviceTransferChallenge(null);
    try {
      if (currentUser && currentProfile && currentProfile.username !== SUPERADMIN_USERNAME) {
        if (currentProfile.role === 'admin') {
          const localTabSessionId = getOrCreateAdminTabSessionId();
          try {
            await runTransaction(db, async (transaction) => {
              const userDocRef = doc(db, 'users', currentUser.uid);
              const snap = await transaction.get(userDocRef);
              if (!snap.exists()) return;
              const data = snap.data() as UserAccount;
              const remaining = pruneAndNormalizeAdminSessions(
                data.activeSessions,
                Date.now(),
              ).filter((s) => s.sessionId !== localTabSessionId);
              const summary = summarizeAdminSessions(remaining);
              transaction.update(userDocRef, {
                activeSessions: remaining,
                activeDeviceId: summary.activeDeviceId,
                activeDeviceLabel: summary.activeDeviceLabel,
                activeSessionAt: remaining.length > 0 ? serverTimestamp() : null,
                updatedAt: serverTimestamp(),
              });
            });
          } catch {
            // Proceed with Auth signOut even if offline
          }
        } else {
          const localDeviceId = getOrCreateDeviceId();
          if (currentProfile.activeDeviceId === localDeviceId) {
            try {
              await updateDoc(doc(db, 'users', currentUser.uid), {
                activeDeviceId: '',
                activeDeviceLabel: '',
                activeSessionAt: null,
                updatedAt: serverTimestamp(),
              });
            } catch {
              // Proceed with Auth signOut even if offline
            }
          }
        }
      }
      clearAdminTabAuthState();
      rotateAdminTabSessionId();
      await signOut(auth);
    } finally {
      manualSignOutRef.current = false;
      setLoadingAuthAction(false);
    }
  };

  const refreshProfile = async () => {
    if (firebaseUser) {
      await resolveUserProfile(firebaseUser);
    }
  };

  return (
    <AuthContext.Provider
      value={{
        firebaseUser,
        userProfile,
        storeProfile,
        isSuperAdmin,
        graceLockInfo,
        authReady,
        loadingAuthAction,
        authError,
        needsEmailPasswordSetup,
        accessDeniedReason,
        deviceBlockedReason,
        adminDeviceTransferChallenge,
        signInWithCredentials,
        transferAdminDeviceSession,
        cancelAdminDeviceTransfer,
        signOutUser,
        refreshProfile,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used inside AuthProvider');
  }
  return ctx;
}
