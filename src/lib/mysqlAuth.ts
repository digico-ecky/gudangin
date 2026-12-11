export interface AppAuthUser {
  uid: string;
  email: string;
  displayName: string;
  username: string;
  getIdToken: () => Promise<string>;
}

export interface AppAuthInstance {
  currentUser: AppAuthUser | null;
}

type AuthListener = (user: AppAuthUser | null) => void;

// Active session hydrated from HttpOnly cookie via /api/auth/me
let activeToken = '';
let activeUser: AppAuthUser | null = null;
let sessionHydrated = false;
let sessionHydrationPromise: Promise<void> | null = null;

const authStateListeners = new Set<AuthListener>();
const idTokenListeners = new Set<AuthListener>();

function buildAuthUser(
  user: { uid: string; email: string; displayName: string; username: string },
  token: string,
): AppAuthUser {
  const tokenCopy = token;
  return {
    uid: user.uid,
    email: user.email,
    displayName: user.displayName,
    username: user.username,
    getIdToken: async () => activeToken || tokenCopy,
  };
}

function hydrateSession(): Promise<void> {
  if (sessionHydrated) return Promise.resolve();
  if (sessionHydrationPromise) return sessionHydrationPromise;

  sessionHydrationPromise = (async () => {
    try {
      const res = await fetch('/api/auth/me', {
        method: 'GET',
        credentials: 'same-origin',
      });
      if (!res.ok) {
        activeToken = '';
        activeUser = null;
        return;
      }
      const payload = (await res.json().catch(() => ({}))) as {
        token?: string;
        user?: { uid: string; email: string; displayName?: string; username: string };
      };
      if (payload.token && payload.user?.uid) {
        activeToken = payload.token;
        activeUser = buildAuthUser(
          {
            uid: payload.user.uid,
            email: payload.user.email,
            displayName: payload.user.displayName || payload.user.username,
            username: payload.user.username,
          },
          payload.token,
        );
      } else {
        activeToken = '';
        activeUser = null;
      }
    } catch {
      activeToken = '';
      activeUser = null;
    } finally {
      sessionHydrated = true;
      sessionHydrationPromise = null;
    }
  })();

  return sessionHydrationPromise;
}

export const auth: AppAuthInstance = {
  get currentUser() {
    return activeUser;
  },
};

export function getAuthBearerToken(): string {
  return activeToken;
}

function notifyAuthListeners(): void {
  for (const cb of idTokenListeners) {
    try {
      cb(activeUser);
    } catch {
      // Ignore listener error
    }
  }
  for (const cb of authStateListeners) {
    try {
      cb(activeUser);
    } catch {
      // Ignore listener error
    }
  }
}

export function onAuthStateChanged(
  _authInstance: AppAuthInstance,
  callback: AuthListener,
): () => void {
  authStateListeners.add(callback);
  if (sessionHydrated) {
    queueMicrotask(() => callback(activeUser));
  } else {
    void hydrateSession().then(() => {
      if (authStateListeners.has(callback)) {
        callback(activeUser);
      }
    });
  }
  return () => {
    authStateListeners.delete(callback);
  };
}

export function onIdTokenChanged(
  _authInstance: AppAuthInstance,
  callback: AuthListener,
): () => void {
  idTokenListeners.add(callback);
  if (sessionHydrated) {
    queueMicrotask(() => callback(activeUser));
  } else {
    void hydrateSession().then(() => {
      if (idTokenListeners.has(callback)) {
        callback(activeUser);
      }
    });
  }
  return () => {
    idTokenListeners.delete(callback);
  };
}

export async function signInWithCredentialsApi(
  username: string,
  password: string,
): Promise<AppAuthUser> {
  const res = await fetch('/api/auth/login', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });

  const payload = (await res.json().catch(() => ({}))) as {
    token?: string;
    user?: { uid: string; email: string; displayName: string; username: string };
    code?: string;
    error?: string;
  };

  if (!res.ok || !payload.token || !payload.user) {
    const err = new Error(payload.error || 'Username atau password salah.');
    (err as Error & { code?: string }).code = payload.code || 'auth/invalid-credential';
    throw err;
  }

  activeToken = payload.token;
  activeUser = buildAuthUser(payload.user, payload.token);
  sessionHydrated = true;
  notifyAuthListeners();
  return activeUser;
}

export async function reauthenticateUserApi(password: string): Promise<void> {
  const res = await fetch('/api/auth/reauthenticate', {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      ...(activeToken ? { Authorization: `Bearer ${activeToken}` } : {}),
    },
    body: JSON.stringify({ password }),
  });
  const payload = (await res.json().catch(() => ({}))) as {
    code?: string;
    error?: string;
  };
  if (!res.ok) {
    const err = new Error(payload.error || 'Password salah.');
    (err as Error & { code?: string }).code = payload.code || 'auth/wrong-password';
    throw err;
  }
}

export async function createSecondaryUserAccount(
  email: string,
  password: string,
): Promise<string> {
  const res = await fetch('/api/auth/create-user', {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      ...(activeToken ? { Authorization: `Bearer ${activeToken}` } : {}),
    },
    body: JSON.stringify({ email, password }),
  });
  const payload = (await res.json().catch(() => ({}))) as {
    uid?: string;
    code?: string;
    error?: string;
  };
  if (!res.ok || !payload.uid) {
    const err = new Error(payload.error || 'Gagal membuat akun pengguna.');
    (err as Error & { code?: string }).code = payload.code || 'auth/error';
    throw err;
  }
  return payload.uid;
}

export async function updatePassword(
  _user: AppAuthUser,
  newPassword: string,
): Promise<void> {
  const res = await fetch('/api/auth/update-password', {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      ...(activeToken ? { Authorization: `Bearer ${activeToken}` } : {}),
    },
    body: JSON.stringify({ newPassword }),
  });
  const payload = (await res.json().catch(() => ({}))) as {
    code?: string;
    error?: string;
  };
  if (!res.ok) {
    const err = new Error(payload.error || 'Gagal memperbarui password.');
    (err as Error & { code?: string }).code = payload.code || 'auth/error';
    throw err;
  }
}

export async function signOut(_authInstance?: AppAuthInstance): Promise<void> {
  try {
    await fetch('/api/auth/logout', {
      method: 'POST',
      credentials: 'same-origin',
    });
  } catch {
    // Ignore network error on logout
  }
  activeToken = '';
  activeUser = null;
  sessionHydrated = true;
  notifyAuthListeners();
}
