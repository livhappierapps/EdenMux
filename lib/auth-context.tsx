import React, { createContext, useContext, useState, useEffect, useMemo, useCallback, ReactNode } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Alert, Platform } from 'react-native';
import { getApiUrl, fetchWithTimeout, queryClient, requestErrorMessage } from '@/lib/query-client';

// RevenueCat calls run one after another, off to the side: a slow store must not
// hold up launch or sign-in, and a log out must not overtake a log in.
let rcQueue: Promise<void> = Promise.resolve();

function syncRevenueCat(userId: string | null): void {
  if (Platform.OS === 'web') return;
  rcQueue = rcQueue.then(async () => {
    try {
      const Purchases = (await import('react-native-purchases')).default;
      if (userId) {
        if ((await Purchases.getAppUserID()) === userId) return;
        await Purchases.logIn(userId);
      } else {
        await Purchases.logOut();
      }
    } catch {
      console.warn(`[RevenueCat] ${userId ? 'logIn' : 'logOut'} failed.`);
    }
    // Purchases belong to an account. Drop what was loaded for the last one.
    await queryClient.resetQueries({ queryKey: ['revenuecat', 'customer-info'] }).catch(() => {});
  });
}

const AUTH_KEY = 'edenmux_user_v2';

export interface AuthUser {
  userId: string;
  email: string | null;
  fullName: string | null;
  authType: 'apple' | 'email';
  token?: string;
  _p?: boolean;
}

interface AuthContextValue {
  isAuthenticated: boolean;
  isLoading: boolean;
  user: AuthUser | null;
  signInWithApple: () => Promise<void>;
  signInWithEmail: (email: string, password: string) => Promise<void>;
  registerWithEmail: (email: string, password: string, username?: string, k?: string) => Promise<void>;
  /** Resolves to null when the code was applied, otherwise to the reason it wasn't. */
  redeemCode: (code: string) => Promise<string | null>;
  signOut: () => Promise<void>;
  isAppleSignInAvailable: boolean;
  authError: string | null;
  clearAuthError: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

async function postJson(
  route: string,
  body: unknown,
  token?: string,
  timeoutMs?: number,
): Promise<{ ok: boolean; status: number; data: any }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', 'expo-platform': Platform.OS };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetchWithTimeout(new URL(route, getApiUrl()).toString(), {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  }, timeoutMs);
  // A proxy or a crashed server can answer with HTML. That is not a network error.
  let data: any = null;
  try { data = JSON.parse(await res.text()); } catch (e) { if (!(e instanceof SyntaxError)) throw e; }
  return { ok: res.ok && !!data, status: res.status, data: data ?? {} };
}

/** Keeps the session for next launch. Failing to save must not undo a sign-in. */
async function storeUser(user: AuthUser): Promise<void> {
  const data = JSON.stringify(user);
  if (Platform.OS !== 'web') {
    try {
      const SecureStore = await import('expo-secure-store');
      await SecureStore.setItemAsync(AUTH_KEY, data);
      return;
    } catch {}
  }
  try {
    await AsyncStorage.setItem(AUTH_KEY, data);
  } catch {
    console.warn('[auth] Could not save the session on this device.');
  }
}

async function getStoredUser(): Promise<AuthUser | null> {
  try {
    let stored: string | null = null;
    if (Platform.OS !== 'web') {
      try {
        const SecureStore = await import('expo-secure-store');
        stored = await SecureStore.getItemAsync(AUTH_KEY);
      } catch {}
    }
    if (!stored) {
      stored = await AsyncStorage.getItem(AUTH_KEY);
    }
    if (stored) return JSON.parse(stored);
  } catch {}
  return null;
}

async function clearStoredUser(): Promise<void> {
  try {
    if (Platform.OS !== 'web') {
      try {
        const SecureStore = await import('expo-secure-store');
        await SecureStore.deleteItemAsync(AUTH_KEY);
      } catch {}
    }
    await AsyncStorage.removeItem(AUTH_KEY);
  } catch {}
}

