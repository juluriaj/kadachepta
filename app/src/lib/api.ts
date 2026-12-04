import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';

// Web: served by the API itself, so same-origin requests carry the httpOnly session cookie.
// Native: bearer tokens (15-minute access + rotating refresh) kept in the OS keychain/keystore.
const IS_WEB = Platform.OS === 'web';
const DEFAULT_API_BASE = IS_WEB ? '' : (process.env.EXPO_PUBLIC_API_URL ?? 'http://10.0.2.2:8080');
// Review builds talk to the desktop on the home network, whose address can change; they let the address
// be set in the app so a new address doesn't need a new build. Store builds always use the built-in one.
export const CAN_CHANGE_SERVER = !IS_WEB && process.env.EXPO_PUBLIC_SERVER_PICKER === '1';
let apiBase = DEFAULT_API_BASE;
export const getApiBase = () => apiBase;

const ACCESS = 'kc.access';
const REFRESH = 'kc.refresh';
const PROFILE = 'kc.profile';
const SERVER = 'kc.server';
const DEVICE = 'kc.device';  // "remember this device" (staff): skips the authenticator code; kept across sign-outs

let accessToken: string | null = null;
let refreshToken: string | null = null;
let deviceToken: string | null = null;
let profileId: string | null = null;
let parentPin: { pin: string; until: number } | null = null;
let refreshing: Promise<boolean> | null = null;
const signedOutListeners = new Set<() => void>();
// Sign-out is announced once: clearing the app's data makes mounted screens refetch, and each of those 401s
// would otherwise announce it again (a loop that froze the tab). Signing in resets it.
let signedOut = false;
export function markSignedIn() {
  signedOut = false;
}

// Guests (listening without an account) tapped something that needs one: the server says so with this code.
const accountListeners = new Set<() => void>();
export function onAccountRequired(listener: () => void) {
  accountListeners.add(listener);
  return () => {
    accountListeners.delete(listener);
  };
}

export class ApiError extends Error {
  status: number;
  code?: string;
  body: Record<string, unknown>;
  diagnostics: string;
  constructor(status: number, body: Record<string, unknown>, method: string, path: string, requestId?: string | null) {
    super(String(body.error ?? body.detail ?? `Request failed (HTTP ${status})`));
    this.status = status;
    this.body = body;
    this.code = typeof body.code === 'string' ? body.code : undefined;
    this.diagnostics = `${method} ${path} → HTTP ${status}${requestId ? ` · request ${requestId}` : ''}`;
  }
}

export async function loadStoredSession() {
  if (CAN_CHANGE_SERVER) apiBase = (await AsyncStorage.getItem(SERVER)) ?? DEFAULT_API_BASE;
  profileId = await AsyncStorage.getItem(PROFILE);
  if (IS_WEB) return;
  accessToken = await SecureStore.getItemAsync(ACCESS);
  refreshToken = await SecureStore.getItemAsync(REFRESH);
  deviceToken = await SecureStore.getItemAsync(DEVICE);
}

// Web keeps the remembered device in an httpOnly cookie instead, so these do nothing there.
export const getDeviceToken = () => deviceToken;
export async function storeDeviceToken(token: string | null) {
  deviceToken = token;
  if (IS_WEB) return;
  if (token) await SecureStore.setItemAsync(DEVICE, token);
  else await SecureStore.deleteItemAsync(DEVICE);
}

