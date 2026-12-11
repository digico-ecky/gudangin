import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  collection,
  db,
  doc,
  getDoc,
  getDocs,
  handleFirestoreError,
  limit,
  query,
  serverTimestamp,
  where,
  writeBatch,
} from '../lib/db';
import {
  auth,
  createSecondaryUserAccount,
  updatePassword,
} from '../lib/mysqlAuth';
import {
  Edit2,
  RefreshCw,
  RotateCcw,
  Shield,
  Smartphone,
  Trash2,
  UserPlus,
  X,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { pruneAndNormalizeAdminSessions } from '../lib/deviceSession';
import { applyMetricsToBatch, trackReads } from '../lib/quotaTracker';
import { storeDocRef } from '../lib/storeRefs';
import {
  normalizeUsername,
  PLATFORM_STORE_ID,
  SUPERADMIN_USERNAME,
  usernameToEmail,
  usernameToUniqueAliasEmail,
} from '../lib/utils';
import {
  OperationType,
  type StoreFeatures,
  type UserAccount,
  type UserRole,
} from '../types';

const ROLE_LABELS: Record<UserRole, string> = {
  admin: 'Admin Toko (Akses Penuh Toko)',
  staff: 'Staff Gudang (Scan Masuk & Keluar)',
  attendance: 'Absensi (1 Menu Kiosk Scanner)',
};

interface UsersManagementViewProps {
  storeIdOverride?: string;
  storeNameOverride?: string;
  storeFeaturesOverride?: StoreFeatures;
}

export function UsersManagementView({
  storeIdOverride,
  storeNameOverride,
  storeFeaturesOverride,
}: UsersManagementViewProps) {
  const { userProfile, storeProfile, isSuperAdmin } = useAuth();
  const targetStoreId = storeIdOverride || userProfile?.storeId || '';
  const effectiveStoreName = (storeNameOverride || storeProfile?.name || '').trim().slice(0, 120);
  const effectiveFeatures: StoreFeatures = useMemo(
    () =>
      storeFeaturesOverride ||
      storeProfile?.features || { stok: true, absensi: true },
    [storeFeaturesOverride, storeProfile?.features],
  );

  const allowedCreateRoles = useMemo<UserRole[]>(() => {
    const roles: UserRole[] = [];
    if (effectiveFeatures.stok) roles.push('staff');
    if (effectiveFeatures.absensi) roles.push('attendance');
    if (isSuperAdmin) roles.push('admin');
    return roles.length > 0 ? roles : ['staff'];
  }, [effectiveFeatures.stok, effectiveFeatures.absensi, isSuperAdmin]);

  const [users, setUsers] = useState<UserAccount[]>([]);
  const [loading, setLoading] = useState(true);

  // Create User Form
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<UserRole>(allowedCreateRoles[0]);
  const [creating, setCreating] = useState(false);
  const [feedback, setFeedback] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  // Edit User Modal
  const [editingUser, setEditingUser] = useState<UserAccount | null>(null);
  const [editDisplayName, setEditDisplayName] = useState('');
  const [editUsername, setEditUsername] = useState('');
  const [editRole, setEditRole] = useState<UserRole>('staff');
  const [editIsActive, setEditIsActive] = useState(true);
  const [editNewPassword, setEditNewPassword] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);

  // Delete inline confirmation
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  useEffect(() => {
    if (!allowedCreateRoles.includes(role)) {
      setRole(allowedCreateRoles[0]);
    }
  }, [allowedCreateRoles, role]);

  const loadUsers = useCallback(async () => {
    if (!targetStoreId || targetStoreId === PLATFORM_STORE_ID) {
      setUsers([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const snap = await getDocs(
        query(
          collection(db, 'users'),
          where('storeId', '==', targetStoreId),
          limit(100),
        ),
      );
      trackReads(Math.max(1, snap.docs.length));
      setUsers(snap.docs.map((d) => ({ id: d.id, ...d.data() }) as UserAccount));
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, 'users');
    } finally {
      setLoading(false);
    }
  }, [targetStoreId]);

  useEffect(() => {
    void loadUsers();
  }, [loadUsers]);

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!userProfile || !targetStoreId || targetStoreId === PLATFORM_STORE_ID) return;

    const cleanUsername = normalizeUsername(username);
    if (cleanUsername.length < 2 || cleanUsername === SUPERADMIN_USERNAME) {
      setFeedback({
        type: 'error',
        text: 'Username minimal 2 karakter (huruf kecil, angka, titik, atau strip) dan tidak boleh "admin".',
      });
      return;
    }
    if (password.length < 6) {
      setFeedback({
        type: 'error',
        text: 'Password minimal 6 karakter.',
      });
      return;
    }
    if (users.some((u) => u.username === cleanUsername)) {
      setFeedback({
        type: 'error',
        text: `Username "${cleanUsername}" sudah digunakan di toko ini.`,
      });
      return;
    }

    setCreating(true);
    setFeedback(null);

    try {
      // Ensure username is not actively claimed in username_lookup by an active store/user
      const lookupSnap = await getDoc(doc(db, 'username_lookup', cleanUsername));
      trackReads(1);
      if (lookupSnap.exists()) {
        const lookupData = lookupSnap.data() as { storeId?: string };
        let stillActive = true;
        if (lookupData.storeId) {
          try {
            const ownerStoreSnap = await getDoc(storeDocRef(lookupData.storeId));
            trackReads(1);
            stillActive = ownerStoreSnap.exists();
          } catch {
            stillActive = true;
          }
        }
        if (stillActive) {
          setFeedback({
            type: 'error',
            text: `Username "${cleanUsername}" sudah dipakai oleh akun aktif lain. Gunakan username unik.`,
          });
          setCreating(false);
          return;
        }
      }

      let usedAuthEmail = usernameToEmail(cleanUsername);
      let newUid: string;
      try {
        newUid = await createSecondaryUserAccount(usedAuthEmail, password);
      } catch (authErr) {
        const authCode =
          typeof authErr === 'object' && authErr !== null && 'code' in authErr
            ? String((authErr as { code: unknown }).code)
            : '';
        if (authCode === 'auth/email-already-in-use') {
          usedAuthEmail = usernameToUniqueAliasEmail(cleanUsername);
          newUid = await createSecondaryUserAccount(usedAuthEmail, password);
        } else {
          throw authErr;
        }
      }

      const batch = writeBatch(db);
      batch.set(
        doc(db, 'users', newUid),
        {
          uid: newUid,
          username: cleanUsername,
          email: usedAuthEmail,
          displayName: (displayName.trim() || cleanUsername).slice(0, 120),
          role,
          storeId: targetStoreId,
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
      batch.set(doc(db, 'username_lookup', cleanUsername), {
        authEmail: usedAuthEmail,
        storeId: targetStoreId,
        ...(effectiveStoreName ? { storeName: effectiveStoreName } : {}),
        role,
        updatedAt: serverTimestamp(),
      });
      applyMetricsToBatch(batch, { writes: 2 });
      await batch.commit();

      setUsername('');
      setDisplayName('');
      setPassword('');
      setFeedback({
        type: 'success',
        text: `User "${cleanUsername}" (${ROLE_LABELS[role]}) berhasil dibuat dan terkunci 1 gadget saat login.`,
      });
      await loadUsers();
    } catch (error) {
      const code =
        typeof error === 'object' && error !== null && 'code' in error
          ? String((error as { code: unknown }).code)
          : '';
      if (code === 'auth/weak-password') {
        setFeedback({
          type: 'error',
          text: 'Password terlalu lemah (minimal 6 karakter).',
        });
      } else {
        setFeedback({
          type: 'error',
          text:
            error instanceof Error
              ? error.message
              : 'Gagal membuat akun user baru.',
        });
      }
    } finally {
      setCreating(false);
    }
  };

  const openEditModal = (u: UserAccount) => {
    setEditingUser(u);
    setEditDisplayName(u.displayName);
    setEditUsername(u.username);
    setEditRole(u.role);
    setEditIsActive(u.isActive);
    setEditNewPassword('');
    setFeedback(null);
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingUser || !userProfile) return;

    const cleanUsername = normalizeUsername(editUsername);
    if (cleanUsername.length < 2 || (cleanUsername === SUPERADMIN_USERNAME && !isSuperAdmin)) {
      setFeedback({ type: 'error', text: 'Username minimal 2 karakter.' });
      return;
    }

    const isSelf = editingUser.uid === userProfile.uid;
    setSavingEdit(true);
    setFeedback(null);

    try {
      if (isSelf && editNewPassword.trim().length > 0) {
        if (editNewPassword.trim().length < 6) {
          setFeedback({ type: 'error', text: 'Password baru minimal 6 karakter.' });
          setSavingEdit(false);
          return;
        }
        if (auth.currentUser) {
          await updatePassword(auth.currentUser, editNewPassword.trim());
        }
      }

      const usernameChanged = cleanUsername !== editingUser.username;
      if (usernameChanged) {
        if (users.some((u) => u.id !== editingUser.id && u.username === cleanUsername)) {
          setFeedback({ type: 'error', text: `Username "${cleanUsername}" sudah dipakai di toko ini.` });
          setSavingEdit(false);
          return;
        }
        const lookupSnap = await getDoc(doc(db, 'username_lookup', cleanUsername));
        trackReads(1);
        if (lookupSnap.exists()) {
          setFeedback({ type: 'error', text: `Username "${cleanUsername}" sudah digunakan oleh akun lain.` });
          setSavingEdit(false);
          return;
        }
      }

      const effectiveRole =
        isSelf || (!isSuperAdmin && editingUser.role === 'admin') ? editingUser.role : editRole;

      const batch = writeBatch(db);
      batch.update(doc(db, 'users', editingUser.id), {
        username: cleanUsername,
        displayName: (editDisplayName.trim() || cleanUsername).slice(0, 120),
        role: effectiveRole,
        isActive: isSelf ? true : editIsActive,
        updatedAt: serverTimestamp(),
      });

      let writesCount = 1;
      let deletesCount = 0;
      if (usernameChanged) {
        if (editingUser.username && editingUser.username !== SUPERADMIN_USERNAME) {
          batch.delete(doc(db, 'username_lookup', editingUser.username));
          writesCount += 1;
          deletesCount += 1;
        }
        batch.set(doc(db, 'username_lookup', cleanUsername), {
          authEmail: editingUser.email,
          storeId: editingUser.storeId || targetStoreId,
          ...(effectiveStoreName ? { storeName: effectiveStoreName } : {}),
          role: effectiveRole,
          updatedAt: serverTimestamp(),
        });
        writesCount += 1;
      } else if (
        cleanUsername !== SUPERADMIN_USERNAME &&
        effectiveRole !== editingUser.role
      ) {
        batch.set(doc(db, 'username_lookup', cleanUsername), {
          authEmail: editingUser.email,
          storeId: editingUser.storeId || targetStoreId,
          ...(effectiveStoreName ? { storeName: effectiveStoreName } : {}),
          role: effectiveRole,
          updatedAt: serverTimestamp(),
        });
        writesCount += 1;
      }

      applyMetricsToBatch(batch, { writes: writesCount, deletes: deletesCount });
      await batch.commit();

      setEditingUser(null);
      setFeedback({
        type: 'success',
        text: `Data user "${cleanUsername}" berhasil diperbarui.`,
      });
      await loadUsers();
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `users/${editingUser.id}`);
    } finally {
      setSavingEdit(false);
    }
  };

  const handleResetDevice = async (u: UserAccount) => {
    try {
      const batch = writeBatch(db);
      batch.update(doc(db, 'users', u.id), {
        activeDeviceId: '',
        activeDeviceLabel: '',
        activeSessionAt: null,
        ...(u.role === 'admin' ? { activeSessions: [] } : {}),
        updatedAt: serverTimestamp(),
      });
      applyMetricsToBatch(batch, { writes: 1 });
      await batch.commit();

      setFeedback({
        type: 'success',
        text: `Kunci perangkat "${u.username}" direset. Akun dapat masuk dari gadget baru.`,
      });
      await loadUsers();
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `users/${u.id}`);
    }
  };

  const handleDeleteUser = async (u: UserAccount) => {
    if (u.uid === userProfile?.uid) return;
    try {
      const batch = writeBatch(db);
      batch.delete(doc(db, 'users', u.id));
      let deletesCount = 1;
      let writesCount = 1;
      if (u.username && u.username !== SUPERADMIN_USERNAME) {
        batch.delete(doc(db, 'username_lookup', u.username));
        deletesCount += 1;
        writesCount += 1;
      }
      applyMetricsToBatch(batch, { writes: writesCount, deletes: deletesCount });
      await batch.commit();

      setConfirmDeleteId(null);
      setUsers((prev) => prev.filter((item) => item.id !== u.id));
      setFeedback({
        type: 'success',
        text: `User "${u.username}" telah dihapus dan username-nya siap digunakan kembali.`,
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, `users/${u.id}`);
    }
  };

  return (
    <div className="space-y-6">
      {/* Create User Form */}
      <form
        onSubmit={(e) => void handleCreateUser(e)}
        className="bg-white border border-slate-200 rounded-xl p-5 space-y-4"
      >
        <div className="flex items-center gap-2 border-b border-slate-100 pb-3">
          <UserPlus className="w-5 h-5 text-orange-600" />
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Buat Akun Karyawan / Kiosk Toko (1 Perangkat 1 Akun)
            </h2>
            <p className="text-xs text-slate-500">
              Akun Staff &amp; Absensi terkunci 1 gadget aktif saat digunakan; akun Admin Toko mendukung maks. 3 perangkat dan otomatis keluar saat tab/browser/laptop ditutup.
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
          <input
            type="text"
            required
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            placeholder="Username (mis. gudang1)"
            className="px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
          />
          <input
            type="text"
            required
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            placeholder="Nama Lengkap"
            className="px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
          />
          <input
            type="password"
            required
            minLength={6}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="Password (min. 6 karakter)"
            className="px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
          />
          <select
            value={role}
            onChange={(e) => setRole(e.target.value as UserRole)}
            className="px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white"
          >
            {allowedCreateRoles.map((r) => (
              <option key={r} value={r}>
                {ROLE_LABELS[r]}
              </option>
            ))}
          </select>
          <button
            type="submit"
            disabled={creating}
            className="px-4 py-2 text-sm font-semibold text-white bg-orange-600 rounded-lg hover:bg-orange-700 disabled:opacity-60 cursor-pointer"
          >
            {creating ? 'Membuat...' : 'Tambah User'}
          </button>
        </div>

        {feedback && (
          <p
            className={`text-xs font-semibold ${
              feedback.type === 'success' ? 'text-emerald-700' : 'text-red-600'
            }`}
          >
            {feedback.text}
          </p>
        )}
      </form>

      {/* Users List Table */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Shield className="w-4 h-4 text-slate-600" />
            <h3 className="text-base font-semibold text-slate-900">
              Daftar Akun Toko ({users.length})
            </h3>
          </div>
          <button
            type="button"
            onClick={() => void loadUsers()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-600">
                <th className="py-2.5 px-4">Username</th>
                <th className="py-2.5 px-4">Nama Lengkap</th>
                <th className="py-2.5 px-4">Peran (Role)</th>
                <th className="py-2.5 px-4">Perangkat Aktif (1:1)</th>
                <th className="py-2.5 px-4">Status</th>
                <th className="py-2.5 px-4 text-right">Aksi</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-sm">
              {loading ? (
                <tr>
                  <td colSpan={6} className="p-6 text-center text-xs text-slate-500">
                    Memuat daftar user...
                  </td>
                </tr>
              ) : (
                users.map((u) => {
                  const isSelf = u.uid === userProfile?.uid;
                  const canManageTarget =
                    isSuperAdmin || (u.role !== 'admin' && !isSelf);
                  return (
                    <tr key={u.id} className="hover:bg-slate-50/70">
                      <td className="py-3 px-4 font-mono font-semibold text-slate-900 whitespace-nowrap">
                        {u.username}
                      </td>
                      <td className="py-3 px-4">
                        <p className="font-semibold text-slate-900">
                          {u.displayName} {isSelf && '(Anda)'}
                        </p>
                      </td>
                      <td className="py-3 px-4 text-xs text-slate-700">
                        {ROLE_LABELS[u.role]}
                      </td>
                      <td className="py-3 px-4 text-xs">
                        {u.role === 'admin' ? (
                          (() => {
                            const activeAdminSessions = pruneAndNormalizeAdminSessions(
                              u.activeSessions,
                            );
                            return activeAdminSessions.length > 0 ? (
                              <div className="flex items-center gap-2">
                                <span className="inline-flex items-center gap-1 text-emerald-700 font-medium">
                                  <Smartphone className="w-3.5 h-3.5 shrink-0" />
                                  {activeAdminSessions.length}/3 perangkat aktif
                                </span>
                                {canManageTarget && (
                                  <button
                                    type="button"
                                    onClick={() => void handleResetDevice(u)}
                                    className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-semibold text-orange-700 bg-orange-50 border border-orange-200 rounded hover:bg-orange-100 cursor-pointer"
                                    title="Keluarkan seluruh sesi perangkat Admin"
                                  >
                                    <RotateCcw className="w-3 h-3" />
                                    Reset
                                  </button>
                                )}
                              </div>
                            ) : (
                              <span className="text-slate-400">Bebas (0/3 perangkat)</span>
                            );
                          })()
                        ) : u.activeDeviceId ? (
                          <div className="flex items-center gap-2">
                            <span className="inline-flex items-center gap-1 text-emerald-700 font-medium">
                              <Smartphone className="w-3.5 h-3.5 shrink-0" />
                              {u.activeDeviceLabel || 'Aktif di 1 gadget'}
                            </span>
                            {canManageTarget && (
                              <button
                                type="button"
                                onClick={() => void handleResetDevice(u)}
                                className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-semibold text-orange-700 bg-orange-50 border border-orange-200 rounded hover:bg-orange-100 cursor-pointer"
                                title="Lepas kunci perangkat agar akun bisa login di gadget lain"
                              >
                                <RotateCcw className="w-3 h-3" />
                                Reset
                              </button>
                            )}
                          </div>
                        ) : (
                          <span className="text-slate-400">Bebas (Belum Login)</span>
                        )}
                      </td>
                      <td className="py-3 px-4 text-xs font-semibold">
                        {u.isActive ? (
                          <span className="text-emerald-700">Aktif</span>
                        ) : (
                          <span className="text-red-600">Nonaktif</span>
                        )}
                      </td>
                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        {confirmDeleteId === u.id ? (
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => void handleDeleteUser(u)}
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
                            {(isSelf || canManageTarget) && (
                              <button
                                type="button"
                                onClick={() => openEditModal(u)}
                                className="p-2 text-slate-500 hover:text-slate-900 rounded-lg hover:bg-slate-100 cursor-pointer"
                                title="Edit user"
                              >
                                <Edit2 className="w-4 h-4" />
                              </button>
                            )}
                            {canManageTarget && !isSelf && (
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(u.id)}
                                className="p-2 text-slate-500 hover:text-red-600 rounded-lg hover:bg-red-50 cursor-pointer"
                                title="Hapus user"
                              >
                                <Trash2 className="w-4 h-4" />
                              </button>
                            )}
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Edit User Modal */}
      {editingUser && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="bg-white border border-slate-200 rounded-xl max-w-md w-full overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900">
                Edit User ({editingUser.username})
              </h3>
              <button
                type="button"
                onClick={() => setEditingUser(null)}
                className="p-1.5 text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={(e) => void handleSaveEdit(e)} className="p-5 space-y-4">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Username
                </label>
                <input
                  type="text"
                  required
                  value={editUsername}
                  onChange={(e) => setEditUsername(e.target.value)}
                  className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Nama Lengkap
                </label>
                <input
                  type="text"
                  required
                  value={editDisplayName}
                  onChange={(e) => setEditDisplayName(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
                />
              </div>

              {editingUser.uid !== userProfile?.uid ? (
                <>
                  {(isSuperAdmin || editingUser.role !== 'admin') && (
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">
                        Peran (Role)
                      </label>
                      <select
                        value={editRole}
                        onChange={(e) => setEditRole(e.target.value as UserRole)}
                        className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white"
                      >
                        {allowedCreateRoles.map((r) => (
                          <option key={r} value={r}>
                            {ROLE_LABELS[r]}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}

                  <label className="flex items-center gap-2 text-sm text-slate-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={editIsActive}
                      onChange={(e) => setEditIsActive(e.target.checked)}
                      className="accent-orange-600 w-4 h-4"
                    />
                    Akun Aktif (dapat login)
                  </label>
                </>
              ) : (
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Ganti Password Baru (Opsional)
                  </label>
                  <input
                    type="password"
                    minLength={6}
                    value={editNewPassword}
                    onChange={(e) => setEditNewPassword(e.target.value)}
                    placeholder="Kosongkan jika tidak ingin mengubah password"
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
                  />
                </div>
              )}

              <div className="pt-2 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setEditingUser(null)}
                  className="px-4 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-300 rounded-lg cursor-pointer"
                >
                  Batal
                </button>
                <button
                  type="submit"
                  disabled={savingEdit}
                  className="px-4 py-2 text-sm font-semibold text-white bg-orange-600 rounded-lg hover:bg-orange-700 disabled:opacity-60 cursor-pointer"
                >
                  {savingEdit ? 'Menyimpan...' : 'Simpan Perubahan'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
