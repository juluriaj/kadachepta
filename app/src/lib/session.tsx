import { useQuery, useQueryClient } from '@tanstack/react-query';
import { router } from 'expo-router';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Platform } from 'react-native';

import {
  api, clientKind, forgetParentPin, getDeviceToken, getProfileId, hasStoredSignIn, loadStoredSession, markSignedIn,
  OfflineError, onAccountRequired, onSignedOut, refreshAfter401, setProfileId, storeTokens,
} from './api';
import { useI18n, type UiLanguage } from './i18n';
import { getEngine } from './player/engine';

export type Session = {
  authenticated: boolean;
  userId?: number;
  username?: string;
  email?: string | null;
  role?: string;
  permissions?: string[];
  uiLanguage?: UiLanguage;
  mfaRequired?: boolean;
  mfaEnrollmentRequired?: boolean;
  emailSignIn?: boolean;  // signed out or a guest: whether the server sends email sign-in codes
  googleSignIn?: boolean;  // signed out or a guest: whether "Continue with Google" is set up
};

export type Profile = {
  id: number;
  name: string;
  kind: 'adult' | 'child';
  ageBand: '3-5' | '6-8' | '9-12' | null;
  avatar: string;
  listeningLanguages: string[];
};

export type Household = {
  household: { id: number; name: string; moments: string[]; onboarded: boolean; hasParentPin: boolean };
  profiles: Profile[];
  account: { email: string | null; username: string | null; uiLanguage: UiLanguage; role: string };
  options: { ageBands: string[]; avatars: string[]; moments: string[]; listeningLanguages: string[] };
};

type SessionContext = {
  ready: boolean;
  session: Session;
  household: Household | undefined;
  profile: Profile | null;
  isStaff: boolean;
  isNarrator: boolean;
  isGuest: boolean;  // listening without an account
  startGuest: () => Promise<boolean>;
  selectProfile: (id: number | null) => Promise<void>;
  signIn: (body: Record<string, unknown>, path?: string) => Promise<Session>;
  signOut: () => Promise<void>;
  refresh: () => Promise<void>;
  changeLanguage: (language: UiLanguage) => Promise<void>;
};

const Context = createContext<SessionContext | null>(null);
// Editors and admins use the studio; narrators are listeners too (a household plus the Studio tab).
const STAFF_ROLES = new Set(['editor', 'admin']);
// Web pages that work signed out, so opening one doesn't start a guest.
const SIGNED_OUT_PAGES = /^\/(sign-in|studio|privacy|terms)(\/|$)/;

// For the few buttons that open a form: guests go to "create an account" first, so nothing they type is lost.
// Everything else is caught when the server answers "account-required".
export const askForAccount = () => router.push('/sign-in?for=account');

type Tokens = { accessToken?: string; refreshToken?: string };

