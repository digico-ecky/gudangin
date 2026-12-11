import { useEffect, useMemo, useState } from 'react';
import {
  db,
  handleFirestoreError,
  serverTimestamp,
  writeBatch,
} from '../lib/db';
import {
  ChevronLeft,
  ChevronRight,
  Pencil,
  Plus,
  Printer,
  RefreshCw,
  Trash2,
  UserCheck,
  X,
} from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { Barcode1D } from '../components/Barcode1D';
import { useAuth } from '../context/AuthContext';
import { subscribeStoreEmployees } from '../lib/masterDataCache';
import { applyMetricsToBatch } from '../lib/quotaTracker';
import { storeEmployeeDocRef } from '../lib/storeRefs';
import { formatRupiah, generateEmployeeCode } from '../lib/utils';
import { type Employee, OperationType } from '../types';

const PAGE_SIZE = 25;

export function EmployeesAndCardsView() {
  const { userProfile, storeProfile } = useAuth();
  const storeId = userProfile?.storeId || '';
  const [allEmployees, setAllEmployees] = useState<Employee[]>([]);
  const [loading, setLoading] = useState(true);
  const [pageIndex, setPageIndex] = useState(0);

  const [modalOpen, setModalOpen] = useState(false);
  const [editingEmployee, setEditingEmployee] = useState<Employee | null>(null);
  const [name, setName] = useState('');
  const [position, setPosition] = useState('Staff Packing');
  const [department, setDepartment] = useState('Gudang Packing');
  const [employeeCode, setEmployeeCode] = useState(generateEmployeeCode());
  const [dailyWage, setDailyWage] = useState('100000');
  const [overtimeRatePerHour, setOvertimeRatePerHour] = useState('');
  const [saving, setSaving] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Record<string, boolean>>({});
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  useEffect(() => {
    if (!storeId) {
      setAllEmployees([]);
      setLoading(false);
      return;
    }
    return subscribeStoreEmployees(
      storeId,
      (list, isLoading) => {
        setAllEmployees(list);
        setLoading(isLoading);
      },
      (error) => {
        handleFirestoreError(error, OperationType.LIST, `stores/${storeId}/employees`);
      },
    );
  }, [storeId]);

  const totalPages = Math.max(1, Math.ceil(allEmployees.length / PAGE_SIZE));
  const safePageIndex = Math.min(pageIndex, totalPages - 1);
  const hasMore = (safePageIndex + 1) * PAGE_SIZE < allEmployees.length;
  const employees = useMemo(
    () =>
      allEmployees.slice(
        safePageIndex * PAGE_SIZE,
        (safePageIndex + 1) * PAGE_SIZE,
      ),
    [allEmployees, safePageIndex],
  );

  const openAddModal = () => {
    setEditingEmployee(null);
    setName('');
    setPosition('Staff Packing');
    setDepartment('Gudang Packing');
    setEmployeeCode(generateEmployeeCode());
    setDailyWage('100000');
    setOvertimeRatePerHour('');
    setModalOpen(true);
  };

  const openEditModal = (emp: Employee) => {
    setEditingEmployee(emp);
    setName(emp.name);
    setPosition(emp.position);
    setDepartment(emp.department);
    setEmployeeCode(emp.employeeCode);
    setDailyWage(String(emp.dailyWage ?? 0));
    setOvertimeRatePerHour(
      emp.overtimeRatePerHour && emp.overtimeRatePerHour > 0
        ? String(emp.overtimeRatePerHour)
        : '',
    );
    setModalOpen(true);
  };

  const handleSaveEmployee = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!userProfile || !storeId || !name.trim()) return;
    const cleanCode = employeeCode
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9_-]/g, '-');
    if (cleanCode.length < 3) return;

    const safeDailyWage = Math.max(
      0,
      Math.min(100000000, Math.round(Number(dailyWage) || 0)),
    );
    const parsedOvertime = Math.round(Number(overtimeRatePerHour) || 0);
    const safeOvertimeRate = Math.max(0, Math.min(100000000, parsedOvertime));

    setSaving(true);
    try {
      const batch = writeBatch(db);
      if (editingEmployee) {
        batch.update(storeEmployeeDocRef(storeId, editingEmployee.id), {
          employeeCode: cleanCode.slice(0, 32),
          name: name.trim().slice(0, 120),
          position: position.trim().slice(0, 80) || 'Karyawan',
          department: department.trim().slice(0, 80) || 'Operasional',
          dailyWage: safeDailyWage,
          overtimeRatePerHour: safeOvertimeRate,
          updatedAt: serverTimestamp(),
        });
      } else {
        const empRef = storeEmployeeDocRef(storeId);
        batch.set(empRef, {
          employeeCode: cleanCode.slice(0, 32),
          name: name.trim().slice(0, 120),
          position: position.trim().slice(0, 80) || 'Karyawan',
          department: department.trim().slice(0, 80) || 'Operasional',
          dailyWage: safeDailyWage,
          overtimeRatePerHour: safeOvertimeRate,
          isActive: true,
          createdByUid: userProfile.uid,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
      applyMetricsToBatch(batch, { writes: 1 });
      await batch.commit();

      setModalOpen(false);
      if (!editingEmployee) {
        setPageIndex(0);
      }
    } catch (error) {
      handleFirestoreError(
        error,
        editingEmployee ? OperationType.UPDATE : OperationType.CREATE,
        editingEmployee
          ? `stores/${storeId}/employees/${editingEmployee.id}`
          : `stores/${storeId}/employees`,
      );
    } finally {
      setSaving(false);
    }
  };

  const handleToggleActive = async (emp: Employee) => {
    if (!storeId) return;
    try {
      const batch = writeBatch(db);
      batch.update(storeEmployeeDocRef(storeId, emp.id), {
        isActive: !emp.isActive,
        updatedAt: serverTimestamp(),
      });
      applyMetricsToBatch(batch, { writes: 1 });
      await batch.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `stores/${storeId}/employees/${emp.id}`);
    }
  };

  const handleDelete = async (id: string) => {
    if (!storeId) return;
    try {
      const batch = writeBatch(db);
      batch.delete(storeEmployeeDocRef(storeId, id));
      applyMetricsToBatch(batch, { writes: 1, deletes: 1 });
      await batch.commit();

      setConfirmDeleteId(null);
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, `stores/${storeId}/employees/${id}`);
    }
  };

  const selectedEmployees = allEmployees.filter((e) => selectedIds[e.id]);
  const cardsToPrint =
    selectedEmployees.length > 0
      ? selectedEmployees
      : employees.filter((e) => e.isActive);

  return (
    <div className="space-y-6">
      {/* Header Controls */}
      <div className="no-print bg-white border border-slate-200 rounded-xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-slate-900">
            Data Karyawan, Gaji &amp; Kartu ID Hybrid (QR + Code128)
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Atur gaji harian pokok, tarif lembur khusus karyawan, dan cetak kartu hybrid untuk kamera HP maupun scanner laser USB.
          </p>
        </div>

        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={cardsToPrint.length === 0}
            onClick={() => window.print()}
            className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-slate-800 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
          >
            <Printer className="w-4 h-4" />
            Cetak {cardsToPrint.length} Kartu ID Hybrid
          </button>
          <button
            type="button"
            onClick={openAddModal}
            className="inline-flex items-center gap-2 px-4 py-2 text-sm font-semibold text-white bg-orange-600 rounded-lg hover:bg-orange-700 cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            Tambah Karyawan
          </button>
        </div>
      </div>

      {/* Employees Table */}
      <div className="no-print bg-white border border-slate-200 rounded-xl overflow-hidden">
        {loading ? (
          <div className="p-6 space-y-3">
            {[1, 2, 3].map((i) => (
              <div key={i} className="h-12 bg-slate-100 rounded animate-pulse" />
            ))}
          </div>
        ) : employees.length === 0 ? (
          <div className="p-10 text-center">
            <UserCheck className="w-9 h-9 text-slate-400 mx-auto mb-2" />
            <p className="text-sm font-semibold text-slate-800">
              Belum ada data karyawan
            </p>
            <p className="text-xs text-slate-500 mt-1">
              Tambahkan karyawan untuk mengatur gaji harian dan membuat Kartu ID Hybrid (QR + Barcode 1D).
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-600">
                  <th className="py-3 px-4 w-10">Cetak</th>
                  <th className="py-3 px-4">ID Karyawan</th>
                  <th className="py-3 px-4">Nama &amp; Jabatan</th>
                  <th className="py-3 px-4 text-right">Gaji Harian</th>
                  <th className="py-3 px-4 text-right">Lembur / Jam</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4 text-right">Aksi</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {employees.map((emp) => (
                  <tr key={emp.id} className="hover:bg-slate-50/70">
                    <td className="py-3 px-4">
                      <input
                        type="checkbox"
                        checked={Boolean(selectedIds[emp.id])}
                        onChange={(e) =>
                          setSelectedIds((prev) => ({
                            ...prev,
                            [emp.id]: e.target.checked,
                          }))
                        }
                        aria-label={`Pilih ${emp.name} untuk cetak`}
                        className="accent-orange-600 w-4 h-4"
                      />
                    </td>
                    <td className="py-3 px-4 font-mono font-semibold text-slate-900 whitespace-nowrap">
                      {emp.employeeCode}
                    </td>
                    <td className="py-3 px-4">
                      <p className="font-semibold text-slate-900">{emp.name}</p>
                      <p className="text-xs text-slate-500">
                        {emp.position} · {emp.department}
                      </p>
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-900 whitespace-nowrap">
                      {formatRupiah(emp.dailyWage ?? 0)}
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums whitespace-nowrap">
                      {emp.overtimeRatePerHour && emp.overtimeRatePerHour > 0 ? (
                        <span className="text-slate-900 font-medium">
                          {formatRupiah(emp.overtimeRatePerHour)}
                        </span>
                      ) : (
                        <span className="text-xs font-sans text-slate-500">
                          Ikut Default Toko
                        </span>
                      )}
                    </td>
                    <td className="py-3 px-4">
                      <button
                        type="button"
                        onClick={() => void handleToggleActive(emp)}
                        className={`text-xs font-semibold cursor-pointer ${
                          emp.isActive ? 'text-emerald-700' : 'text-slate-400'
                        }`}
                      >
                        {emp.isActive ? 'Aktif' : 'Nonaktif'}
                      </button>
                    </td>
                    <td className="py-3 px-4 text-right whitespace-nowrap">
                      {confirmDeleteId === emp.id ? (
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => void handleDelete(emp.id)}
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
                          <button
                            type="button"
                            onClick={() => openEditModal(emp)}
                            className="p-2 text-slate-500 hover:text-slate-900 rounded-lg cursor-pointer"
                            title="Edit karyawan & gaji"
                            aria-label={`Edit ${emp.name}`}
                          >
                            <Pencil className="w-4 h-4" />
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(emp.id)}
                            className="p-2 text-slate-400 hover:text-red-600 rounded-lg cursor-pointer"
                            title="Hapus karyawan"
                            aria-label={`Hapus ${emp.name}`}
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* Pagination Footer */}
        <div className="px-4 py-3 border-t border-slate-200 bg-slate-50 flex items-center justify-between text-xs text-slate-600">
          <span>
            Halaman {safePageIndex + 1} · {employees.length} dari {allEmployees.length} karyawan tampil
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={safePageIndex === 0 || loading}
              onClick={() => setPageIndex(Math.max(0, safePageIndex - 1))}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
              Sebelumnya
            </button>
            <button
              type="button"
              disabled={!hasMore || loading}
              onClick={() => setPageIndex(safePageIndex + 1)}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
            >
              Berikutnya
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </div>

      {/* Printable Hybrid ID Cards Grid (QR Code + Code128 Barcode) */}
      <div className="print-only-area bg-white border border-slate-200 rounded-xl p-6">
        <p className="no-print text-xs font-semibold text-slate-600 mb-4">
          Pratinjau Kartu Identitas Hybrid Karyawan — QR Code &amp; Barcode Code128 ({cardsToPrint.length} kartu)
        </p>

        {cardsToPrint.length === 0 ? (
          <div className="py-8 text-center text-xs text-slate-500">
            Tambahkan karyawan aktif untuk melihat pratinjau Kartu ID Hybrid.
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {cardsToPrint.map((emp) => (
              <div
                key={emp.id}
                className="border border-slate-300 rounded-xl p-4 bg-white flex flex-col justify-between gap-3 break-inside-avoid"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <p className="text-[11px] font-bold tracking-wide text-orange-600 uppercase truncate">
                      {storeProfile?.name || 'GUDANGIN'} · ID CARD
                    </p>
                    <p className="mt-1.5 text-base font-bold text-slate-900 truncate">
                      {emp.name}
                    </p>
                    <p className="text-xs text-slate-600 truncate">{emp.position}</p>
                    <p className="text-[11px] text-slate-500 truncate">{emp.department}</p>
                    <p className="mt-2 text-xs font-mono font-bold text-slate-900">
                      ID: {emp.employeeCode}
                    </p>
                  </div>
                  <div className="p-1.5 bg-white border border-slate-200 rounded-lg shrink-0">
                    <QRCodeSVG value={emp.employeeCode} size={74} level="M" />
                  </div>
                </div>

                <div className="pt-2 border-t border-slate-100 flex items-center justify-center bg-white">
                  <Barcode1D
                    value={emp.employeeCode}
                    height={32}
                    width={1.4}
                    fontSize={10}
                    displayValue={true}
                    className="max-w-full h-auto"
                  />
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Add / Edit Employee Modal */}
      {modalOpen && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="bg-white border border-slate-200 rounded-xl max-w-md w-full overflow-hidden max-h-[92vh] overflow-y-auto">
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900">
                {editingEmployee ? 'Edit Data & Gaji Karyawan' : 'Tambah Karyawan Baru'}
              </h3>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="p-1.5 text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={(e) => void handleSaveEmployee(e)} className="p-5 space-y-4">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Nama Lengkap Karyawan
                </label>
                <input
                  type="text"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Contoh: Budi Santoso"
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Jabatan
                  </label>
                  <input
                    type="text"
                    required
                    value={position}
                    onChange={(e) => setPosition(e.target.value)}
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Area / Divisi
                  </label>
                  <input
                    type="text"
                    required
                    value={department}
                    onChange={(e) => setDepartment(e.target.value)}
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Gaji Harian Pokok (Rp)
                  </label>
                  <input
                    type="number"
                    min="0"
                    step="1000"
                    required
                    value={dailyWage}
                    onChange={(e) => setDailyWage(e.target.value)}
                    placeholder="100000"
                    className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-300 rounded-lg"
                  />
                  <p className="mt-1 text-[11px] text-slate-500">
                    Utuh meski terlambat.
                  </p>
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Lembur/Jam Khusus (Rp)
                  </label>
                  <input
                    type="number"
                    min="0"
                    step="1000"
                    value={overtimeRatePerHour}
                    onChange={(e) => setOvertimeRatePerHour(e.target.value)}
                    placeholder="Ikut default toko"
                    className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-300 rounded-lg"
                  />
                  <p className="mt-1 text-[11px] text-slate-500">
                    Kosong/0 = default toko.
                  </p>
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-xs font-semibold text-slate-700">
                    ID Karyawan (QR Code &amp; Barcode Code128)
                  </label>
                  <button
                    type="button"
                    onClick={() => setEmployeeCode(generateEmployeeCode())}
                    className="inline-flex items-center gap-1 text-xs text-slate-600 hover:text-slate-900 cursor-pointer"
                  >
                    <RefreshCw className="w-3 h-3" />
                    Acak ID
                  </button>
                </div>
                <input
                  type="text"
                  required
                  value={employeeCode}
                  onChange={(e) =>
                    setEmployeeCode(
                      e.target.value.toUpperCase().replace(/[^A-Z0-9_-]/g, '-'),
                    )
                  }
                  className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg"
                />
                <div className="mt-2.5 p-2.5 border border-slate-200 rounded-lg bg-slate-50 flex items-center justify-between gap-3">
                  <div className="flex-1 min-w-0 flex justify-center overflow-hidden">
                    <Barcode1D
                      value={employeeCode || 'KRY-0001'}
                      height={30}
                      width={1.25}
                      fontSize={9}
                      displayValue={true}
                    />
                  </div>
                  <div className="p-1 border border-slate-200 rounded bg-white shrink-0">
                    <QRCodeSVG value={employeeCode || 'KRY-0001'} size={44} />
                  </div>
                </div>
              </div>

              <div className="pt-2 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setModalOpen(false)}
                  className="px-4 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-300 rounded-lg cursor-pointer"
                >
                  Batal
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-4 py-2 text-sm font-semibold text-white bg-orange-600 rounded-lg hover:bg-orange-700 disabled:opacity-60 cursor-pointer"
                >
                  {saving
                    ? 'Menyimpan...'
                    : editingEmployee
                      ? 'Simpan Perubahan'
                      : 'Simpan Karyawan'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