const LAUNCH_TIMEOUT_MS = 8000;

/**
 * The refreshed user, 'invalid' if the server says the session is over, or
 * 'unknown' if it couldn't be asked. Only 'invalid' may sign someone out.
 */
async function verifyEmailToken(token: string): Promise<AuthUser | 'invalid' | 'unknown'> {
  try {
    const { ok, data } = await postJson('/api/auth/verify', { token }, undefined, LAUNCH_TIMEOUT_MS);
    if (ok && data.valid && data.user) {
      return { ...data.user, authType: 'email', token, _p: !!data.user._p };
    }
    if (ok && data.valid === false) return 'invalid';
  } catch {}
  return 'unknown';
}

// The server takes the account from the token. Servers from before that change
// still need it in the body; it can go once none are running.
const legacyId = (id: string) => id.toLowerCase().trim();

/** Whether the account has invite-code access, or null if it couldn't be checked. */
async function fetchExt(token: string, id: string): Promise<boolean | null | 'invalid'> {
  try {
    const { ok, status, data } = await postJson('/api/sys/chk', { id: legacyId(id) }, token, LAUNCH_TIMEOUT_MS);
    if (status === 401) return 'invalid';
    if (ok) return !!data.p;
  } catch {}
  return null;
}

type Restored = { user: AuthUser } | { error: string } | null;

const SESSION_ENDED = 'Your session has ended. Please sign in again.';

