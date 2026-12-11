import type { AdminDeviceSession } from '../types';

const DEVICE_ID_STORAGE_KEY = 'stokku_device_id';
const ADMIN_TAB_SESSION_KEY = 'gudangin_admin_tab_session_id';
const ADMIN_TAB_ALIVE_KEY = 'gudangin_admin_tab_auth_alive';

export const ADMIN_MAX_DEVICES = 3;
export const ADMIN_SESSION_TTL_MS = 15 * 60 * 1000;
export const ADMIN_HEARTBEAT_INTERVAL_MS = 4 * 60 * 1000;
export const ADMIN_VISIBLE_SLEEP_THRESHOLD_MS = 2 * 60 * 1000;
export const ADMIN_BACKGROUND_SLEEP_THRESHOLD_MS = 20 * 60 * 1000;

function generateUuidFallback(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const part = () => Math.random().toString(36).slice(2, 10);
  return `dev-${Date.now().toString(36)}-${part()}-${part()}`;
}

export function getOrCreateDeviceId(): string {
  try {
    const existing = window.localStorage.getItem(DEVICE_ID_STORAGE_KEY);
    if (existing && existing.trim().length >= 8) {
      return existing.trim().slice(0, 80);
    }
    const created = generateUuidFallback().slice(0, 80);
    window.localStorage.setItem(DEVICE_ID_STORAGE_KEY, created);
    return created;
  } catch {
    return generateUuidFallback().slice(0, 80);
  }
}

export function getOrCreateAdminTabSessionId(): string {
  try {
    const existing = window.sessionStorage.getItem(ADMIN_TAB_SESSION_KEY);
    if (existing && existing.trim().length >= 8) {
      return existing.trim().slice(0, 80);
    }
    const created = `adm-${generateUuidFallback()}`.slice(0, 80);
    window.sessionStorage.setItem(ADMIN_TAB_SESSION_KEY, created);
    return created;
  } catch {
    return `adm-${generateUuidFallback()}`.slice(0, 80);
  }
}

export function rotateAdminTabSessionId(): string {
  const created = `adm-${generateUuidFallback()}`.slice(0, 80);
  try {
    window.sessionStorage.setItem(ADMIN_TAB_SESSION_KEY, created);
  } catch {
    // Ignore storage quota errors
  }
  return created;
}

export function markAdminTabAuthAlive(): void {
  try {
    window.sessionStorage.setItem(ADMIN_TAB_ALIVE_KEY, '1');
  } catch {
    // Ignore storage errors
  }
}

export function hasAdminTabAuthAlive(): boolean {
  try {
    return window.sessionStorage.getItem(ADMIN_TAB_ALIVE_KEY) === '1';
  } catch {
    return false;
  }
}

export function clearAdminTabAuthState(): void {
  try {
    window.sessionStorage.removeItem(ADMIN_TAB_ALIVE_KEY);
  } catch {
    // Ignore storage errors
  }
}

export function getDeviceShortLabel(): string {
  try {
    const ua = navigator.userAgent || '';
    const isMobile = /Android|iPhone|iPad|Mobile/i.test(ua);
    let browser = 'Browser';
    if (/Edg/i.test(ua)) browser = 'Edge';
    else if (/Chrome|CriOS/i.test(ua)) browser = 'Chrome';
    else if (/Firefox|FxiOS/i.test(ua)) browser = 'Firefox';
    else if (/Safari/i.test(ua)) browser = 'Safari';

    let os = 'Desktop';
    if (/Android/i.test(ua)) os = 'Android';
    else if (/iPhone|iPad/i.test(ua)) os = 'iOS';
    else if (/Windows/i.test(ua)) os = 'Windows';
    else if (/Mac OS/i.test(ua)) os = 'macOS';
    else if (/Linux/i.test(ua)) os = 'Linux';

    return `${isMobile ? 'HP/Tab' : 'PC'} · ${browser} (${os})`.slice(0, 80);
  } catch {
    return 'Perangkat Web';
  }
}

export function pruneAndNormalizeAdminSessions(
  raw: unknown,
  nowMs = Date.now(),
): AdminDeviceSession[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const valid: AdminDeviceSession[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Partial<AdminDeviceSession>;
    const sessionId =
      typeof obj.sessionId === 'string' ? obj.sessionId.trim().slice(0, 80) : '';
    const deviceLabel =
      typeof obj.deviceLabel === 'string' && obj.deviceLabel.trim().length > 0
        ? obj.deviceLabel.trim().slice(0, 80)
        : 'Perangkat Web';
    const startedAt = Number(obj.startedAt || 0);
    const lastSeenAt = Number(obj.lastSeenAt || 0);
    if (
      sessionId.length < 8 ||
      !/^[a-zA-Z0-9._-]+$/.test(sessionId) ||
      !Number.isFinite(startedAt) ||
      startedAt <= 0 ||
      !Number.isFinite(lastSeenAt) ||
      lastSeenAt <= 0
    ) {
      continue;
    }
    if (nowMs - lastSeenAt > ADMIN_SESSION_TTL_MS) {
      continue;
    }
    if (seen.has(sessionId)) continue;
    seen.add(sessionId);
    valid.push({
      sessionId,
      deviceLabel,
      startedAt: Math.floor(startedAt),
      lastSeenAt: Math.floor(lastSeenAt),
    });
  }
  return valid.sort((a, b) => a.startedAt - b.startedAt).slice(-ADMIN_MAX_DEVICES);
}

export function summarizeAdminSessions(sessions: AdminDeviceSession[]): {
  activeDeviceId: string;
  activeDeviceLabel: string;
} {
  if (sessions.length === 0) {
    return { activeDeviceId: '', activeDeviceLabel: '' };
  }
  const latest = sessions[sessions.length - 1];
  if (sessions.length === 1) {
    return {
      activeDeviceId: latest.sessionId,
      activeDeviceLabel: latest.deviceLabel.slice(0, 80),
    };
  }
  return {
    activeDeviceId: latest.sessionId,
    activeDeviceLabel: `${sessions.length}/${ADMIN_MAX_DEVICES} perangkat (${sessions
      .map((s) => s.deviceLabel)
      .join(', ')})`.slice(0, 80),
  };
}

export function sendAdminSessionKeepaliveRelease(params: {
  uid: string;
  idToken: string;
  sessionId: string;
  knownSessions: AdminDeviceSession[];
}): void {
  const { uid, idToken, sessionId } = params;
  if (!uid || !idToken || !sessionId) return;
  try {
    void fetch('/api/auth/keepalive-release', {
      method: 'POST',
      keepalive: true,
      headers: {
        Authorization: `Bearer ${idToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ sessionId }),
    });
  } catch {
    // Ignore unload network errors; stale TTL cleans up automatically
  }
}
