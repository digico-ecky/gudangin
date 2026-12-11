import type { AttendanceLog, Employee } from '../types';
import { isValidHHMM, timeHHMMToMinutes } from './utils';

export interface EmployeePayrollSummary {
  employeeId: string;
  employeeCode: string;
  employeeName: string;
  position: string;
  daysPresent: number;
  lateCount: number;
  leaveCount: number;
  totalBaseWage: number;
  totalOvertimeHours: number;
  totalOvertimePay: number;
  totalNetSalary: number;
}

export function isAttendanceLogLate(
  log: Pick<AttendanceLog, 'status' | 'wasLate' | 'checkInTime' | 'normalStart'>,
  fallbackGraceMinutes = 15,
): boolean {
  if (log.status === 'izin' || log.status === 'sakit') return false;
  if (log.status === 'late' || log.wasLate === true) return true;
  if (isValidHHMM(log.checkInTime) && isValidHHMM(log.normalStart)) {
    return (
      timeHHMMToMinutes(log.checkInTime) >
      timeHHMMToMinutes(log.normalStart) + Math.max(0, fallbackGraceMinutes)
    );
  }
  return false;
}

export function getAttendanceLogBasePay(
  log: Pick<AttendanceLog, 'status' | 'dailyWage' | 'wagePaid'>,
  employee?: Pick<Employee, 'dailyWage'>,
): number {
  const rate = Math.max(
    0,
    log.dailyWage !== undefined ? log.dailyWage : (employee?.dailyWage ?? 0),
  );
  if (log.status === 'izin' || log.status === 'sakit') {
    return log.wagePaid ? rate : 0;
  }
  return rate;
}

export function buildEmployeePayrollRecap(
  logs: AttendanceLog[],
  employees: Employee[] = [],
  fallbackGraceMinutes = 15,
): EmployeePayrollSummary[] {
  const empById = new Map<string, Employee>();
  for (const emp of employees) {
    empById.set(emp.id, emp);
  }

  const accMap = new Map<string, EmployeePayrollSummary>();

  // Seed active employees from master list so admin sees everyone in the period
  for (const emp of employees) {
    if (!emp.isActive) continue;
    accMap.set(emp.id, {
      employeeId: emp.id,
      employeeCode: emp.employeeCode,
      employeeName: emp.name,
      position: emp.position,
      daysPresent: 0,
      lateCount: 0,
      leaveCount: 0,
      totalBaseWage: 0,
      totalOvertimeHours: 0,
      totalOvertimePay: 0,
      totalNetSalary: 0,
    });
  }

  for (const log of logs) {
    const masterEmp = empById.get(log.employeeId);
    let row = accMap.get(log.employeeId);
    if (!row) {
      row = {
        employeeId: log.employeeId,
        employeeCode: log.employeeCode,
        employeeName: masterEmp?.name || log.employeeName,
        position: masterEmp?.position || '-',
        daysPresent: 0,
        lateCount: 0,
        leaveCount: 0,
        totalBaseWage: 0,
        totalOvertimeHours: 0,
        totalOvertimePay: 0,
        totalNetSalary: 0,
      };
      accMap.set(log.employeeId, row);
    }

    const isLeave = log.status === 'izin' || log.status === 'sakit';
    if (isLeave) {
      row.leaveCount += 1;
    } else {
      row.daysPresent += 1;
      if (isAttendanceLogLate(log, fallbackGraceMinutes)) {
        row.lateCount += 1;
      }
    }

    const basePay = getAttendanceLogBasePay(log, masterEmp);
    row.totalBaseWage += basePay;
    row.totalOvertimeHours =
      Math.round((row.totalOvertimeHours + (log.overtimeHours || 0)) * 100) / 100;
    row.totalOvertimePay += Math.max(0, log.overtimePay || 0);
    row.totalNetSalary = row.totalBaseWage + row.totalOvertimePay;
  }

  return Array.from(accMap.values()).sort((a, b) =>
    a.employeeName.localeCompare(b.employeeName, 'id'),
  );
}
