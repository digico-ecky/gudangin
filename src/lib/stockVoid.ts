import {
  db,
  type DocumentReference,
  getDocs,
  increment,
  limit,
  query,
  runTransaction,
  serverTimestamp,
  where,
} from './db';
import { applyMetricsToTransaction, trackReads } from './quotaTracker';
import {
  storeDailySummaryDocRef,
  storeMovementDocRef,
  storeMovementsCol,
  storeProductDocRef,
  storeSalesOrderDocRef,
} from './storeRefs';
import type { DailySummary, Product, SalesOrder, StockMovement } from '../types';

export interface VoidOrderResult {
  resiNumber: string;
  restoredUnits: number;
  reversedRevenue: number;
  deletedMovementsCount: number;
}

export interface VoidMovementResult {
  movementId: string;
  productName: string;
  revertedQty: number;
}

/**
 * Atomically voids a mis-scanned outbound SalesOrder (Admin Toko only):
 * - Restores product stock & isLowStock
 * - Deletes the salesOrders/{resiNumber} doc and linked outbound stockMovements
 * - Safely decrements dailySummaries/{dateKey} (including resellers.{resellerId} if applicable)
 */
export async function voidSalesOrder(params: {
  storeId: string;
  resiNumber: string;
}): Promise<VoidOrderResult> {
  const { storeId, resiNumber } = params;
  if (!storeId || !resiNumber) {
    throw new Error('Data toko atau nomor resi tidak valid.');
  }

  // Single-field index query before transaction (Zero Composite Index Dependency)
  const linkedMovSnap = await getDocs(
    query(storeMovementsCol(storeId), where('shopeeResi', '==', resiNumber), limit(55)),
  );
  trackReads(Math.max(1, linkedMovSnap.docs.length));
  const linkedMovRefs: DocumentReference[] = linkedMovSnap.docs
    .filter((d) => (d.data() as Partial<StockMovement>).type === 'out')
    .map((d) => d.ref);

  return runTransaction(db, async (transaction) => {
    const orderRef = storeSalesOrderDocRef(storeId, resiNumber);
    const orderSnap = await transaction.get(orderRef);
    trackReads(1);

    if (!orderSnap.exists()) {
      throw new Error(`Resi ${resiNumber} sudah dibatalkan atau tidak ditemukan.`);
    }

    const orderData = orderSnap.data() as SalesOrder;
    const restoreMap = new Map<string, number>();
    for (const item of orderData.items || []) {
      const prevQty = restoreMap.get(item.productId) || 0;
      restoreMap.set(item.productId, prevQty + Math.max(0, Number(item.qty) || 0));
    }

    const productRefsAndSnaps: Array<{
      pRef: DocumentReference;
      restoreQty: number;
      prod: Product;
    }> = [];

    for (const [productId, restoreQty] of restoreMap.entries()) {
      if (restoreQty <= 0) continue;
      const pRef = storeProductDocRef(storeId, productId);
      const pSnap = await transaction.get(pRef);
      trackReads(1);
      if (pSnap.exists()) {
        productRefsAndSnaps.push({
          pRef,
          restoreQty,
          prod: pSnap.data() as Product,
        });
      }
    }

    const dailySummaryRef = storeDailySummaryDocRef(storeId, orderData.dateKey);
    const dailySummarySnap = await transaction.get(dailySummaryRef);
    trackReads(1);

    // Execute writes only after all reads
    for (const { pRef, restoreQty, prod } of productRefsAndSnaps) {
      const nextStock = Number(prod.stock || 0) + restoreQty;
      const isLowStock = nextStock <= Number(prod.minStock || 0);
      transaction.update(pRef, {
        stock: nextStock,
        isLowStock,
        nama_lower: prod.nama_lower || prod.name.toLowerCase(),
        updatedAt: serverTimestamp(),
      });
    }

    transaction.delete(orderRef);
    for (const movRef of linkedMovRefs) {
      transaction.delete(movRef);
    }

    let wroteSummary = false;
    if (dailySummarySnap.exists()) {
      const existingSummary = dailySummarySnap.data() as Partial<DailySummary>;
      const curOrders = Math.max(0, Number(existingSummary.totalOrders || 0));
      const curRevenue = Math.max(0, Number(existingSummary.totalRevenue || 0));
      const curCost = Math.max(0, Number(existingSummary.totalCost || 0));
      const curOut = Math.max(0, Number(existingSummary.totalItemsOut || 0));

      const orderRevenue = Math.max(0, Number(orderData.totalRevenue || 0));
      const orderQty = Math.max(0, Number(orderData.totalQty || 0));
      const hasOrderCost =
        orderData.totalCost !== undefined ||
        (orderData.items || []).some(
          (item) => item.subtotalCost !== undefined || item.costPrice !== undefined,
        );
      const computedOrderCost = (orderData.items || []).reduce(
        (sum, item) =>
          sum +
          Math.max(
            0,
            Number(item.subtotalCost ?? Number(item.costPrice || 0) * Number(item.qty || 0)),
          ),
        0,
      );
      const orderCost = Math.max(0, Number(orderData.totalCost ?? computedOrderCost));
      const orderProfit = Number(orderData.totalProfit ?? orderRevenue - orderCost);

      const ordersDelta = -Math.min(curOrders, 1);
      const revDelta = -Math.min(curRevenue, orderRevenue);
      const costDelta =
        existingSummary.totalCost !== undefined && orderCost > 0
          ? -Math.min(curCost, orderCost)
          : 0;
      const profitDelta =
        existingSummary.totalProfit !== undefined &&
        (orderData.totalProfit !== undefined || hasOrderCost)
          ? -orderProfit
          : 0;
      const outDelta = -Math.min(curOut, orderQty);

      const summaryPayload: Record<string, unknown> = {
        dateKey: orderData.dateKey,
        updatedAt: serverTimestamp(),
      };
      if (ordersDelta !== 0) summaryPayload.totalOrders = increment(ordersDelta);
      if (revDelta !== 0) summaryPayload.totalRevenue = increment(revDelta);
      if (costDelta !== 0) summaryPayload.totalCost = increment(costDelta);
      if (profitDelta !== 0) summaryPayload.totalProfit = increment(profitDelta);
      if (outDelta !== 0) summaryPayload.totalItemsOut = increment(outDelta);

      if (orderData.orderSource === 'reseller' && orderData.resellerId) {
        const rStat = existingSummary.resellers?.[orderData.resellerId];
        if (rStat) {
          const rOrdersDelta = -Math.min(Math.max(0, Number(rStat.orders || 0)), 1);
          const rRevDelta = -Math.min(Math.max(0, Number(rStat.revenue || 0)), orderRevenue);
          const rItemsDelta =
            rStat.items !== undefined
              ? -Math.min(Math.max(0, Number(rStat.items || 0)), orderQty)
              : 0;
          const rCostDelta =
            rStat.cost !== undefined && orderCost > 0
              ? -Math.min(Math.max(0, Number(rStat.cost || 0)), orderCost)
              : 0;
          const rProfitDelta =
            rStat.profit !== undefined &&
            (orderData.totalProfit !== undefined || hasOrderCost)
              ? -orderProfit
              : 0;

          if (
            rOrdersDelta !== 0 ||
            rRevDelta !== 0 ||
            rItemsDelta !== 0 ||
            rCostDelta !== 0 ||
            rProfitDelta !== 0
          ) {
            summaryPayload.resellers = {
              [orderData.resellerId]: {
                name: orderData.resellerName || rStat.name || orderData.resellerId,
                ...(rOrdersDelta !== 0 ? { orders: increment(rOrdersDelta) } : {}),
                ...(rItemsDelta !== 0 ? { items: increment(rItemsDelta) } : {}),
                ...(rRevDelta !== 0 ? { revenue: increment(rRevDelta) } : {}),
                ...(rCostDelta !== 0 ? { cost: increment(rCostDelta) } : {}),
                ...(rProfitDelta !== 0 ? { profit: increment(rProfitDelta) } : {}),
              },
            };
          }
        }
      } else if (existingSummary.mainStore) {
        const mStat = existingSummary.mainStore;
        const mOrdersDelta = -Math.min(Math.max(0, Number(mStat.orders || 0)), 1);
        const mRevDelta = -Math.min(Math.max(0, Number(mStat.revenue || 0)), orderRevenue);
        const mItemsDelta =
          mStat.items !== undefined
            ? -Math.min(Math.max(0, Number(mStat.items || 0)), orderQty)
            : 0;
        const mCostDelta =
          mStat.cost !== undefined && orderCost > 0
            ? -Math.min(Math.max(0, Number(mStat.cost || 0)), orderCost)
            : 0;
        const mProfitDelta =
          mStat.profit !== undefined &&
          (orderData.totalProfit !== undefined || hasOrderCost)
            ? -orderProfit
            : 0;

        if (
          mOrdersDelta !== 0 ||
          mRevDelta !== 0 ||
          mItemsDelta !== 0 ||
          mCostDelta !== 0 ||
          mProfitDelta !== 0
        ) {
          summaryPayload.mainStore = {
            name: mStat.name || 'Toko Utama',
            ...(mOrdersDelta !== 0 ? { orders: increment(mOrdersDelta) } : {}),
            ...(mItemsDelta !== 0 ? { items: increment(mItemsDelta) } : {}),
            ...(mRevDelta !== 0 ? { revenue: increment(mRevDelta) } : {}),
            ...(mCostDelta !== 0 ? { cost: increment(mCostDelta) } : {}),
            ...(mProfitDelta !== 0 ? { profit: increment(mProfitDelta) } : {}),
          };
        }
      }

      if (existingSummary.productSales && typeof existingSummary.productSales === 'object') {
        const orderProductAgg = new Map<
          string,
          { qty: number; revenue: number; profit: number; hasProfit: boolean }
        >();
        for (const item of orderData.items || []) {
          const itemQty = Math.max(0, Number(item.qty || 0));
          const itemRev = Math.max(
            0,
            Number(item.subtotalRevenue ?? Number(item.unitPrice || 0) * itemQty),
          );
          const itemHasProfit =
            item.profit !== undefined ||
            item.subtotalCost !== undefined ||
            item.costPrice !== undefined;
          const itemCost = Math.max(
            0,
            Number(item.subtotalCost ?? Number(item.costPrice || 0) * itemQty),
          );
          const itemProfit = Number(item.profit ?? itemRev - itemCost);
          const prev = orderProductAgg.get(item.productId);
          if (prev) {
            prev.qty += itemQty;
            prev.revenue += itemRev;
            prev.profit += itemProfit;
            prev.hasProfit = prev.hasProfit || itemHasProfit;
          } else {
            orderProductAgg.set(item.productId, {
              qty: itemQty,
              revenue: itemRev,
              profit: itemProfit,
              hasProfit: itemHasProfit,
            });
          }
        }

        const productSalesPatch: Record<string, Record<string, unknown>> = {};
        for (const [productId, agg] of orderProductAgg.entries()) {
          const pStat = existingSummary.productSales[productId];
          if (!pStat) continue;
          const pQtyDelta = -Math.min(Math.max(0, Number(pStat.qty || 0)), agg.qty);
          const pRevDelta = -Math.min(Math.max(0, Number(pStat.revenue || 0)), agg.revenue);
          const pProfitDelta =
            pStat.profit !== undefined && agg.hasProfit ? -agg.profit : 0;
          if (pQtyDelta !== 0 || pRevDelta !== 0 || pProfitDelta !== 0) {
            productSalesPatch[productId] = {
              name: pStat.name,
              sku: pStat.sku,
              ...(pQtyDelta !== 0 ? { qty: increment(pQtyDelta) } : {}),
              ...(pRevDelta !== 0 ? { revenue: increment(pRevDelta) } : {}),
              ...(pProfitDelta !== 0 ? { profit: increment(pProfitDelta) } : {}),
            };
          }
        }
        if (Object.keys(productSalesPatch).length > 0) {
          summaryPayload.productSales = productSalesPatch;
        }
      }

      if (
        ordersDelta !== 0 ||
        revDelta !== 0 ||
        costDelta !== 0 ||
        profitDelta !== 0 ||
        outDelta !== 0 ||
        Boolean(summaryPayload.resellers) ||
        Boolean(summaryPayload.mainStore) ||
        Boolean(summaryPayload.productSales)
      ) {
        transaction.set(dailySummaryRef, summaryPayload, { merge: true });
        wroteSummary = true;
      }
    }

    const totalDeletes = 1 + linkedMovRefs.length;
    applyMetricsToTransaction(transaction, {
      writes: productRefsAndSnaps.length + (wroteSummary ? 1 : 0),
      deletes: totalDeletes,
      transactionsDelta: -totalDeletes,
    });

    return {
      resiNumber,
      restoredUnits: Number(orderData.totalQty || 0),
      reversedRevenue: Number(orderData.totalRevenue || 0),
      deletedMovementsCount: linkedMovRefs.length,
    };
  });
}

