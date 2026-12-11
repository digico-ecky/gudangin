import { useCallback, useEffect, useState } from 'react';
import {
  collection,
  type CollectionReference,
  db,
  doc,
  type DocumentData,
  getDoc,
  getDocs,
  handleFirestoreError,
  limit,
  orderBy,
  query,
  serverTimestamp,
  Timestamp,
  where,
  writeBatch,
} from '../lib/db';
import { createSecondaryUserAccount } from '../lib/mysqlAuth';
import {
  Building2,
  CalendarClock,
  CheckCircle2,
  Download,
  Edit2,
  FileJson,
  Plus,
  RefreshCw,
  ShieldAlert,
  Smartphone,
  Trash2,
  Upload,
  Users,
  X,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { pruneAndNormalizeAdminSessions } from '../lib/deviceSession';
import {
  type CachedStoreSummary,
  saveSuperadminStoresSessionCache,
} from '../lib/contractStorage';
import {
  applyMetricsToBatch,
  calibrateStorageSummary,
  trackReads,
} from '../lib/quotaTracker';
import {
  type BackupProgress,
  exportFullDatabaseBackup,
  exportStoreBackup,
  getStoreLastBackupInfo,
  parseAndValidateBackupFile,
  type ParsedBackupPreview,
  restoreFromParsedBackup,
  type StoreBackupLocalRecord,
  type StoreBackupMode,
  triggerJsonBackupDownload,
} from '../lib/storeBackup';
import {
  storeAttendanceLogsCol,
  storeDailySummariesCol,
  storeDocRef,
  storeEmployeesCol,
  storeMovementsCol,
  storeProductsCol,
  storeResellersCol,
  storeSalesOrdersCol,
} from '../lib/storeRefs';
import {
  computeSubscriptionEndDate,
  formatDateShortID,
  getLocalDateKey,
  normalizeUsername,
  PLATFORM_STORE_ID,
  slugifyStoreId,
  SUPERADMIN_USERNAME,
  usernameToEmail,
  usernameToUniqueAliasEmail,
} from '../lib/utils';
import {
  OperationType,
  type StoreAccount,
  type StoreFeatures,
  type SubscriptionPlan,
  type UserAccount,
} from '../types';
import { UsersManagementView } from './UsersManagementView';

function toDateInputValue(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

interface SuperadminStoresViewProps {
  onStoresCacheChange?: (items: CachedStoreSummary[]) => void;
}

export function SuperadminStoresView({ onStoresCacheChange }: SuperadminStoresViewProps) {
  const { userProfile } = useAuth();
  const [stores, setStores] = useState<StoreAccount[]>([]);
  const [adminUsersMap, setAdminUsersMap] = useState<Record<string, UserAccount>>({});
  const [loading, setLoading] = useState(true);
  const [feedback, setFeedback] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  // Create Store Modal
  const [createOpen, setCreateOpen] = useState(false);
  const [storeName, setStoreName] = useState('');
  const [featStok, setFeatStok] = useState(true);
  const [featAbsensi, setFeatAbsensi] = useState(true);
  const [subPlan, setSubPlan] = useState<SubscriptionPlan>('1_month');
  const [customDate, setCustomDate] = useState(() =>
    toDateInputValue(computeSubscriptionEndDate('1_month')),
  );
  const [adminUsername, setAdminUsername] = useState('');
  const [adminDisplayName, setAdminDisplayName] = useState('');
  const [adminPassword, setAdminPassword] = useState('');
  const [creating, setCreating] = useState(false);

  // Edit Store Modal
  const [editingStore, setEditingStore] = useState<StoreAccount | null>(null);
  const [editName, setEditName] = useState('');
  const [editFeatStok, setEditFeatStok] = useState(true);
  const [editFeatAbsensi, setEditFeatAbsensi] = useState(true);
  const [editIsActive, setEditIsActive] = useState(true);
  const [editPlan, setEditPlan] = useState<SubscriptionPlan>('1_month');
  const [editCustomDate, setEditCustomDate] = useState('');
  const [editAdminDisplayName, setEditAdminDisplayName] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);

  // Store Users Drawer / Modal
  const [managingUsersStore, setManagingUsersStore] = useState<StoreAccount | null>(null);

  // Confirm delete store
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  // Backup & Restore JSON state
  const [backingUpStoreId, setBackingUpStoreId] = useState<string | null>(null);
  const [backingUpFull, setBackingUpFull] = useState(false);
  const [backupProgressText, setBackupProgressText] = useState('');
  const [localBackupMap, setLocalBackupMap] = useState<
    Record<string, StoreBackupLocalRecord | null>
  >({});

  const [restoreOpen, setRestoreOpen] = useState(false);
  const [restoreFileName, setRestoreFileName] = useState('');
  const [restorePreview, setRestorePreview] = useState<ParsedBackupPreview | null>(null);
  const [restoreMode, setRestoreMode] = useState<'all_stores' | 'single_store'>('all_stores');
  const [restoreTargetStoreId, setRestoreTargetStoreId] = useState('');
  const [restoreParseError, setRestoreParseError] = useState('');
  const [restoring, setRestoring] = useState(false);
  const [restoreProgress, setRestoreProgress] = useState<BackupProgress | null>(null);

  const loadStores = useCallback(async () => {
    setLoading(true);
    try {
      const snap = await getDocs(
        query(collection(db, 'stores'), orderBy('createdAt', 'desc'), limit(50)),
      );
      trackReads(Math.max(1, snap.docs.length));
      const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }) as StoreAccount);
      setStores(list);

      // Load Admin Toko user docs individually (bounded single-doc reads) to display device lock state
      const adminPairs = await Promise.all(
        list
          .filter((s) => Boolean(s.adminUid))
          .map(async (s) => {
            try {
              const uSnap = await getDoc(doc(db, 'users', s.adminUid as string));
              if (uSnap.exists()) {
                return [s.adminUid as string, { id: uSnap.id, ...uSnap.data() } as UserAccount] as const;
              }
            } catch {
              // Ignore missing user doc
            }
            return null;
          }),
      );
      if (adminPairs.length > 0) {
        trackReads(adminPairs.length);
      }
      const nextMap: Record<string, UserAccount> = {};
      for (const pair of adminPairs) {
        if (pair) nextMap[pair[0]] = pair[1];
      }
      setAdminUsersMap(nextMap);

      const nextBackupMap: Record<string, StoreBackupLocalRecord | null> = {};
      for (const s of list) {
        nextBackupMap[s.id] = getStoreLastBackupInfo(s.id);
      }
      setLocalBackupMap(nextBackupMap);

      const summaryList: CachedStoreSummary[] = list.map((s) => ({
        id: s.id,
        name: s.name,
        adminName: s.adminUid ? nextMap[s.adminUid]?.displayName : undefined,
        features: {
          stok: Boolean(s.features?.stok),
          absensi: Boolean(s.features?.absensi),
        },
        subscriptionPlan: s.subscriptionPlan,
      }));
      saveSuperadminStoresSessionCache(summaryList);
      onStoresCacheChange?.(summaryList);
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, 'stores');
    } finally {
      setLoading(false);
    }
  }, [onStoresCacheChange]);

  useEffect(() => {
    void loadStores();
  }, [loadStores]);

  const openCreateModal = () => {
    setStoreName('');
    setFeatStok(true);
    setFeatAbsensi(true);
    setSubPlan('1_month');
    setCustomDate(toDateInputValue(computeSubscriptionEndDate('1_month')));
    setAdminUsername('');
    setAdminDisplayName('');
    setAdminPassword('');
    setFeedback(null);
    setCreateOpen(true);
  };

  const handlePlanChangeCreate = (plan: SubscriptionPlan) => {
    setSubPlan(plan);
    if (plan !== 'custom') {
      setCustomDate(toDateInputValue(computeSubscriptionEndDate(plan)));
    }
  };

  const handleCreateStore = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!userProfile) return;

    const cleanName = storeName.trim().slice(0, 120);
    if (!cleanName) {
      setFeedback({ type: 'error', text: 'Nama toko wajib diisi.' });
      return;
    }
    if (!featStok && !featAbsensi) {
      setFeedback({
        type: 'error',
        text: 'Pilih minimal satu paket fitur (Stok Barang atau Absensi Karyawan).',
      });
      return;
    }

    const cleanAdminUser = normalizeUsername(adminUsername);
    if (cleanAdminUser.length < 2 || cleanAdminUser === SUPERADMIN_USERNAME) {
      setFeedback({
        type: 'error',
        text: 'Username Admin Toko minimal 2 karakter dan tidak boleh "admin".',
      });
      return;
    }
    if (adminPassword.length < 6) {
      setFeedback({
        type: 'error',
        text: 'Password Admin Toko minimal 6 karakter.',
      });
      return;
    }

    let finalSlug = slugifyStoreId(cleanName);
    if (stores.some((s) => s.id === finalSlug)) {
      finalSlug = `${finalSlug.slice(0, 32)}-${Date.now().toString(36).slice(-4)}`;
    } else {
      try {
        const existingSlugSnap = await getDoc(storeDocRef(finalSlug));
        trackReads(1);
        if (existingSlugSnap.exists()) {
          finalSlug = `${finalSlug.slice(0, 32)}-${Date.now().toString(36).slice(-4)}`;
        }
      } catch {
        // Proceed with computed slug
      }
    }

    const endDate = computeSubscriptionEndDate(subPlan, customDate);
    setCreating(true);
    setFeedback(null);

    try {
      // 1. Check if cleanAdminUser is currently held by an active store, or is an orphan from a deleted store
      const orphanUserIds: string[] = [];
      const existingUsersSnap = await getDocs(
        query(collection(db, 'users'), where('username', '==', cleanAdminUser), limit(5)),
      );
      trackReads(Math.max(1, existingUsersSnap.docs.length));

      for (const uDoc of existingUsersSnap.docs) {
        const uData = uDoc.data() as UserAccount;
        const ownerStoreId = uData.storeId || '';
        if (ownerStoreId === PLATFORM_STORE_ID || uData.username === SUPERADMIN_USERNAME) {
          setFeedback({
            type: 'error',
            text: `Username "${cleanAdminUser}" tidak dapat digunakan.`,
          });
          setCreating(false);
          return;
        }
        if (ownerStoreId) {
          const ownerStoreSnap = await getDoc(storeDocRef(ownerStoreId));
          trackReads(1);
          if (ownerStoreSnap.exists()) {
            const ownerStoreName = (ownerStoreSnap.data() as Partial<StoreAccount>).name || ownerStoreId;
            setFeedback({
              type: 'error',
              text: `Username "${cleanAdminUser}" masih dipakai oleh toko aktif "${ownerStoreName}". Gunakan username lain atau hapus toko tersebut terlebih dahulu.`,
            });
            setCreating(false);
            return;
          }
        }
        orphanUserIds.push(uDoc.id);
      }

      // 2. Create Firebase Auth user; if email-already-in-use (from a previously deleted store/user),
      // automatically allocate a clean alias authEmail while preserving login username via username_lookup.
      let usedAuthEmail = usernameToEmail(cleanAdminUser);
      let newAdminUid: string;
      try {
        newAdminUid = await createSecondaryUserAccount(usedAuthEmail, adminPassword);
      } catch (authErr) {
        const authCode =
          typeof authErr === 'object' && authErr !== null && 'code' in authErr
            ? String((authErr as { code: unknown }).code)
            : '';
        if (authCode === 'auth/email-already-in-use') {
          usedAuthEmail = usernameToUniqueAliasEmail(cleanAdminUser);
          newAdminUid = await createSecondaryUserAccount(usedAuthEmail, adminPassword);
        } else {
          throw authErr;
        }
      }

      const batch = writeBatch(db);
      for (const orphanId of orphanUserIds) {
        batch.delete(doc(db, 'users', orphanId));
      }

      const features: StoreFeatures = {
        stok: featStok,
        absensi: featAbsensi,
      };

      batch.set(storeDocRef(finalSlug), {
        name: cleanName,
        slug: finalSlug,
        features,
        isActive: true,
        subscriptionPlan: subPlan,
        subscriptionExpiresAt: Timestamp.fromDate(endDate),
        adminUid: newAdminUid,
        adminUsername: cleanAdminUser,
        createdByUid: userProfile.uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      batch.set(
        doc(db, 'users', newAdminUid),
        {
          uid: newAdminUid,
          username: cleanAdminUser,
          email: usedAuthEmail,
          displayName: (adminDisplayName.trim() || `Admin ${cleanName}`).slice(0, 120),
          role: 'admin',
          storeId: finalSlug,
          isActive: true,
          activeDeviceId: '',
          activeDeviceLabel: '',
          activeSessionAt: null,
          activeSessions: [],
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        },
        { merge: true },
      );

      batch.set(doc(db, 'username_lookup', cleanAdminUser), {
        authEmail: usedAuthEmail,
        storeId: finalSlug,
        storeName: cleanName,
        role: 'admin',
        updatedAt: serverTimestamp(),
      });

      applyMetricsToBatch(batch, {
        writes: 3 + orphanUserIds.length,
        deletes: orphanUserIds.length,
      });
      await batch.commit();

      setCreateOpen(false);
      setFeedback({
        type: 'success',
        text: `Toko "${cleanName}" dan akun Admin Toko "${cleanAdminUser}" berhasil dibuat (aktif s/d ${formatDateShortID(endDate)}).`,
      });
      await loadStores();
    } catch (error) {
      setFeedback({
        type: 'error',
        text: error instanceof Error ? error.message : 'Gagal membuat toko baru.',
      });
    } finally {
      setCreating(false);
    }
  };

  const openEditModal = (store: StoreAccount) => {
    setEditingStore(store);
    setEditName(store.name);
    setEditFeatStok(store.features.stok);
    setEditFeatAbsensi(store.features.absensi);
    setEditIsActive(store.isActive);
    setEditPlan(store.subscriptionPlan || 'custom');
    const expDate = store.subscriptionExpiresAt?.toDate?.() || new Date();
    setEditCustomDate(toDateInputValue(expDate));
    setEditAdminDisplayName(
      (store.adminUid && adminUsersMap[store.adminUid]?.displayName) || '',
    );
    setFeedback(null);
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingStore) return;
    const cleanName = editName.trim().slice(0, 120);
    if (!cleanName) return;
    if (!editFeatStok && !editFeatAbsensi) {
      setFeedback({
        type: 'error',
        text: 'Minimal pilih 1 modul fitur aktif (Stok atau Absensi).',
      });
      return;
    }

    const endDate = computeSubscriptionEndDate(editPlan, editCustomDate);
    setSavingEdit(true);
    try {
      const batch = writeBatch(db);
      batch.update(storeDocRef(editingStore.id), {
        name: cleanName,
        features: { stok: editFeatStok, absensi: editFeatAbsensi },
        isActive: editIsActive,
        subscriptionPlan: editPlan,
        subscriptionExpiresAt: Timestamp.fromDate(endDate),
        updatedAt: serverTimestamp(),
      });

      if (editingStore.adminUid && adminUsersMap[editingStore.adminUid] && editAdminDisplayName.trim()) {
        batch.update(doc(db, 'users', editingStore.adminUid), {
          displayName: editAdminDisplayName.trim().slice(0, 120),
          updatedAt: serverTimestamp(),
        });
      }

      let editWrites = 2;
      if (cleanName !== editingStore.name) {
        const storeUsersSnap = await getDocs(
          query(collection(db, 'users'), where('storeId', '==', editingStore.id), limit(100)),
        );
        trackReads(Math.max(1, storeUsersSnap.docs.length));
        for (const uDoc of storeUsersSnap.docs) {
          const uData = uDoc.data() as UserAccount;
          if (uData.username && uData.username !== SUPERADMIN_USERNAME) {
            batch.set(doc(db, 'username_lookup', uData.username), {
              authEmail: uData.email,
              storeId: editingStore.id,
              storeName: cleanName,
              role: uData.role,
              updatedAt: serverTimestamp(),
            });
            editWrites += 1;
          }
        }
      }

      applyMetricsToBatch(batch, { writes: editWrites });
      await batch.commit();

      setEditingStore(null);
      setFeedback({
        type: 'success',
        text: `Pengaturan toko "${cleanName}" berhasil diperbarui.`,
      });
      await loadStores();
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `stores/${editingStore.id}`);
    } finally {
      setSavingEdit(false);
    }
  };

  const handleQuickExtend = async (store: StoreAccount, plan: '1_month' | '1_year') => {
    const currentExp = store.subscriptionExpiresAt?.toDate?.() || new Date();
    const base = currentExp.getTime() > Date.now() ? currentExp : new Date();
    const nextEnd = computeSubscriptionEndDate(plan, undefined, base);
    try {
      const batch = writeBatch(db);
      batch.update(storeDocRef(store.id), {
        isActive: true,
        subscriptionPlan: plan,
        subscriptionExpiresAt: Timestamp.fromDate(nextEnd),
        updatedAt: serverTimestamp(),
      });
      applyMetricsToBatch(batch, { writes: 1 });
      await batch.commit();
      setFeedback({
        type: 'success',
        text: `Langganan "${store.name}" diperpanjang hingga ${formatDateShortID(nextEnd)}.`,
      });
      await loadStores();
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `stores/${store.id}`);
    }
  };

  const handleToggleGracePeriod = async (store: StoreAccount) => {
    const nextActive = !store.isActive;
    try {
      const batch = writeBatch(db);
      batch.update(storeDocRef(store.id), {
        isActive: nextActive,
        updatedAt: serverTimestamp(),
      });
      applyMetricsToBatch(batch, { writes: 1 });
      await batch.commit();
      setFeedback({
        type: 'success',
        text: nextActive
          ? `Toko "${store.name}" diaktifkan kembali.`
          : `Toko "${store.name}" dimasukkan ke Masa Tenggang (seluruh user toko diblokir).`,
      });
      await loadStores();
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `stores/${store.id}`);
    }
  };

  const handleResetAdminDevice = async (store: StoreAccount) => {
    if (!store.adminUid) return;
    try {
      const batch = writeBatch(db);
      batch.update(doc(db, 'users', store.adminUid), {
        activeDeviceId: '',
        activeDeviceLabel: '',
        activeSessionAt: null,
        activeSessions: [],
        updatedAt: serverTimestamp(),
      });
      applyMetricsToBatch(batch, { writes: 1 });
      await batch.commit();
      setFeedback({
        type: 'success',
        text: `Kunci perangkat Admin Toko "${store.adminUsername || store.name}" direset. Admin bisa login dari gadget baru.`,
      });
      await loadStores();
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `users/${store.adminUid}`);
    }
  };

  const deleteSubcollectionDocs = async (colRef: CollectionReference<DocumentData>): Promise<number> => {
    let deletedTotal = 0;
    while (true) {
      const snap = await getDocs(query(colRef, limit(200)));
      trackReads(Math.max(1, snap.docs.length));
      if (snap.empty) break;

      const batch = writeBatch(db);
      for (const d of snap.docs) {
        batch.delete(d.ref);
      }
      applyMetricsToBatch(batch, {
        writes: snap.docs.length,
        deletes: snap.docs.length,
      });
      await batch.commit();
      deletedTotal += snap.docs.length;
      if (snap.docs.length < 200) break;
    }
    return deletedTotal;
  };

  const handleDeleteStore = async (store: StoreAccount) => {
    try {
      // 1. Delete all user accounts & username_lookup mappings belonging to this store
      const storeUsersSnap = await getDocs(
        query(collection(db, 'users'), where('storeId', '==', store.id), limit(100)),
      );
      trackReads(Math.max(1, storeUsersSnap.docs.length));

      const usernamesToRemove = new Set<string>();
      if (store.adminUsername) {
        usernamesToRemove.add(normalizeUsername(store.adminUsername));
      }
      for (const uDoc of storeUsersSnap.docs) {
        const uname = normalizeUsername((uDoc.data() as Partial<UserAccount>).username || '');
        if (uname) usernamesToRemove.add(uname);
      }

      // 2. Delete all subcollection data inside /stores/{store.id}
      const [delProd, delMov, delOrd, , , delAbs] = await Promise.all([
        deleteSubcollectionDocs(storeProductsCol(store.id)),
        deleteSubcollectionDocs(storeMovementsCol(store.id)),
        deleteSubcollectionDocs(storeSalesOrdersCol(store.id)),
        deleteSubcollectionDocs(storeDailySummariesCol(store.id)),
        deleteSubcollectionDocs(storeResellersCol(store.id)),
        deleteSubcollectionDocs(storeEmployeesCol(store.id)),
        deleteSubcollectionDocs(collection(db, 'stores', store.id, 'settings')),
        deleteSubcollectionDocs(storeAttendanceLogsCol(store.id)),
      ]);

      // 3. Delete user docs, username_lookup docs, and the store doc itself
      const batch = writeBatch(db);
      let opCount = 0;
      for (const uDoc of storeUsersSnap.docs) {
        batch.delete(uDoc.ref);
        opCount += 1;
      }
      for (const uname of usernamesToRemove) {
        if (uname && uname !== SUPERADMIN_USERNAME) {
          batch.delete(doc(db, 'username_lookup', uname));
          opCount += 1;
        }
      }
      batch.delete(storeDocRef(store.id));
      opCount += 1;

      applyMetricsToBatch(batch, { writes: opCount, deletes: opCount });
      await batch.commit();

      if (delProd + delMov + delOrd + delAbs > 0) {
        await calibrateStorageSummary().catch(() => undefined);
      }

      setConfirmDeleteId(null);
      setStores((prev) => prev.filter((s) => s.id !== store.id));
      setFeedback({
        type: 'success',
        text: `Toko "${store.name}", seluruh akun penggunanya, dan datanya di Firestore telah dihapus bersih. Username dapat digunakan kembali.`,
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, `stores/${store.id}`);
    }
  };

  const handleBackupStoreJson = async (
    store: StoreAccount,
    mode: StoreBackupMode = 'full_3months',
  ) => {
    if (!userProfile || backingUpStoreId || backingUpFull) return;
    setBackingUpStoreId(store.id);
    setBackupProgressText(
      mode === 'incremental'
        ? 'Memulai backup inkremental (data baru sejak backup terakhir)...'
        : 'Memulai pembacaan data toko (master + 3 bulan)...',
    );
    setFeedback(null);
    try {
      const { payload, fileName, localRecord, modeUsed } = await exportStoreBackup(
        store.id,
        userProfile.uid,
        (prog) => setBackupProgressText(prog.stage),
        { mode },
      );
      triggerJsonBackupDownload(payload, fileName);
      setLocalBackupMap((prev) => ({ ...prev, [store.id]: localRecord }));
      const txCount =
        payload.counts.stockMovements +
        payload.counts.salesOrders +
        payload.counts.attendanceLogs;
      setFeedback({
        type: 'success',
        text:
          modeUsed === 'incremental'
            ? `Backup Inkremental "${store.name}" berhasil diunduh (${fileName} · ${payload.counts.totalDocs} dok termasuk ${txCount} transaksi baru/diubah sejak backup terakhir).`
            : `Backup Penuh 3 Bulan "${store.name}" berhasil diunduh (${fileName} · ${payload.counts.totalDocs} dokumen: master + transaksi 3 bulan terakhir).`,
      });
    } catch (error) {
      setFeedback({
        type: 'error',
        text:
          error instanceof Error
            ? error.message
            : `Gagal mengunduh backup JSON untuk toko "${store.name}".`,
      });
    } finally {
      setBackingUpStoreId(null);
      setBackupProgressText('');
    }
  };

  const handleExportFullBackupJson = async () => {
    if (!userProfile || backingUpStoreId || backingUpFull) return;
    setBackingUpFull(true);
    setBackupProgressText('Memulai export Full Backup seluruh toko...');
    setFeedback(null);
    try {
      const { payload, fileName } = await exportFullDatabaseBackup(
        userProfile.uid,
        (prog) => setBackupProgressText(prog.stage),
      );
      triggerJsonBackupDownload(payload, fileName);
      setFeedback({
        type: 'success',
        text: `Full Backup JSON berhasil diunduh (${fileName} · ${payload.counts.stores} toko, ${payload.counts.totalSku} SKU, ${payload.counts.totalDocs} total dokumen).`,
      });
      await loadStores();
    } catch (error) {
      setFeedback({
        type: 'error',
        text:
          error instanceof Error
            ? error.message
            : 'Gagal mengunduh Full Backup database JSON.',
      });
    } finally {
      setBackingUpFull(false);
      setBackupProgressText('');
    }
  };

  const openRestoreModal = () => {
    setRestoreFileName('');
    setRestorePreview(null);
    setRestoreMode('all_stores');
    setRestoreTargetStoreId('');
    setRestoreParseError('');
    setRestoreProgress(null);
    setRestoreOpen(true);
  };

  const handleSelectRestoreFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    setRestoreFileName(file.name);
    setRestoreParseError('');
    setRestorePreview(null);

    try {
      const text = await file.text();
      const validated = parseAndValidateBackupFile(text);
      setRestorePreview(validated);
      if (validated.kind === 'single_store') {
        setRestoreMode('single_store');
        setRestoreTargetStoreId(validated.stores[0]?.storeId || '');
      } else {
        setRestoreMode('all_stores');
        setRestoreTargetStoreId(validated.stores[0]?.storeId || '');
      }
    } catch (err) {
      setRestoreParseError(
        err instanceof Error ? err.message : 'Gagal membaca file backup JSON.',
      );
    }
  };

  const handleExecuteRestore = async () => {
    if (!userProfile || !restorePreview || restoring) return;
    if (restoreMode === 'single_store' && !restoreTargetStoreId) {
      setRestoreParseError('Pilih toko yang ingin di-restore terlebih dahulu.');
      return;
    }
    setRestoring(true);
    setRestoreParseError('');
    setFeedback(null);
    try {
      const result = await restoreFromParsedBackup(
        {
          preview: restorePreview,
          mode: restoreMode,
          targetStoreId: restoreTargetStoreId,
          superAdminUid: userProfile.uid,
        },
        (prog) => setRestoreProgress(prog),
      );
      setRestoreOpen(false);
      setRestorePreview(null);
      setRestoreProgress(null);
      setFeedback({
        type: 'success',
        text:
          result.mode === 'single_store'
            ? `Restore 1 toko selesai! Toko "${result.storeName}" (${result.storeId}) dipulihkan sebanyak ${result.restoredDocs} dokumen dalam ${result.batchesCommitted} batch.`
            : `Restore seluruh backup selesai! ${result.restoredStoresCount} toko (${result.restoredDocs} dokumen) dipulihkan dalam ${result.batchesCommitted} batch.`,
      });
      await loadStores();
    } catch (err) {
      setRestoreParseError(
        err instanceof Error
          ? err.message
          : 'Gagal memulihkan database dari file backup.',
      );
    } finally {
      setRestoring(false);
    }
  };

  const nowMs = Date.now();
  const activeStoresCount = stores.filter(
    (s) => s.isActive && (s.subscriptionExpiresAt?.toMillis?.() ?? 0) > nowMs,
  ).length;
  const graceStoresCount = stores.length - activeStoresCount;

  return (
    <div className="space-y-6">
      {/* Summary Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <p className="text-xs font-medium text-slate-500">Total Toko Pelanggan</p>
          <p className="mt-2 text-2xl font-bold font-mono text-slate-900 tabular-nums">
            {stores.length}
          </p>
          <p className="mt-1 text-xs text-slate-500">Isolasi data per toko (bersih dari nol)</p>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <p className="text-xs font-medium text-slate-500">Langganan Aktif</p>
          <p className="mt-2 text-2xl font-bold font-mono text-emerald-700 tabular-nums">
            {activeStoresCount}
          </p>
          <p className="mt-1 text-xs text-slate-500">Operasional toko berjalan normal</p>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <p className="text-xs font-medium text-slate-500">Masa Tenggang / Nonaktif</p>
          <p className="mt-2 text-2xl font-bold font-mono text-rose-600 tabular-nums">
            {graceStoresCount}
          </p>
          <p className="mt-1 text-xs text-slate-500">Seluruh akses user toko diblokir otomatis</p>
        </div>
      </div>

      {/* Header & Action */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Kelola Toko Pelanggan, Paket Fitur &amp; Masa Langganan
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Atur nama toko, modul aktif (Stok Barang / Absensi Karyawan), akun Admin Toko, serta durasi langganan.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void loadStores()}
              disabled={loading}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
            <button
              type="button"
              disabled={backingUpFull || Boolean(backingUpStoreId)}
              onClick={() => void handleExportFullBackupJson()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-slate-800 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 disabled:opacity-50 cursor-pointer whitespace-nowrap"
            >
              {backingUpFull ? (
                <RefreshCw className="w-3.5 h-3.5 animate-spin text-orange-600" />
              ) : (
                <Download className="w-3.5 h-3.5 text-orange-600" />
              )}
              Export Full Backup (.json)
            </button>
            <button
              type="button"
              onClick={openRestoreModal}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-slate-800 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 cursor-pointer whitespace-nowrap"
            >
              <Upload className="w-3.5 h-3.5 text-orange-600" />
              Upload &amp; Restore (.json)
            </button>
            <button
              type="button"
              onClick={openCreateModal}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-semibold text-white bg-orange-600 rounded-lg hover:bg-orange-700 cursor-pointer whitespace-nowrap"
            >
              <Plus className="w-4 h-4" />
              Tambah Toko Baru
            </button>
          </div>
        </div>

        <p className="text-[11px] text-slate-600 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2 flex items-center gap-2">
          <CalendarClock className="w-3.5 h-3.5 text-orange-600 shrink-0" />
          <span>
            <strong>Pengingat Kuota Harian:</strong> Kuota harian Firestore di-reset setiap <strong>sekitar pukul 14.00–15.00 WIB</strong>, sehingga disarankan melakukan <em>Export Full Backup JSON</em> atau <em>Backup Inkremental</em> di luar jam sibuk operasional gudang.
          </span>
        </p>
      </div>

      {(backingUpStoreId || backingUpFull) && backupProgressText && (
        <div className="p-3 rounded-xl border border-slate-200 bg-white text-xs text-slate-700 flex items-center gap-2">
          <RefreshCw className="w-3.5 h-3.5 animate-spin text-orange-600 shrink-0" />
          <span>{backupProgressText}</span>
        </div>
      )}

      {feedback && (
        <div
          className={`p-4 rounded-xl border text-xs font-semibold flex items-center gap-2.5 ${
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

      {/* Stores Table */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        {loading ? (
          <div className="p-8 text-center text-sm text-slate-500">
            Memuat daftar toko pelanggan...
          </div>
        ) : stores.length === 0 ? (
          <div className="p-10 text-center space-y-3">
            <Building2 className="w-10 h-10 text-slate-400 mx-auto" />
            <div>
              <p className="text-sm font-semibold text-slate-900">
                Belum Ada Toko Pelanggan Terdaftar
              </p>
              <p className="text-xs text-slate-500 mt-1 max-w-md mx-auto">
                Tambahkan toko pertama Anda (misalnya <strong>Vpro19 product</strong>), pilih paket fitur Stok/Absensi, dan buat akun Admin Toko.
              </p>
            </div>
            <button
              type="button"
              onClick={openCreateModal}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-semibold text-white bg-orange-600 rounded-lg hover:bg-orange-700 cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              Buat Toko Pertama
            </button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-600">
                  <th className="py-3 px-4">Nama Toko &amp; ID</th>
                  <th className="py-3 px-4">Paket Fitur</th>
                  <th className="py-3 px-4">Admin Toko &amp; Perangkat</th>
                  <th className="py-3 px-4">Masa Aktif Langganan</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4 text-right">Aksi</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {stores.map((store) => {
                  const expMs = store.subscriptionExpiresAt?.toMillis?.() ?? 0;
                  const expDate = store.subscriptionExpiresAt?.toDate?.();
                  const isExpired = expMs <= nowMs;
                  const inGrace = !store.isActive || isExpired;
                  const daysLeft = Math.ceil((expMs - nowMs) / (1000 * 60 * 60 * 24));
                  const adminDoc = store.adminUid ? adminUsersMap[store.adminUid] : undefined;
                  const lastBackup = localBackupMap[store.id];
                  const todayKey = getLocalDateKey();
                  const backedUpToday = lastBackup?.dateKey === todayKey;

                  return (
                    <tr key={store.id} className="hover:bg-slate-50/70">
                      <td className="py-3.5 px-4">
                        <p className="font-semibold text-slate-900">{store.name}</p>
                        <p className="text-xs font-mono text-slate-500">{store.id}</p>
                        {lastBackup ? (
                          <p
                            className={`mt-0.5 text-[11px] font-mono tabular-nums ${
                              backedUpToday ? 'text-emerald-700' : 'text-slate-400'
                            }`}
                          >
                            {backedUpToday ? 'Backup hari ini' : `Backup ${lastBackup.dateKey}`}{' '}
                            ({lastBackup.lastMode === 'incremental' ? 'Inkremental' : 'Penuh'}) ·{' '}
                            {new Date(lastBackup.exportedAt).toLocaleTimeString('id-ID', {
                              hour: '2-digit',
                              minute: '2-digit',
                              timeZone: 'Asia/Jakarta',
                            })}{' '}
                            WIB
                          </p>
                        ) : (
                          <p className="mt-0.5 text-[11px] text-slate-400">
                            Belum pernah backup JSON
                          </p>
                        )}
                      </td>
                      <td className="py-3.5 px-4 text-xs">
                        <div className="flex flex-wrap gap-1.5">
                          <span
                            className={`px-2 py-0.5 rounded font-semibold ${
                              store.features.stok
                                ? 'bg-orange-50 text-orange-700 border border-orange-200'
                                : 'bg-slate-100 text-slate-400 line-through'
                            }`}
                          >
                            Stok Barang
                          </span>
                          <span
                            className={`px-2 py-0.5 rounded font-semibold ${
                              store.features.absensi
                                ? 'bg-slate-900 text-white'
                                : 'bg-slate-100 text-slate-400 line-through'
                            }`}
                          >
                            Absensi
                          </span>
                        </div>
                      </td>
                      <td className="py-3.5 px-4 text-xs">
                        <p className="font-mono font-semibold text-slate-900">
                          {store.adminUsername || adminDoc?.username || '—'}
                        </p>
                        {(() => {
                          const activeAdminSessions = pruneAndNormalizeAdminSessions(
                            adminDoc?.activeSessions,
                          );
                          if (activeAdminSessions.length > 0) {
                            return (
                              <div className="mt-1 flex items-center gap-1.5">
                                <span className="inline-flex items-center gap-1 text-[11px] text-emerald-700">
                                  <Smartphone className="w-3 h-3" />
                                  {activeAdminSessions.length}/3 perangkat aktif
                                </span>
                                <button
                                  type="button"
                                  onClick={() => void handleResetAdminDevice(store)}
                                  className="text-[11px] font-semibold text-orange-600 hover:underline cursor-pointer"
                                >
                                  Reset
                                </button>
                              </div>
                            );
                          }
                          return adminDoc?.activeDeviceId ? (
                            <div className="mt-1 flex items-center gap-1.5">
                              <span className="inline-flex items-center gap-1 text-[11px] text-emerald-700">
                                <Smartphone className="w-3 h-3" />
                                {adminDoc.activeDeviceLabel || 'Aktif di 1 gadget'}
                              </span>
                              <button
                                type="button"
                                onClick={() => void handleResetAdminDevice(store)}
                                className="text-[11px] font-semibold text-orange-600 hover:underline cursor-pointer"
                              >
                                Reset
                              </button>
                            </div>
                          ) : (
                            <p className="text-[11px] text-slate-400 mt-0.5">
                              Belum ada sesi aktif (0/3)
                            </p>
                          );
                        })()}
                      </td>
                      <td className="py-3.5 px-4 text-xs whitespace-nowrap">
                        <p className="font-mono font-semibold text-slate-900">
                          {expDate ? formatDateShortID(expDate) : '—'}
                        </p>
                        <div className="mt-1 flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => void handleQuickExtend(store, '1_month')}
                            className="px-2 py-0.5 text-[11px] font-medium bg-slate-100 hover:bg-slate-200 text-slate-700 rounded cursor-pointer"
                          >
                            +1 Bln
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleQuickExtend(store, '1_year')}
                            className="px-2 py-0.5 text-[11px] font-medium bg-slate-100 hover:bg-slate-200 text-slate-700 rounded cursor-pointer"
                          >
                            +1 Thn
                          </button>
                        </div>
                      </td>
                      <td className="py-3.5 px-4 text-xs whitespace-nowrap">
                        {inGrace ? (
                          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md font-semibold bg-rose-50 text-rose-700 border border-rose-200">
                            Masa Tenggang
                          </span>
                        ) : daysLeft <= 7 ? (
                          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md font-semibold bg-amber-50 text-amber-800 border border-amber-200">
                            Sisa {daysLeft} hari
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200">
                            Aktif ({daysLeft} hr)
                          </span>
                        )}
                      </td>
                      <td className="py-3.5 px-4 text-right whitespace-nowrap">
                        {confirmDeleteId === store.id ? (
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => void handleDeleteStore(store)}
                              className="px-2.5 py-1 text-xs font-medium text-white bg-red-600 rounded hover:bg-red-700 cursor-pointer"
                            >
                              Hapus
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(null)}
                              className="px-2.5 py-1 text-xs font-medium text-slate-600 bg-slate-100 rounded cursor-pointer"
                            >
                              Batal
                            </button>
                          </div>
                        ) : (
                          <div className="inline-flex items-center gap-1">
                            {lastBackup ? (
                              <>
                                <button
                                  type="button"
                                  onClick={() => void handleBackupStoreJson(store, 'incremental')}
                                  disabled={Boolean(backingUpStoreId) || backingUpFull}
                                  className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold border border-emerald-200 bg-emerald-50/70 rounded-lg hover:bg-emerald-100 text-emerald-800 disabled:opacity-50 cursor-pointer"
                                  title="Backup cepat: hanya transaksi baru/diubah sejak backup terakhir + master terbaru"
                                >
                                  {backingUpStoreId === store.id ? (
                                    <RefreshCw className="w-3.5 h-3.5 animate-spin text-emerald-700" />
                                  ) : (
                                    <Download className="w-3.5 h-3.5 text-emerald-700" />
                                  )}
                                  <span>Inkremental</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void handleBackupStoreJson(store, 'full_3months')}
                                  disabled={Boolean(backingUpStoreId) || backingUpFull}
                                  className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold border border-slate-200 rounded-lg hover:bg-slate-100 text-slate-700 disabled:opacity-50 cursor-pointer"
                                  title="Backup penuh 3 bulan terakhir (master + seluruh transaksi 3 bulan)"
                                >
                                  <span>Penuh 3 Bln</span>
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                onClick={() => void handleBackupStoreJson(store, 'full_3months')}
                                disabled={Boolean(backingUpStoreId) || backingUpFull}
                                className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold border border-slate-200 rounded-lg hover:bg-slate-100 text-slate-700 disabled:opacity-50 cursor-pointer"
                                title="Download backup JSON pertama toko ini (master + transaksi 3 bulan terakhir)"
                              >
                                {backingUpStoreId === store.id ? (
                                  <RefreshCw className="w-3.5 h-3.5 animate-spin text-orange-600" />
                                ) : (
                                  <Download className="w-3.5 h-3.5 text-orange-600" />
                                )}
                                <span>Backup Penuh</span>
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => setManagingUsersStore(store)}
                              className="p-2 text-slate-500 hover:text-slate-900 rounded-lg hover:bg-slate-100 cursor-pointer"
                              title="Kelola akun staff & absensi toko"
                            >
                              <Users className="w-4 h-4" />
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleToggleGracePeriod(store)}
                              className="px-2.5 py-1 text-[11px] font-semibold border border-slate-200 rounded-lg hover:bg-slate-100 text-slate-700 cursor-pointer"
                              title={store.isActive ? 'Bekukan ke Masa Tenggang' : 'Aktifkan Toko'}
                            >
                              {store.isActive ? 'Nonaktifkan' : 'Aktifkan'}
                            </button>
                            <button
                              type="button"
                              onClick={() => openEditModal(store)}
                              className="p-2 text-slate-500 hover:text-slate-900 rounded-lg hover:bg-slate-100 cursor-pointer"
                              title="Edit toko & langganan"
                            >
                              <Edit2 className="w-4 h-4" />
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(store.id)}
                              className="p-2 text-slate-400 hover:text-red-600 rounded-lg hover:bg-red-50 cursor-pointer"
                              title="Hapus toko"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Create Store Modal */}
      {createOpen && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4 overflow-y-auto"
          role="dialog"
          aria-modal="true"
        >
          <div className="bg-white border border-slate-200 rounded-xl max-w-xl w-full my-8 overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
              <div>
                <h3 className="text-base font-semibold text-slate-900">
                  Tambah Toko Pelanggan Baru
                </h3>
                <p className="text-xs text-slate-500">
                  Data stok &amp; absensi toko baru otomatis dimulai bersih dari nol.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setCreateOpen(false)}
                className="p-1.5 text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form
              onSubmit={(e) => void handleCreateStore(e)}
              className="p-5 space-y-5 max-h-[82vh] overflow-y-auto"
            >
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-xs font-semibold text-slate-700">
                    Nama Toko Pelanggan
                  </label>
                  {!storeName && (
                    <button
                      type="button"
                      onClick={() => {
                        setStoreName('Vpro19 product');
                        setAdminUsername('vpro19');
                        setAdminDisplayName('Admin Vpro19 product');
                      }}
                      className="text-[11px] font-semibold text-orange-600 hover:underline cursor-pointer"
                    >
                      Isi Contoh: Vpro19 product
                    </button>
                  )}
                </div>
                <input
                  type="text"
                  required
                  value={storeName}
                  onChange={(e) => setStoreName(e.target.value)}
                  placeholder="Contoh: Vpro19 product"
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
                />
                {storeName.trim() && (
                  <p className="text-[11px] font-mono text-slate-500 mt-1">
                    ID Database Toko: stores/{slugifyStoreId(storeName)}
                  </p>
                )}
              </div>

              {/* Feature Packages */}
              <div className="pt-3 border-t border-slate-200 space-y-2.5">
                <p className="text-xs font-semibold text-slate-800">
                  Paket Fitur yang Ditampilkan ke Toko Ini
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="flex items-start gap-2.5 p-3 border border-slate-200 rounded-lg cursor-pointer hover:bg-slate-50">
                    <input
                      type="checkbox"
                      checked={featStok}
                      onChange={(e) => setFeatStok(e.target.checked)}
                      className="accent-orange-600 w-4 h-4 mt-0.5"
                    />
                    <div>
                      <p className="text-xs font-semibold text-slate-900">
                        1. Fitur Stok Barang
                      </p>
                      <p className="text-[11px] text-slate-500">
                        Dashboard, Master Barang, Barcode 1D, Scan Packing Resi, Laporan.
                      </p>
                    </div>
                  </label>

                  <label className="flex items-start gap-2.5 p-3 border border-slate-200 rounded-lg cursor-pointer hover:bg-slate-50">
                    <input
                      type="checkbox"
                      checked={featAbsensi}
                      onChange={(e) => setFeatAbsensi(e.target.checked)}
                      className="accent-orange-600 w-4 h-4 mt-0.5"
                    />
                    <div>
                      <p className="text-xs font-semibold text-slate-900">
                        2. Fitur Absensi Karyawan
                      </p>
                      <p className="text-[11px] text-slate-500">
                        Kartu QR Karyawan, Presensi &amp; Lembur, Kiosk Scanner.
                      </p>
                    </div>
                  </label>
                </div>
              </div>

              {/* Subscription Duration */}
              <div className="pt-3 border-t border-slate-200 space-y-3">
                <p className="text-xs font-semibold text-slate-800 flex items-center gap-1.5">
                  <CalendarClock className="w-4 h-4 text-orange-600" />
                  Durasi Langganan Toko
                </p>
                <div className="grid grid-cols-3 gap-2">
                  {[
                    { id: '1_month' as SubscriptionPlan, label: '1 Bulan' },
                    { id: '1_year' as SubscriptionPlan, label: '1 Tahun' },
                    { id: 'custom' as SubscriptionPlan, label: 'Tanggal Manual' },
                  ].map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => handlePlanChangeCreate(opt.id)}
                      className={`py-2 px-3 text-xs font-semibold rounded-lg border cursor-pointer ${
                        subPlan === opt.id
                          ? 'bg-orange-50 border-orange-500 text-orange-700'
                          : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-slate-500 mb-1">
                    Berlaku Sampai Dengan
                  </label>
                  <input
                    type="date"
                    required
                    value={customDate}
                    onChange={(e) => {
                      setSubPlan('custom');
                      setCustomDate(e.target.value);
                    }}
                    className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg"
                  />
                </div>
              </div>

              {/* Store Admin Credentials */}
              <div className="pt-3 border-t border-slate-200 space-y-3">
                <div>
                  <p className="text-xs font-semibold text-slate-800">
                    Akun Admin Toko (Login Pertama Pemilik Toko)
                  </p>
                  <p className="text-[11px] text-slate-500">
                    Admin toko nantinya dapat membuat akun Staff Gudang &amp; User Absensi secara mandiri.
                  </p>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <input
                    type="text"
                    required
                    value={adminUsername}
                    onChange={(e) => setAdminUsername(e.target.value)}
                    placeholder="Username Admin"
                    className="px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg"
                  />
                  <input
                    type="text"
                    value={adminDisplayName}
                    onChange={(e) => setAdminDisplayName(e.target.value)}
                    placeholder="Nama Pemilik / Admin"
                    className="px-3 py-2 text-sm border border-slate-300 rounded-lg"
                  />
                  <input
                    type="password"
                    required
                    minLength={6}
                    value={adminPassword}
                    onChange={(e) => setAdminPassword(e.target.value)}
                    placeholder="Password (min. 6)"
                    className="px-3 py-2 text-sm border border-slate-300 rounded-lg"
                  />
                </div>
              </div>

              {feedback?.type === 'error' && (
                <p className="text-xs font-semibold text-red-600">{feedback.text}</p>
              )}

              <div className="pt-2 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setCreateOpen(false)}
                  className="px-4 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-300 rounded-lg cursor-pointer"
                >
                  Batal
                </button>
                <button
                  type="submit"
                  disabled={creating}
                  className="px-5 py-2 text-sm font-semibold text-white bg-orange-600 rounded-lg hover:bg-orange-700 disabled:opacity-60 cursor-pointer"
                >
                  {creating ? 'Membuat Toko...' : 'Buat Toko & Admin'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Edit Store Modal */}
      {editingStore && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4 overflow-y-auto"
          role="dialog"
          aria-modal="true"
        >
          <div className="bg-white border border-slate-200 rounded-xl max-w-lg w-full my-8 overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900">
                Edit Toko: {editingStore.name}
              </h3>
              <button
                type="button"
                onClick={() => setEditingStore(null)}
                className="p-1.5 text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={(e) => void handleSaveEdit(e)} className="p-5 space-y-4">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Nama Toko
                </label>
                <input
                  type="text"
                  required
                  value={editName}
                  onChange={(e) => setEditName(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
                />
              </div>

              {editingStore.adminUid && (
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Nama Tampilan Admin Toko ({editingStore.adminUsername})
                  </label>
                  <input
                    type="text"
                    value={editAdminDisplayName}
                    onChange={(e) => setEditAdminDisplayName(e.target.value)}
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
                  />
                </div>
              )}

              <div className="space-y-2">
                <p className="text-xs font-semibold text-slate-700">Paket Fitur Aktif</p>
                <div className="flex flex-wrap gap-4">
                  <label className="flex items-center gap-2 text-sm text-slate-800 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={editFeatStok}
                      onChange={(e) => setEditFeatStok(e.target.checked)}
                      className="accent-orange-600 w-4 h-4"
                    />
                    Fitur Stok Barang
                  </label>
                  <label className="flex items-center gap-2 text-sm text-slate-800 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={editFeatAbsensi}
                      onChange={(e) => setEditFeatAbsensi(e.target.checked)}
                      className="accent-orange-600 w-4 h-4"
                    />
                    Fitur Absensi Karyawan
                  </label>
                </div>
              </div>

              <div className="space-y-2 pt-2 border-t border-slate-100">
                <p className="text-xs font-semibold text-slate-700">Atur Masa Aktif Langganan</p>
                <div className="grid grid-cols-3 gap-2">
                  {[
                    { id: '1_month' as SubscriptionPlan, label: '1 Bulan' },
                    { id: '1_year' as SubscriptionPlan, label: '1 Tahun' },
                    { id: 'custom' as SubscriptionPlan, label: 'Manual' },
                  ].map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => {
                        setEditPlan(opt.id);
                        if (opt.id !== 'custom') {
                          setEditCustomDate(
                            toDateInputValue(computeSubscriptionEndDate(opt.id)),
                          );
                        }
                      }}
                      className={`py-2 px-3 text-xs font-semibold rounded-lg border cursor-pointer ${
                        editPlan === opt.id
                          ? 'bg-orange-50 border-orange-500 text-orange-700'
                          : 'bg-white border-slate-200 text-slate-700'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
                <input
                  type="date"
                  required
                  value={editCustomDate}
                  onChange={(e) => {
                    setEditPlan('custom');
                    setEditCustomDate(e.target.value);
                  }}
                  className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg"
                />
              </div>

              <label className="flex items-center gap-2 text-sm text-slate-800 cursor-pointer pt-1">
                <input
                  type="checkbox"
                  checked={editIsActive}
                  onChange={(e) => setEditIsActive(e.target.checked)}
                  className="accent-orange-600 w-4 h-4"
                />
                Toko Aktif (hapus centang untuk memblokir ke Masa Tenggang)
              </label>

              <div className="pt-2 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setEditingStore(null)}
                  className="px-4 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-300 rounded-lg cursor-pointer"
                >
                  Batal
                </button>
                <button
                  type="submit"
                  disabled={savingEdit}
                  className="px-5 py-2 text-sm font-semibold text-white bg-orange-600 rounded-lg hover:bg-orange-700 disabled:opacity-60 cursor-pointer"
                >
                  {savingEdit ? 'Menyimpan...' : 'Simpan Perubahan'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Manage Store Users Drawer Modal */}
      {managingUsersStore && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4 overflow-y-auto"
          role="dialog"
          aria-modal="true"
        >
          <div className="bg-slate-50 border border-slate-200 rounded-xl max-w-5xl w-full my-6 overflow-hidden">
            <div className="px-5 py-4 bg-white border-b border-slate-200 flex items-center justify-between">
              <div>
                <h3 className="text-base font-semibold text-slate-900">
                  Manajemen Akun Toko: {managingUsersStore.name}
                </h3>
                <p className="text-xs text-slate-500">
                  Kelola akun Admin Toko, Staff Gudang, User Absensi, dan reset kunci 1 perangkat.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setManagingUsersStore(null)}
                className="p-1.5 text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="p-5 max-h-[82vh] overflow-y-auto">
              <UsersManagementView
                storeIdOverride={managingUsersStore.id}
                storeNameOverride={managingUsersStore.name}
                storeFeaturesOverride={managingUsersStore.features}
              />
            </div>
          </div>
        </div>
      )}
      {/* Restore JSON Modal (Single Store or Full Database) */}
      {restoreOpen && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4 overflow-y-auto"
          role="dialog"
          aria-modal="true"
        >
          <div className="bg-white border border-slate-200 rounded-xl max-w-2xl w-full my-8 overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
              <div>
                <h3 className="text-base font-semibold text-slate-900">
                  Upload &amp; Restore Backup Database (.json)
                </h3>
                <p className="text-xs text-slate-500">
                  Mendukung file Full Backup semua toko atau backup 1 toko. Penulisan dieksekusi per 450 dokumen/batch dengan konversi Timestamp otomatis.
                </p>
              </div>
              <button
                type="button"
                disabled={restoring}
                onClick={() => setRestoreOpen(false)}
                className="p-1.5 text-slate-400 hover:text-slate-700 disabled:opacity-40 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-5 space-y-4 max-h-[82vh] overflow-y-auto">
              <label className="block border border-dashed border-slate-300 rounded-xl p-5 text-center hover:border-orange-500 hover:bg-orange-50/30 transition-colors cursor-pointer">
                <input
                  type="file"
                  accept=".json,application/json"
                  disabled={restoring}
                  onChange={(e) => void handleSelectRestoreFile(e)}
                  className="hidden"
                />
                <FileJson className="w-8 h-8 text-orange-600 mx-auto" />
                <p className="mt-2 text-sm font-semibold text-slate-900">
                  {restoreFileName ? restoreFileName : 'Pilih File Backup (.json)'}
                </p>
                <p className="mt-0.5 text-xs text-slate-500">
                  Format: gudangin-backup-YYYY-MM-DD.json atau gudangin-backup-[id-toko]-[tanggal].json
                </p>
              </label>

              {restoreParseError && (
                <div className="p-3.5 rounded-lg border border-red-200 bg-red-50 text-xs font-semibold text-red-800 flex items-start gap-2">
                  <ShieldAlert className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                  <span>{restoreParseError}</span>
                </div>
              )}

              {restorePreview && (
                <div className="space-y-4">
                  {/* Preview Isi Backup */}
                  <div className="border border-slate-200 rounded-xl divide-y divide-slate-100 text-xs">
                    <div className="p-3.5 flex flex-wrap items-center justify-between gap-2 bg-slate-50">
                      <div>
                        <p className="text-sm font-semibold text-slate-900">
                          {restorePreview.kind === 'full_database'
                            ? `Preview Full Backup (${restorePreview.stores.length} Toko)`
                            : restorePreview.isIncremental
                              ? `Preview Backup Inkremental: ${restorePreview.stores[0]?.storeName || ''}`
                              : `Preview Backup Toko: ${restorePreview.stores[0]?.storeName || ''}`}
                        </p>
                        <p className="font-mono text-slate-500">
                          Tanggal Backup: {new Date(restorePreview.exportedAt).toLocaleString('id-ID')}
                          {restorePreview.sinceExportedAt
                            ? ` · Sejak ${new Date(restorePreview.sinceExportedAt).toLocaleString('id-ID')}`
                            : ''}
                        </p>
                      </div>
                      <div className="text-right font-mono tabular-nums">
                        <p className="font-semibold text-slate-900">
                          {restorePreview.totalSku.toLocaleString('id-ID')} SKU ·{' '}
                          {restorePreview.totalTransactions.toLocaleString('id-ID')} Transaksi
                        </p>
                        <p className="text-slate-500">
                          Total {restorePreview.totalDocs.toLocaleString('id-ID')} dokumen
                        </p>
                      </div>
                    </div>

                    {/* Store List Preview */}
                    <div className="p-3.5 space-y-2">
                      <p className="text-[11px] font-semibold text-slate-600">
                        Daftar Toko dalam File Backup:
                      </p>
                      <div className="max-h-36 overflow-y-auto border border-slate-200 rounded-lg divide-y divide-slate-100">
                        {restorePreview.stores.map((st) => (
                          <div
                            key={st.storeId}
                            className="px-3 py-2 flex items-center justify-between gap-2 bg-white"
                          >
                            <div className="min-w-0">
                              <p className="font-semibold text-slate-900 truncate">
                                {st.storeName}
                              </p>
                              <p className="text-[11px] font-mono text-slate-500">{st.storeId}</p>
                            </div>
                            <div className="text-right font-mono text-[11px] text-slate-700 tabular-nums shrink-0">
                              <p>
                                {st.skuCount} SKU · {st.transactionsCount} trx
                              </p>
                              <p className="text-slate-400">{st.totalDocs} dok</p>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>

                    {/* Mode Restore Selector */}
                    {restorePreview.kind === 'full_database' && (
                      <div className="p-3.5 space-y-3 bg-slate-50/60">
                        <p className="text-xs font-semibold text-slate-800">
                          Pilih Mode Restore
                        </p>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          <button
                            type="button"
                            disabled={restoring}
                            onClick={() => setRestoreMode('all_stores')}
                            className={`p-3 rounded-lg border text-left transition-colors cursor-pointer ${
                              restoreMode === 'all_stores'
                                ? 'bg-orange-50 border-orange-500 text-orange-900'
                                : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                            }`}
                          >
                            <p className="font-semibold">Restore Semua Toko</p>
                            <p className="text-[11px] opacity-80 mt-0.5">
                              Pulihkan seluruh {restorePreview.stores.length} toko dari file backup ini.
                            </p>
                          </button>

                          <button
                            type="button"
                            disabled={restoring}
                            onClick={() => setRestoreMode('single_store')}
                            className={`p-3 rounded-lg border text-left transition-colors cursor-pointer ${
                              restoreMode === 'single_store'
                                ? 'bg-orange-50 border-orange-500 text-orange-900'
                                : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                            }`}
                          >
                            <p className="font-semibold">Restore 1 Toko Tertentu</p>
                            <p className="text-[11px] opacity-80 mt-0.5">
                              Tanpa mengganggu data toko lain yang sedang berjalan.
                            </p>
                          </button>
                        </div>

                        {restoreMode === 'single_store' && (
                          <div>
                            <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                              Pilih Toko yang Akan Dipulihkan
                            </label>
                            <select
                              value={restoreTargetStoreId}
                              onChange={(e) => setRestoreTargetStoreId(e.target.value)}
                              className="w-full px-3 py-2 text-xs font-medium bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
                            >
                              {restorePreview.stores.map((st) => (
                                <option key={st.storeId} value={st.storeId}>
                                  {st.storeName} ({st.storeId}) — {st.skuCount} SKU, {st.transactionsCount} transaksi
                                </option>
                              ))}
                            </select>
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="p-3 rounded-lg bg-slate-50 border border-slate-200 text-[11px] text-slate-600 leading-relaxed">
                    <strong>Catatan Restore Aman:</strong> Dokumen dengan ID sama ditimpa ke versi backup dan dokumen yang hilang dibuat ulang otomatis. Akun Firebase Authentication proyek ini tetap bisa langsung login kembali.
                  </div>
                </div>
              )}

              {restoring && restoreProgress && (
                <div className="p-3.5 rounded-lg border border-orange-200 bg-orange-50/50 space-y-2">
                  <div className="flex items-center justify-between text-xs font-semibold text-slate-800">
                    <span className="flex items-center gap-1.5">
                      <RefreshCw className="w-3.5 h-3.5 animate-spin text-orange-600" />
                      {restoreProgress.stage}
                    </span>
                    <span className="font-mono tabular-nums">
                      {restoreProgress.completedDocs ?? 0}/{restoreProgress.totalDocs ?? 0}
                    </span>
                  </div>
                  <progress
                    value={restoreProgress.completedDocs ?? 0}
                    max={Math.max(1, restoreProgress.totalDocs ?? 1)}
                    className="w-full h-2 rounded-full overflow-hidden accent-orange-600"
                  />
                </div>
              )}

              <div className="pt-2 flex justify-end gap-2">
                <button
                  type="button"
                  disabled={restoring}
                  onClick={() => setRestoreOpen(false)}
                  className="px-4 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-300 rounded-lg disabled:opacity-50 cursor-pointer"
                >
                  Batal
                </button>
                <button
                  type="button"
                  disabled={!restorePreview || restoring}
                  onClick={() => void handleExecuteRestore()}
                  className="px-5 py-2 text-sm font-semibold text-white bg-orange-600 rounded-lg hover:bg-orange-700 disabled:opacity-50 cursor-pointer"
                >
                  {restoring ? 'Memulihkan Database...' : 'Mulai Pulihkan Data'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
