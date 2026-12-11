import writeXlsxFile, { type Row, type Sheet } from 'write-excel-file/browser';
import {
  buildEmployeePayrollRecap,
  getAttendanceLogBasePay,
  isAttendanceLogLate,
} from './attendancePayroll';
import type { AttendanceLog, Employee, SalesOrder, StockMovement } from '../types';

function headerCell(label: string) {
  return {
    value: label,
    fontWeight: 'bold' as const,
    backgroundColor: '#F1F5F9',
    color: '#0F172A',
  };
}

export async function exportSalesReportToExcel(params: {
  periodLabel: string;
  fileName: string;
  orders: SalesOrder[];
  movements: StockMovement[];
  sourceFilterLabel?: string;
}): Promise<void> {
  const { periodLabel, fileName, orders, movements, sourceFilterLabel } = params;

  const totalRevenue = orders.reduce((s, o) => s + o.totalRevenue, 0);
  const totalCost = orders.reduce((s, o) => s + Number(o.totalCost || 0), 0);
  const totalProfit = orders.reduce(
    (s, o) =>
      s +
      (o.totalProfit !== undefined
        ? Number(o.totalProfit)
        : o.totalRevenue - Number(o.totalCost || 0)),
    0,
  );
  const totalOutUnits = orders.reduce((s, o) => s + o.totalQty, 0);
  const totalInUnits = movements
    .filter((m) => m.type === 'in')
    .reduce((s, m) => s + m.qty, 0);

  const summaryRows: Row[] = [
    [headerCell('Laporan Penjualan & Mutasi Stok - GudangIn')],
    [{ value: 'Periode Laporan', fontWeight: 'bold' }, { value: periodLabel }],
    ...(sourceFilterLabel
      ? [[{ value: 'Filter Sumber Order', fontWeight: 'bold' as const }, { value: sourceFilterLabel }]]
      : []),
    [{ value: 'Diekspor Pada', fontWeight: 'bold' }, { value: new Date().toLocaleString('id-ID') }],
    [],
    [headerCell('Ringkasan Metrik'), headerCell('Nilai')],
    [{ value: 'Total Omzet Penjualan (Rp)' }, { type: Number, value: totalRevenue, format: '#,##0' }],
    [{ value: 'Total HPP Modal (Rp)' }, { type: Number, value: totalCost, format: '#,##0' }],
    [{ value: 'Total Margin / Profit (Rp)' }, { type: Number, value: totalProfit, format: '#,##0' }],
    [{ value: 'Total Paket Resi' }, { type: Number, value: orders.length }],
    [{ value: 'Total Unit Keluar (Terjual)' }, { type: Number, value: totalOutUnits }],
    [{ value: 'Total Unit Masuk (Restok)' }, { type: Number, value: totalInUnits }],
    [{ value: 'Total Baris Mutasi Stok' }, { type: Number, value: movements.length }],
  ];

  const orderHeader: Row = [
    headerCell('Tanggal'),
    headerCell('Nomor Resi'),
    headerCell('Sumber Order / Channel'),
    headerCell('Rincian Produk'),
    headerCell('Total Qty'),
    headerCell('Total Omzet (Rp)'),
    headerCell('Total HPP (Rp)'),
    headerCell('Margin / Profit (Rp)'),
    headerCell('Dikemas Oleh'),
  ];

  const orderRows: Row[] = [
    orderHeader,
    ...orders.map((o) => {
      const orderCost = Number(o.totalCost || 0);
      const orderProfit =
        o.totalProfit !== undefined ? Number(o.totalProfit) : o.totalRevenue - orderCost;
      return [
        { value: o.dateKey },
        { value: o.resiNumber },
        {
          value:
            o.orderSource === 'reseller'
              ? `Channel/Reseller: ${o.resellerName || '-'}`
              : 'Toko Utama (Umum)',
        },
        { value: o.items.map((i) => `${i.productName} (${i.qty}x)`).join(' · ') },
        { type: Number, value: o.totalQty },
        { type: Number, value: o.totalRevenue, format: '#,##0' },
        { type: Number, value: orderCost, format: '#,##0' },
        { type: Number, value: orderProfit, format: '#,##0' },
        { value: o.packedByName },
      ];
    }),
  ];

  const movementHeader: Row = [
    headerCell('Tanggal'),
    headerCell('Jenis'),
    headerCell('Resi'),
    headerCell('Sumber Order / Reseller'),
    headerCell('Barcode'),
    headerCell('Nama Barang'),
    headerCell('Type & Spesifikasi'),
    headerCell('Qty'),
    headerCell('Status Hutang'),
    headerCell('Catatan Hutang'),
    headerCell('Harga Satuan (Rp)'),
    headerCell('Total Nominal (Rp)'),
    headerCell('Operator'),
  ];

  const movementRows: Row[] = [
    movementHeader,
    ...movements.map((m) => {
      const debtLabel =
        m.type !== 'in'
          ? '-'
          : m.debtStatus === 'debt'
            ? `Hutang (${Math.max(0, m.qty - Number(m.debtPaidQty || 0))} unit)`
            : m.debtStatus === 'partial'
              ? `Cicil (${Number(m.debtPaidQty || 0)}/${m.qty} unit)`
              : 'Sudah Lunas';
      const sourceLabel =
        m.type === 'in'
          ? '-'
          : m.orderSource === 'reseller'
            ? `Reseller: ${m.resellerName || '-'}`
            : 'Toko Utama (Umum)';
      return [
        { value: m.dateKey },
        { value: m.type === 'out' ? 'Keluar' : 'Stok Masuk' },
        { value: m.shopeeResi || '-' },
        { value: sourceLabel },
        { value: m.barcodeCode },
        { value: m.productName },
        { value: m.typeSummary },
        { type: Number, value: m.qty },
        { value: debtLabel },
        { value: m.type === 'in' ? m.debtNote || '-' : '-' },
        { type: Number, value: m.unitPrice, format: '#,##0' },
        { type: Number, value: m.totalAmount, format: '#,##0' },
        { value: m.operatorName },
      ];
    }),
  ];

  const sheets: Sheet<unknown>[] = [
    {
      sheet: 'Ringkasan',
      data: summaryRows,
      columns: [{ width: 34 }, { width: 30 }],
    },
    {
      sheet: 'Paket Resi',
      data: orderRows,
      columns: [
        { width: 14 },
        { width: 22 },
        { width: 26 },
        { width: 42 },
        { width: 12 },
        { width: 18 },
        { width: 18 },
        { width: 18 },
        { width: 20 },
      ],
    },
    {
      sheet: 'Mutasi Stok',
      data: movementRows,
      columns: [
        { width: 14 },
        { width: 16 },
        { width: 20 },
        { width: 26 },
        { width: 18 },
        { width: 28 },
        { width: 26 },
        { width: 10 },
        { width: 20 },
        { width: 26 },
        { width: 16 },
        { width: 18 },
        { width: 18 },
      ],
    },
  ];

  await writeXlsxFile(sheets, {
    fontFamily: 'Calibri',
    fontSize: 11,
  }).toFile(fileName);
}