async function restoreSession(): Promise<Restored> {
  const stored = await getStoredUser();
  if (!stored) return null;
  // Every server call needs a token. Older builds could save an Apple sign-in
  // without one, which left the app open but Eden refusing every message.
  if (!stored.token) return { error: SESSION_ENDED };

  if (stored.authType === 'email') {
    const verified = await verifyEmailToken(stored.token);
    if (verified === 'invalid') return { error: SESSION_ENDED };
    return { user: verified === 'unknown' ? stored : verified };
  }

  if (Platform.OS === 'ios') {
    try {
      const AppleAuth = await import('expo-apple-authentication');
      const state = await AppleAuth.getCredentialStateAsync(stored.userId);
      const { REVOKED, NOT_FOUND } = AppleAuth.AppleAuthenticationCredentialState;
      if (state === REVOKED || state === NOT_FOUND) {
        return { error: 'Session revoked. Please sign in again.' };
      }
    } catch {
      // Couldn't ask Apple (offline). Keep the session.
    }
  }
  const access = await fetchExt(stored.token, stored.userId);
  if (access === 'invalid') return { error: SESSION_ENDED };
  return { user: access === null ? stored : { ...stored, _p: access } };
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isAppleSignInAvailable, setIsAppleSignInAvailable] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  const startSession = useCallback(async (next: AuthUser) => {
    await storeUser(next);
    setUser(next);
    syncRevenueCat(next.userId);
  }, []);

  useEffect(() => {
    (async () => {
      try {
        if (Platform.OS === 'ios') {
          const AppleAuth = await import('expo-apple-authentication');
          setIsAppleSignInAvailable(await AppleAuth.isAvailableAsync());
        }
      } catch {}
      try {
        const restored = await restoreSession();
        if (restored && 'user' in restored) {
          await startSession(restored.user);
        } else if (restored) {
          await clearStoredUser();
          setAuthError(restored.error);
        }
      } catch {}
      setIsLoading(false);
    })();
  }, [startSession]);

  const signInWithApple = useCallback(async () => {
    setAuthError(null);
    if (Platform.OS !== 'ios') {
      setAuthError('Apple Sign In requires iOS. Use email to sign in on this device.');
      return;
    }

    let credential;
    try {
      const AppleAuth = await import('expo-apple-authentication');
      credential = await AppleAuth.signInAsync({
        requestedScopes: [
          AppleAuth.AppleAuthenticationScope.FULL_NAME,
          AppleAuth.AppleAuthenticationScope.EMAIL,
        ],
      });
    } catch (e: any) {
      if (e?.code === 'ERR_REQUEST_CANCELED') return;
      setAuthError('Apple Sign In failed. Please try again.');
      return;
    }
    if (!credential.identityToken) {
      setAuthError('Apple did not return a sign-in token. Please try again.');
      return;
    }

    try {
      const { ok, data } = await postJson('/api/auth/apple', { identityToken: credential.identityToken });
      if (!ok || !data.token) {
        setAuthError(data.error || 'The server could not complete Apple Sign In. Please try again.');
        return;
      }
      // A server without the `_p` field in this reply needs the separate check.
      const access = typeof data._p === 'boolean' ? data._p : await fetchExt(data.token, credential.user);
      await startSession({
        userId: credential.user,
        email: credential.email || null,
        fullName: credential.fullName
          ? [credential.fullName.givenName, credential.fullName.familyName].filter(Boolean).join(' ') || null
          : null,
        authType: 'apple',
        token: data.token,
        _p: access === true,
      });
    } catch (e) {
      setAuthError(requestErrorMessage(e));
    }
  }, [startSession]);

  const signInWithEmail = useCallback(async (email: string, password: string) => {
    setAuthError(null);
    try {
      const { ok, data } = await postJson('/api/auth/login', { email, password });
      if (!ok || !data.token || !data.user) {
        setAuthError(data.error || 'Sign in failed. Please try again.');
        return;
      }
      await startSession({ ...data.user, authType: 'email', token: data.token, _p: !!data.user._p });
    } catch (e) {
      setAuthError(requestErrorMessage(e));
    }
  }, [startSession]);

  const registerWithEmail = useCallback(async (email: string, password: string, username?: string, k?: string) => {
    setAuthError(null);
    try {
      const { ok, data } = await postJson('/api/auth/register', { email, password, username, ...(k ? { k } : {}) });
      if (!ok || !data.token || !data.user) {
        setAuthError(data.error || 'Registration failed. Please try again.');
        return;
      }
      await startSession({ ...data.user, authType: 'email', token: data.token, _p: !!data.user._p });
      if (data.codeRejected) {
        Alert.alert('Invite code not applied', "Your account is ready, but that invite code wasn't accepted. You can try it again in Eden's settings.");
      }
    } catch (e) {
      setAuthError(requestErrorMessage(e));
    }
  }, [startSession]);

  const redeemCode = useCallback(async (code: string): Promise<string | null> => {
    if (!user?.token) return 'Sign out and back in, then try the code again.';
    try {
      const { ok, status, data } = await postJson('/api/sys/key', { k: code, id: legacyId(user.email || user.userId) }, user.token);
      if (ok && data.ok) {
        const updated = { ...user, _p: true };
        await storeUser(updated);
        setUser(current => (current?.userId === updated.userId ? { ...current, _p: true } : current));
        return null;
      }
      if (ok) return "That code isn't right.";
      if (status === 401) return 'Your session has ended. Sign out and back in, then try the code again.';
      return data.error || 'Could not check that code right now. Please try again.';
    } catch (e) {
      return requestErrorMessage(e);
    }
  }, [user]);

  const signOut = useCallback(async () => {
    setUser(null);
    syncRevenueCat(null);
    await clearStoredUser();
  }, []);

  const clearAuthError = useCallback(() => setAuthError(null), []);

  const value = useMemo(() => ({
    isAuthenticated: !!user,
    isLoading,
    user,
    signInWithApple,
    signInWithEmail,
    registerWithEmail,
    redeemCode,
    signOut,
    isAppleSignInAvailable,
    authError,
    clearAuthError,
  }), [user, isLoading, signInWithApple, signInWithEmail, registerWithEmail, redeemCode, signOut, isAppleSignInAvailable, authError, clearAuthError]);

  return (
    <AuthContext.Provider value={value}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used within an AuthProvider');
  return context;
}
