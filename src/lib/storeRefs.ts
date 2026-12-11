import { collection, db, doc } from './db';

export function storeDocRef(storeId: string) {
  return doc(db, 'stores', storeId);
}

export function storeProductsCol(storeId: string) {
  return collection(db, 'stores', storeId, 'products');
}

export function storeProductDocRef(storeId: string, productId: string) {
  return doc(db, 'stores', storeId, 'products', productId);
}

export function storeMovementsCol(storeId: string) {
  return collection(db, 'stores', storeId, 'stockMovements');
}

export function storeMovementDocRef(storeId: string, movementId?: string) {
  return movementId
    ? doc(db, 'stores', storeId, 'stockMovements', movementId)
    : doc(collection(db, 'stores', storeId, 'stockMovements'));
}

export function storeSalesOrdersCol(storeId: string) {
  return collection(db, 'stores', storeId, 'salesOrders');
}

export function storeSalesOrderDocRef(storeId: string, resiNumber: string) {
  return doc(db, 'stores', storeId, 'salesOrders', resiNumber);
}

export function storeEmployeesCol(storeId: string) {
  return collection(db, 'stores', storeId, 'employees');
}

export function storeEmployeeDocRef(storeId: string, employeeId?: string) {
  return employeeId
    ? doc(db, 'stores', storeId, 'employees', employeeId)
    : doc(collection(db, 'stores', storeId, 'employees'));
}

export function storeAttendanceConfigDocRef(storeId: string) {
  return doc(db, 'stores', storeId, 'settings', 'attendance');
}

export function storeCountersDocRef(storeId: string) {
  return doc(db, 'stores', storeId, 'settings', 'counters');
}

export function storeServerClockDocRef(storeId: string) {
  return doc(db, 'stores', storeId, 'settings', 'server_clock');
}

export function storeAttendanceLogsCol(storeId: string) {
  return collection(db, 'stores', storeId, 'attendanceLogs');
}

export function storeAttendanceLogDocRef(storeId: string, logId: string) {
  return doc(db, 'stores', storeId, 'attendanceLogs', logId);
}

export function storeResellersCol(storeId: string) {
  return collection(db, 'stores', storeId, 'resellers');
}

export function storeResellerDocRef(storeId: string, resellerId?: string) {
  return resellerId
    ? doc(db, 'stores', storeId, 'resellers', resellerId)
    : doc(collection(db, 'stores', storeId, 'resellers'));
}

export function storeDailySummariesCol(storeId: string) {
  return collection(db, 'stores', storeId, 'dailySummaries');
}

export function storeDailySummaryDocRef(storeId: string, dateKey: string) {
  return doc(db, 'stores', storeId, 'dailySummaries', dateKey);
}