/**
 * Atomically voids a mis-scanned inbound stock movement (Admin Toko only):
 * - Reverts product stock & debtStockQty
 * - Deletes the stockMovements doc
 * - Safely decrements dailySummaries/{dateKey}.totalItemsIn
 */
export async function voidInboundMovement(params: {
  storeId: string;
  movementId: string;
}): Promise<VoidMovementResult> {
  const { storeId, movementId } = params;
  if (!storeId || !movementId) {
    throw new Error('Data toko atau ID mutasi tidak valid.');
  }

  return runTransaction(db, async (transaction) => {
    const movRef = storeMovementDocRef(storeId, movementId);
    const movSnap = await transaction.get(movRef);
    trackReads(1);

    if (!movSnap.exists()) {
      throw new Error('Catatan stok masuk sudah dibatalkan atau tidak ditemukan.');
    }

    const movData = movSnap.data() as StockMovement;
    if (movData.type !== 'in') {
      throw new Error(
        'Mutasi keluar harus dibatalkan melalui Void Resi agar sinkron dengan paket penjualan.',
      );
    }

    const pRef = storeProductDocRef(storeId, movData.productId);
    const pSnap = await transaction.get(pRef);
    trackReads(1);

    const dailySummaryRef = storeDailySummaryDocRef(storeId, movData.dateKey);
    const dailySummarySnap = await transaction.get(dailySummaryRef);
    trackReads(1);

    const revertQty = Math.max(0, Number(movData.qty || 0));
    let updatedProduct = false;

    if (pSnap.exists()) {
      const prod = pSnap.data() as Product;
      const curStock = Number(prod.stock || 0);
      if (curStock < revertQty) {
        throw new Error(
          `Stok fisik "${prod.name}" tersisa ${curStock} unit, tidak mencukupi untuk membatalkan masuk +${revertQty} unit.`,
        );
      }

      const nextStock = curStock - revertQty;
      const isLowStock = nextStock <= Number(prod.minStock || 0);
      const paidQty =
        movData.debtPaidQty !== undefined
          ? Math.min(revertQty, Math.max(0, Number(movData.debtPaidQty || 0)))
          : movData.debtStatus === 'debt'
            ? 0
            : revertQty;
      const unpaidOnThisLog = Math.max(0, revertQty - paidQty);
      const nextDebtStockQty = Math.max(
        0,
        Number(prod.debtStockQty || 0) - unpaidOnThisLog,
      );

      transaction.update(pRef, {
        stock: nextStock,
        isLowStock,
        debtStockQty: nextDebtStockQty,
        nama_lower: prod.nama_lower || prod.name.toLowerCase(),
        updatedAt: serverTimestamp(),
      });
      updatedProduct = true;
    }

    transaction.delete(movRef);

    let wroteSummary = false;
    if (dailySummarySnap.exists() && revertQty > 0) {
      const existingSummary = dailySummarySnap.data() as Partial<DailySummary>;
      const curIn = Math.max(0, Number(existingSummary.totalItemsIn || 0));
      const inDelta = -Math.min(curIn, revertQty);
      if (inDelta !== 0) {
        transaction.set(
          dailySummaryRef,
          {
            dateKey: movData.dateKey,
            totalItemsIn: increment(inDelta),
            updatedAt: serverTimestamp(),
          },
          { merge: true },
        );
        wroteSummary = true;
      }
    }

    applyMetricsToTransaction(transaction, {
      writes: (updatedProduct ? 1 : 0) + (wroteSummary ? 1 : 0),
      deletes: 1,
      transactionsDelta: -1,
    });

    return {
      movementId,
      productName: movData.productName,
      revertedQty: revertQty,
    };
  });
}
