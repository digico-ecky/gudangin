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

// Held strictly in JS memory (never localStorage or sessionStorage)
let activeToken = '';
let activeUser: AppAuthUser | null = null;

const authStateListeners = new Set<AuthListener>();
const idTokenListeners = new Set<AuthListener>();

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
  queueMicrotask(() => callback(activeUser));
  return () => {
    authStateListeners.delete(callback);
  };
}

export function onIdTokenChanged(
  _authInstance: AppAuthInstance,
  callback: AuthListener,
): () => void {
  idTokenListeners.add(callback);
  queueMicrotask(() => callback(activeUser));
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
  const tokenCopy = payload.token;
  activeUser = {
    uid: payload.user.uid,
    email: payload.user.email,
    displayName: payload.user.displayName,
    username: payload.user.username,
    getIdToken: async () => activeToken || tokenCopy,
  };
  notifyAuthListeners();
  return activeUser;
}

export async function reauthenticateUserApi(password: string): Promise<void> {
  const res = await fetch('/api/auth/reauthenticate', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${activeToken}`,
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
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${activeToken}`,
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
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${activeToken}`,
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
  activeToken = '';
  activeUser = null;
  notifyAuthListeners();
}
