import {
  limit,
  onSnapshot,
  orderBy,
  query,
  type Unsubscribe,
} from './db';
import { trackReads } from './quotaTracker';
import { cacheActiveResellersFromList } from './resellerCache';
import {
  storeEmployeesCol,
  storeProductsCol,
  storeResellersCol,
} from './storeRefs';
import type { Employee, Product, Reseller } from '../types';

export const MASTER_PRODUCTS_CACHE_LIMIT = 300;
export const MASTER_RESELLERS_CACHE_LIMIT = 150;
export const MASTER_EMPLOYEES_CACHE_LIMIT = 200;

interface CacheChannel<T> {
  storeId: string;
  items: T[];
  loaded: boolean;
  reachedLimit: boolean;
  hasServerSync: boolean;
  unsubscribe: Unsubscribe | null;
  subscribers: Set<(items: T[], loading: boolean, reachedLimit: boolean) => void>;
}

const productChannels = new Map<string, CacheChannel<Product>>();
const resellerChannels = new Map<string, CacheChannel<Reseller>>();
const employeeChannels = new Map<string, CacheChannel<Employee>>();

function notifyChannel<T>(channel: CacheChannel<T>): void {
  const snapshotCopy = [...channel.items];
  for (const cb of channel.subscribers) {
    cb(snapshotCopy, !channel.loaded, channel.reachedLimit);
  }
}

export function subscribeStoreProducts(
  storeId: string,
  callback: (items: Product[], loading: boolean, reachedLimit: boolean) => void,
  onError?: (error: unknown) => void,
): () => void {
  if (!storeId) {
    callback([], false, false);
    return () => undefined;
  }

  let channel = productChannels.get(storeId);
  if (!channel) {
    channel = {
      storeId,
      items: [],
      loaded: false,
      reachedLimit: false,
      hasServerSync: false,
      unsubscribe: null,
      subscribers: new Set(),
    };
    productChannels.set(storeId, channel);

    const q = query(
      storeProductsCol(storeId),
      orderBy('name', 'asc'),
      limit(MASTER_PRODUCTS_CACHE_LIMIT),
    );

    const activeChannel = channel;
    activeChannel.unsubscribe = onSnapshot(
      q,
      (snap) => {
        if (!snap.metadata.fromCache) {
          if (!activeChannel.hasServerSync) {
            activeChannel.hasServerSync = true;
            trackReads(Math.max(1, snap.docs.length));
          } else {
            const delta = snap.docChanges().length;
            if (delta > 0) trackReads(delta);
          }
        }
        const items = snap.docs
          .map((d) => ({ id: d.id, ...d.data() }) as Product)
          .sort((a, b) => a.name.localeCompare(b.name, 'id'));
        activeChannel.items = items;
        activeChannel.loaded = true;
        activeChannel.reachedLimit = snap.docs.length >= MASTER_PRODUCTS_CACHE_LIMIT;
        notifyChannel(activeChannel);
      },
      (error) => {
        activeChannel.loaded = true;
        notifyChannel(activeChannel);
        onError?.(error);
      },
    );
  }

  channel.subscribers.add(callback);
  callback([...channel.items], !channel.loaded, channel.reachedLimit);

  return () => {
    channel?.subscribers.delete(callback);
  };
}