export async function exportAttendanceReportToExcel(params: {
  periodLabel: string;
  fileName: string;
  logs: AttendanceLog[];
  employees?: Employee[];
  graceMinutes?: number;
}): Promise<void> {
  const {
    periodLabel,
    fileName,
    logs,
    employees = [],
    graceMinutes = 15,
  } = params;

  const empById = new Map<string, Employee>();
  for (const emp of employees) {
    empById.set(emp.id, emp);
  }

  const recapRows = buildEmployeePayrollRecap(logs, employees, graceMinutes);
  const totalBaseWage = recapRows.reduce((s, r) => s + r.totalBaseWage, 0);
  const totalHours = Math.round(logs.reduce((s, l) => s + l.overtimeHours, 0) * 100) / 100;
  const totalOvertimePay = logs.reduce((s, l) => s + l.overtimePay, 0);
  const totalNetSalary = totalBaseWage + totalOvertimePay;
  const totalPresentDays = recapRows.reduce((s, r) => s + r.daysPresent, 0);
  const totalLateCount = recapRows.reduce((s, r) => s + r.lateCount, 0);

  const summaryRows: Row[] = [
    [headerCell('Laporan Presensi, Lembur & Gaji Karyawan - GudangIn')],
    [{ value: 'Periode Laporan', fontWeight: 'bold' }, { value: periodLabel }],
    [{ value: 'Diekspor Pada', fontWeight: 'bold' }, { value: new Date().toLocaleString('id-ID') }],
    [],
    [headerCell('Ringkasan Presensi & Gaji'), headerCell('Nilai')],
    [{ value: 'Total Hari Hadir' }, { type: Number, value: totalPresentDays }],
    [{ value: 'Total Keterlambatan (Tanpa Potongan Gaji)' }, { type: Number, value: totalLateCount }],
    [{ value: 'Total Gaji Pokok (Rp)' }, { type: Number, value: totalBaseWage, format: '#,##0' }],
    [{ value: 'Total Jam Lembur' }, { type: Number, value: totalHours }],
    [{ value: 'Total Upah Lembur (Rp)' }, { type: Number, value: totalOvertimePay, format: '#,##0' }],
    [{ value: 'Total Gaji Bersih (Rp)' }, { type: Number, value: totalNetSalary, format: '#,##0' }],
  ];

  const payrollHeader: Row = [
    headerCell('ID Karyawan'),
    headerCell('Nama Karyawan'),
    headerCell('Jabatan'),
    headerCell('Hari Hadir'),
    headerCell('Jumlah Terlambat'),
    headerCell('Izin / Sakit'),
    headerCell('Total Gaji Pokok (Rp)'),
    headerCell('Total Jam Lembur'),
    headerCell('Total Upah Lembur (Rp)'),
    headerCell('Total Gaji Bersih (Rp)'),
  ];

  const payrollRows: Row[] = [
    payrollHeader,
    ...recapRows.map((r) => [
      { value: r.employeeCode },
      { value: r.employeeName },
      { value: r.position },
      { type: Number, value: r.daysPresent },
      { type: Number, value: r.lateCount },
      { type: Number, value: r.leaveCount },
      { type: Number, value: r.totalBaseWage, format: '#,##0' },
      { type: Number, value: r.totalOvertimeHours },
      { type: Number, value: r.totalOvertimePay, format: '#,##0' },
      { type: Number, value: r.totalNetSalary, format: '#,##0' },
    ]),
  ];

  const logHeader: Row = [
    headerCell('Tanggal'),
    headerCell('ID Karyawan'),
    headerCell('Nama Karyawan'),
    headerCell('Jam Masuk'),
    headerCell('Jam Pulang'),
    headerCell('Jadwal Normal'),
    headerCell('Status'),
    headerCell('Terlambat'),
    headerCell('Gaji Pokok Harian (Rp)'),
    headerCell('Lembur (Menit)'),
    headerCell('Lembur (Jam)'),
    headerCell('Tarif/Jam (Rp)'),
    headerCell('Upah Lembur (Rp)'),
    headerCell('Catatan Koreksi'),
  ];

  const logRows: Row[] = [
    logHeader,
    ...logs.map((l) => {
      const basePay = getAttendanceLogBasePay(l, empById.get(l.employeeId));
      const lateFlag = isAttendanceLogLate(l, graceMinutes) ? 'Ya' : 'Tidak';
      return [
        { value: l.dateKey },
        { value: l.employeeCode },
        { value: l.employeeName },
        { value: l.checkInTime },
        { value: l.checkOutTime || '-' },
        { value: `${l.normalStart} - ${l.normalEnd}` },
        { value: l.status },
        { value: lateFlag },
        { type: Number, value: basePay, format: '#,##0' },
        { type: Number, value: l.overtimeMinutes },
        { type: Number, value: l.overtimeHours },
        { type: Number, value: l.overtimeRate, format: '#,##0' },
        { type: Number, value: l.overtimePay, format: '#,##0' },
        { value: l.manualNote || (l.isManualEntry ? 'Input Manual Admin' : '-') },
      ];
    }),
  ];

  const sheets: Sheet<unknown>[] = [
    {
      sheet: 'Ringkasan Presensi',
      data: summaryRows,
      columns: [{ width: 40 }, { width: 24 }],
    },
    {
      sheet: 'Rekap Gaji Karyawan',
      data: payrollRows,
      columns: [
        { width: 14 },
        { width: 24 },
        { width: 20 },
        { width: 12 },
        { width: 18 },
        { width: 12 },
        { width: 22 },
        { width: 16 },
        { width: 22 },
        { width: 22 },
      ],
    },
    {
      sheet: 'Log Presensi & Lembur',
      data: logRows,
      columns: [
        { width: 14 },
        { width: 14 },
        { width: 24 },
        { width: 12 },
        { width: 12 },
        { width: 15 },
        { width: 12 },
        { width: 12 },
        { width: 22 },
        { width: 15 },
        { width: 14 },
        { width: 16 },
        { width: 18 },
        { width: 28 },
      ],
    },
  ];

  await writeXlsxFile(sheets, {
    fontFamily: 'Calibri',
    fontSize: 11,
  }).toFile(fileName);
}