async function keepTokens(result: Tokens) {
  if (result.accessToken && result.refreshToken) await storeTokens(result.accessToken, result.refreshToken);
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const { language: uiLanguage, setLanguage } = useI18n();
  const [loaded, setLoaded] = useState(false);
  const [selected, setSelected] = useState<number | null>(null);
  // A language picked on the sign-in screen, saved to the account once it signs in.
  const pickedLanguage = useRef<UiLanguage | null>(null);

  useEffect(() => {
    loadStoredSession().finally(() => {
      setSelected(getProfileId());
      setLoaded(true);
    });
  }, []);

  // Listening without signing in: the server keeps an account for this device, which signing up makes permanent.
  const guestRequest = useRef<Promise<Session> | null>(null);
  const requestGuest = useCallback(() => {
    guestRequest.current ??= (async () => {
      const guest = await api<Session & Tokens>('/api/auth/guest',
        { method: 'POST', body: { client: clientKind, uiLanguage: pickedLanguage.current ?? uiLanguage }, profile: false,
          timeoutMs: 8_000 });
      await keepTokens(guest);
      markSignedIn();
      return guest;
    })().finally(() => { guestRequest.current = null; });
    return guestRequest.current;
  }, [uiLanguage]);

  // Startup waits on this one, so it gives up quickly: an unreachable server leads to the sign-in screen,
  // where review builds can change the server address, instead of an endless spinner.
  const sessionQuery = useQuery({
    queryKey: ['session'], enabled: loaded, staleTime: 60_000,
    queryFn: async () => {
      const ask = () => api<Session>('/api/session', { profile: false, timeoutMs: 8_000 });
      let current = await ask();
      // Phones: the access token lasts 15 minutes, so most launches have to renew it first.
      if (!current.authenticated && await refreshAfter401()) current = await ask();
      if (current.authenticated) return current;
      if (hasStoredSignIn()) throw new OfflineError('Couldn’t renew the sign-in.');  // never replace it with a guest
      if (Platform.OS === 'web' && SIGNED_OUT_PAGES.test(window.location.pathname)) return current;
      return requestGuest().catch(() => current);
    },
  });
  const session = useMemo<Session>(() => sessionQuery.data ?? { authenticated: false }, [sessionQuery.data]);
  useEffect(() => {
    if (session.authenticated) markSignedIn();  // a restored session re-arms the one-time sign-out notice
  }, [session.authenticated]);
  const isStaff = STAFF_ROLES.has(session.role ?? '');
  const isGuest = session.role === 'guest';
  const householdQuery = useQuery({
    queryKey: ['household'], enabled: session.authenticated && !isStaff,
    queryFn: async () => {
      const household = await api<Household>('/api/household', { profile: false });
      // One profile: nobody to ask about. Set before any screen loads, because links open stories directly.
      const [only, ...others] = household.profiles;
      if (only && !others.length && getProfileId() !== only.id) await setProfileId(only.id);
      return household;
    },
  });

  useEffect(() => {
    const language = householdQuery.data?.account.uiLanguage ?? session.uiLanguage;
    if (language === 'en' || language === 'te') setLanguage(language);
  }, [householdQuery.data?.account.uiLanguage, session.uiLanguage, setLanguage]);

  const clearAll = useCallback(async () => {
    await storeTokens(null, null);
    await setProfileId(null);
    forgetParentPin();
    setSelected(null);
    queryClient.clear();
    queryClient.setQueryData(['session'], { authenticated: false });
  }, [queryClient]);

  useEffect(() => onSignedOut(() => { void clearAll(); }), [clearAll]);
  useEffect(() => onAccountRequired(askForAccount), []);

  const profile = useMemo(() => {
    const profiles = householdQuery.data?.profiles ?? [];
    return profiles.find((p) => p.id === selected) ?? (profiles.length === 1 ? profiles[0] : null);
  }, [householdQuery.data, selected]);

  const selectProfile = useCallback(async (id: number | null) => {
    // State first: setProfileId makes the id visible to the start screen at once, and if the tabs saw it before this
    // state they would send everyone straight back there, round and round (a single-profile household on a new device).
    setSelected(id);
    await setProfileId(id);
    await queryClient.invalidateQueries({ predicate: (q) => !['session', 'household'].includes(String(q.queryKey[0])) });
  }, [queryClient]);

  const value = useMemo<SessionContext>(() => ({
    ready: loaded && !sessionQuery.isLoading && (!session.authenticated || isStaff || !householdQuery.isLoading),
    session, household: householdQuery.data, profile, isStaff, isNarrator: session.role === 'narrator', isGuest, selectProfile,
    startGuest: async () => {
      try {
        queryClient.setQueryData(['session'], await requestGuest());
        return true;
      } catch {
        return false;
      }
    },
    signIn: async (body, path) => {
      const target = path ?? (body.code ? '/api/auth/otp/verify' : '/api/login');
      const device = target === '/api/login' ? getDeviceToken() : null;  // a remembered device skips the code
      // Phones: an access token past its 15 minutes wouldn't say which guest is signing up.
      if (isGuest) await refreshAfter401();
      const result = await api<Session & Tokens>(target,
        { method: 'POST', body: { ...body, client: clientKind, ...(device ? { deviceToken: device } : {}) }, profile: false });
      await keepTokens(result);
      markSignedIn();
      const picked = pickedLanguage.current;
      if (picked && result.authenticated && !STAFF_ROLES.has(result.role ?? '') && picked !== result.uiLanguage) {
        try {  // before the session is cached, so the app doesn't flip back to the account's old language
          await api('/api/me/preferences', { method: 'PATCH', profile: false, body: { uiLanguage: picked } });
          result.uiLanguage = picked;
        } catch {
          // Signing in matters more: the language can be changed again from the home screen.
        }
      }
      pickedLanguage.current = null;
      // Nothing the guest loaded (their home, their profile) belongs to the account that just signed in.
      queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== 'session' });
      queryClient.setQueryData(['session'], result);
      return result;
    },
    signOut: async () => {
      getEngine().stop();  // don't keep playing someone's story after they sign out
      try {
        await api('/api/logout', { method: 'POST', profile: false });
      } catch {
        // Offline or already signed out: signing out locally is what matters.
      } finally {
        await clearAll();
        if (Platform.OS === 'web') window.location.assign('/');
      }
    },
    refresh: async () => {
      await queryClient.invalidateQueries({ queryKey: ['session'] });
      await queryClient.invalidateQueries({ queryKey: ['household'] });
    },
    // Anyone can switch: it applies at once and is saved to the account (shared by the household's profiles).
    changeLanguage: async (language) => {
      setLanguage(language);
      if (!session.authenticated) {
        pickedLanguage.current = language;
        return;
      }
      if (isStaff) return;  // the studio is in English; staff accounts have no household preferences
      await api('/api/me/preferences', { method: 'PATCH', profile: false, body: { uiLanguage: language } });
      await queryClient.invalidateQueries({ queryKey: ['household'] });
    },
  }), [loaded, sessionQuery.isLoading, session, isStaff, isGuest, householdQuery.data, householdQuery.isLoading, profile,
    queryClient, clearAll, requestGuest, selectProfile, setLanguage]);

  return <Context.Provider value={value}>{children}</Context.Provider>;
}

export function useSession() {
  const context = useContext(Context);
  if (!context) throw new Error('useSession must be used inside SessionProvider');
  return context;
}

// For route guards. Right after sign-in, a screen can render before the provider has re-rendered with
// the new session, and a guard reading the old "signed out" value sent staff straight back to sign-in.
// The query cache is already up to date at that point, so guards read it first.
export function useGuardSession() {
  const context = useSession();
  const cached = useQueryClient().getQueryData<Session>(['session']);
  const session = cached ?? context.session;
  return { ...context, session, isStaff: STAFF_ROLES.has(session.role ?? ''), isNarrator: session.role === 'narrator' };
}