export function subscribeStoreResellers(
  storeId: string,
  callback: (items: Reseller[], loading: boolean, reachedLimit: boolean) => void,
  onError?: (error: unknown) => void,
): () => void {
  if (!storeId) {
    callback([], false, false);
    return () => undefined;
  }

  let channel = resellerChannels.get(storeId);
  if (!channel) {
    channel = {
      storeId,
      items: [],
      loaded: false,
      reachedLimit: false,
      hasServerSync: false,
      unsubscribe: null,
      subscribers: new Set(),
    };
    resellerChannels.set(storeId, channel);

    const q = query(
      storeResellersCol(storeId),
      orderBy('name', 'asc'),
      limit(MASTER_RESELLERS_CACHE_LIMIT),
    );

    const activeChannel = channel;
    activeChannel.unsubscribe = onSnapshot(
      q,
      (snap) => {
        if (!snap.metadata.fromCache) {
          if (!activeChannel.hasServerSync) {
            activeChannel.hasServerSync = true;
            trackReads(Math.max(1, snap.docs.length));
          } else {
            const delta = snap.docChanges().length;
            if (delta > 0) trackReads(delta);
          }
        }
        const items = snap.docs
          .map((d) => ({ id: d.id, ...d.data() }) as Reseller)
          .sort((a, b) => a.name.localeCompare(b.name, 'id'));
        activeChannel.items = items;
        activeChannel.loaded = true;
        activeChannel.reachedLimit = snap.docs.length >= MASTER_RESELLERS_CACHE_LIMIT;
        cacheActiveResellersFromList(storeId, items);
        notifyChannel(activeChannel);
      },
      (error) => {
        activeChannel.loaded = true;
        notifyChannel(activeChannel);
        onError?.(error);
      },
    );
  }

  channel.subscribers.add(callback);
  callback([...channel.items], !channel.loaded, channel.reachedLimit);

  return () => {
    channel?.subscribers.delete(callback);
  };
}

export function subscribeStoreEmployees(
  storeId: string,
  callback: (items: Employee[], loading: boolean, reachedLimit: boolean) => void,
  onError?: (error: unknown) => void,
): () => void {
  if (!storeId) {
    callback([], false, false);
    return () => undefined;
  }

  let channel = employeeChannels.get(storeId);
  if (!channel) {
    channel = {
      storeId,
      items: [],
      loaded: false,
      reachedLimit: false,
      hasServerSync: false,
      unsubscribe: null,
      subscribers: new Set(),
    };
    employeeChannels.set(storeId, channel);

    const q = query(
      storeEmployeesCol(storeId),
      orderBy('name', 'asc'),
      limit(MASTER_EMPLOYEES_CACHE_LIMIT),
    );

    const activeChannel = channel;
    activeChannel.unsubscribe = onSnapshot(
      q,
      (snap) => {
        if (!snap.metadata.fromCache) {
          if (!activeChannel.hasServerSync) {
            activeChannel.hasServerSync = true;
            trackReads(Math.max(1, snap.docs.length));
          } else {
            const delta = snap.docChanges().length;
            if (delta > 0) trackReads(delta);
          }
        }
        const items = snap.docs
          .map((d) => ({ id: d.id, ...d.data() }) as Employee)
          .sort((a, b) => a.name.localeCompare(b.name, 'id'));
        activeChannel.items = items;
        activeChannel.loaded = true;
        activeChannel.reachedLimit = snap.docs.length >= MASTER_EMPLOYEES_CACHE_LIMIT;
        notifyChannel(activeChannel);
      },
      (error) => {
        activeChannel.loaded = true;
        notifyChannel(activeChannel);
        onError?.(error);
      },
    );
  }

  channel.subscribers.add(callback);
  callback([...channel.items], !channel.loaded, channel.reachedLimit);

  return () => {
    channel?.subscribers.delete(callback);
  };
}

export function getCachedStoreProducts(storeId: string): Product[] {
  return [...(productChannels.get(storeId)?.items || [])];
}

export function getCachedStoreResellers(storeId: string): Reseller[] {
  return [...(resellerChannels.get(storeId)?.items || [])];
}

export function getCachedStoreEmployees(storeId: string): Employee[] {
  return [...(employeeChannels.get(storeId)?.items || [])];
}

export function clearMasterDataCaches(): void {
  for (const ch of productChannels.values()) {
    ch.unsubscribe?.();
    ch.subscribers.clear();
  }
  productChannels.clear();

  for (const ch of resellerChannels.values()) {
    ch.unsubscribe?.();
    ch.subscribers.clear();
  }
  resellerChannels.clear();

  for (const ch of employeeChannels.values()) {
    ch.unsubscribe?.();
    ch.subscribers.clear();
  }
  employeeChannels.clear();
}