// Sets the server address (null goes back to the built-in one). Sign-in belongs to a server, so it's dropped.
export async function setApiBase(url: string | null) {
  let next = url?.trim().replace(/\/+$/, '') || null;
  if (next && !/^https?:\/\//.test(next)) next = `http://${next}`;
  if (next?.startsWith('http://') && !/:\d+$/.test(next.slice(7))) next = `${next}:8080`; // the local stack's port
  apiBase = next ?? DEFAULT_API_BASE;
  if (next) await AsyncStorage.setItem(SERVER, next);
  else await AsyncStorage.removeItem(SERVER);
  await storeTokens(null, null);
  await storeDeviceToken(null);
  await setProfileId(null);
  return apiBase;
}

export async function storeTokens(access: string | null, refresh: string | null) {
  accessToken = access;
  refreshToken = refresh;
  if (IS_WEB) return;
  if (access && refresh) {
    await SecureStore.setItemAsync(ACCESS, access);
    await SecureStore.setItemAsync(REFRESH, refresh);
  } else {
    await SecureStore.deleteItemAsync(ACCESS);
    await SecureStore.deleteItemAsync(REFRESH);
  }
}

export async function setProfileId(id: number | null) {
  profileId = id == null ? null : String(id);
  if (profileId) await AsyncStorage.setItem(PROFILE, profileId);
  else await AsyncStorage.removeItem(PROFILE);
}

export function getProfileId() {
  return profileId ? Number(profileId) : null;
}

// The parent PIN is remembered for five minutes after it's entered, then asked again.
export function rememberParentPin(pin: string) {
  parentPin = { pin, until: Date.now() + 5 * 60 * 1000 };
}
export function hasRecentParentPin() {
  return !!parentPin && parentPin.until > Date.now();
}
export function forgetParentPin() {
  parentPin = null;
}

export function onSignedOut(listener: () => void) {
  signedOutListeners.add(listener);
  return () => {
    signedOutListeners.delete(listener);
  };
}

export const clientKind = IS_WEB ? 'web' : 'mobile';

// Android waits minutes on a connection to an address nobody answers (the desktop moved to a new address),
// and the app showed its startup spinner the whole time. Requests give up instead, with a clear message.
const DEFAULT_TIMEOUT_MS = 30_000;
export class OfflineError extends Error {}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (error) {
    const timedOut = controller.signal.aborted;
    throw new OfflineError(timedOut ? `No answer from ${apiBase} in ${Math.round(timeoutMs / 1000)} s.`
      : `Can't reach ${apiBase}: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    clearTimeout(timer);
  }
}

async function refreshAccess(): Promise<boolean> {
  if (!refreshToken) return false;
  refreshing ??= (async () => {
    try {
      const response = await fetchWithTimeout(`${apiBase}/api/auth/refresh`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken }),
      }, 10_000);
      if (!response.ok) {
        // Only a refused token ends the sign-in. A server restart or a busy moment doesn't.
        if (response.status === 401) await storeTokens(null, null);
        return false;
      }
      const body = await response.json();
      await storeTokens(body.accessToken, body.refreshToken);
      return true;
    } catch {
      return false; // offline: keep tokens and try again later
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

// For raw requests that can't go through api() (binary upload chunks).
export async function authHeaders(): Promise<Record<string, string>> {
  if (IS_WEB) return {};
  if (!accessToken) await refreshAccess();
  return accessToken ? { Authorization: `Bearer ${accessToken}` } : {};
}

// Phones: a sign-in is still stored, even if the server couldn't be asked about it just now.
export const hasStoredSignIn = () => !IS_WEB && !!refreshToken;

export async function refreshAfter401() {
  return !IS_WEB && refreshAccess();
}

type Options = { method?: string; body?: unknown; profile?: boolean; retry?: boolean; timeoutMs?: number };

export async function api<T = any>(path: string, { method = 'GET', body, profile = true, retry = true, timeoutMs }: Options = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (!IS_WEB && accessToken) headers.Authorization = `Bearer ${accessToken}`;
  if (profile && profileId) headers['X-Profile-Id'] = profileId;
  if (parentPin && parentPin.until > Date.now()) headers['X-Parent-Pin'] = parentPin.pin;
  const response = await fetchWithTimeout(`${apiBase}${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    credentials: IS_WEB ? 'same-origin' : 'omit',
  }, timeoutMs);
  if (response.status === 401 && !IS_WEB && retry && (await refreshAccess())) {
    return api<T>(path, { method, body, profile, retry: false, timeoutMs });
  }
  const text = await response.text();
  let data: any = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: text.slice(0, 200) };
  }
  if (!response.ok) {
    if (response.status === 403 && data.code === 'account-required') accountListeners.forEach((listener) => listener());
    if (response.status === 401 && !signedOut && !hasStoredSignIn()) {
      signedOut = true;
      signedOutListeners.forEach((listener) => listener());
    }
    if (response.status === 404 && data.error?.includes?.('profile')) await setProfileId(null);
    throw new ApiError(response.status, data, method, path, response.headers.get('x-request-id'));
  }
  return data as T;
}

// Sends a file as the whole request body (a book cover in the studio), with the same sign-in and error shape as api().
export async function apiSendFile<T = any>(path: string, file: Blob, contentType: string): Promise<T> {
  const headers = { Accept: 'application/json', 'Content-Type': contentType, ...(await authHeaders()) };
  const response = await fetchWithTimeout(`${apiBase}${path}`, {
    method: 'PUT', headers, body: file, credentials: IS_WEB ? 'same-origin' : 'omit',
  }, 120_000);
  const text = await response.text();
  let data: any = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: text.slice(0, 200) };
  }
  if (!response.ok) throw new ApiError(response.status, data, 'PUT', path, response.headers.get('x-request-id'));
  return data as T;
}

// Signed media paths come back relative on the API; native players need absolute URLs.
export function mediaUrl(path: string | null | undefined) {
  if (!path) return null;
  return path.startsWith('http') ? path : `${apiBase}${path}`;
}
