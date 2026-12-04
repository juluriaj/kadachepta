import Ionicons from '@expo/vector-icons/Ionicons';
import { router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { Image, KeyboardAvoidingView, Platform, Pressable, ScrollView, View } from 'react-native';

import { LanguageSwitch } from '@/components/LanguageSwitch';
import { Button, Field, Logo, Screen, Text, useColors, Wordmark } from '@/components/ui';
import { api, ApiError, CAN_CHANGE_SERVER, getApiBase, setApiBase, storeDeviceToken } from '@/lib/api';
import { useI18n, type TranslationKey } from '@/lib/i18n';
import { useSession } from '@/lib/session';
import { space } from '@/lib/theme';

type Step = 'email' | 'code' | 'password' | 'create' | 'mfa';
const GOOGLE_PROBLEMS = ['cancelled', 'expired', 'failed', 'unverified', 'disabled'];

export default function SignIn() {
  const { t } = useI18n();
  const colors = useColors();
  const { signIn, session, isGuest, refresh } = useSession();
  // Email codes only when the server sends email (the pilot doesn't): otherwise everyone uses a password.
  const emailSignIn = session.emailSignIn === true;
  // Google sign-in is a web round trip for now; the phone apps get it with their own builds.
  const googleSignIn = session.googleSignIn === true && Platform.OS === 'web';
  const { google, for: reason } = useLocalSearchParams<{ google?: string; for?: string }>();
  const forAccount = reason === 'account';  // a guest tapped something that needs an account
  const [step, setStep] = useState<Step>(session.mfaRequired || session.mfaEnrollmentRequired ? 'mfa'
    : emailSignIn ? 'email' : forAccount ? 'create' : 'password');
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const [secret, setSecret] = useState<string | null>(null);
  const [remember, setRemember] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(
    google ? t(`signin.google.${GOOGLE_PROBLEMS.includes(google) ? google : 'failed'}` as TranslationKey) : null);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };

  const finish = (result: { mfaRequired?: boolean; mfaEnrollmentRequired?: boolean }) => run(async () => {
    if (result.mfaEnrollmentRequired) {
      const setup = await api<{ secret: string }>('/api/auth/totp/setup', { method: 'POST', body: {}, profile: false });
      setSecret(setup.secret);
      setStep('mfa');
    } else if (result.mfaRequired) {
      setStep('mfa');
    } else {
      router.replace('/');
    }
  });

  return (
    <Screen brand={false}>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1 }}>
        <ScrollView contentContainerStyle={{ flexGrow: 1, justifyContent: 'center', gap: space.xl, paddingVertical: space.xxl,
          maxWidth: 440, width: '100%', alignSelf: 'center' }} keyboardShouldPersistTaps="handled">
          <View style={{ alignItems: 'center', gap: space.sm }}>
            <View style={{ alignSelf: 'flex-end' }}><LanguageSwitch /></View>
            <Logo size={128} />
            <Wordmark size={30} />
            <Text muted>{t('app.tagline')}</Text>
          </View>

          {forAccount && step === 'create' ? <Text style={{ textAlign: 'center' }}>{t('guest.why')}</Text> : null}

          {step === 'email' || step === 'code' ? (
            <View style={{ gap: space.lg }}>
              <Text variant="display">{t('signin.title')}</Text>
              <Text muted>{step === 'email' ? t('signin.subtitle') : t('signin.codeSent', { email })}</Text>
              {step === 'email' ? (
                <>
                  <Field label={t('signin.email')} value={email} onChangeText={setEmail} autoCapitalize="none" autoComplete="email"
                    keyboardType="email-address" inputMode="email" onSubmitEditing={() => void sendCode()} />
                  <Button title={t('signin.sendCode')} loading={busy} disabled={!email.includes('@')} onPress={() => void sendCode()} />
                </>
              ) : (
                <>
                  <Field label={t('signin.code')} value={code} onChangeText={(v) => setCode(v.replace(/\D/g, '').slice(0, 6))}
                    keyboardType="number-pad" autoComplete="one-time-code" textContentType="oneTimeCode" maxLength={6} />
                  <Button title={t('signin.verify')} loading={busy} disabled={code.length !== 6}
                    onPress={() => run(async () => finish(await signIn({ email, code })))} />
                  <Button title={t('signin.changeEmail')} kind="ghost" onPress={() => { setStep('email'); setCode(''); }} />
                </>
              )}
            </View>
          ) : null}

          {step === 'password' ? (
            <View style={{ gap: space.lg }}>
              {emailSignIn ? <Text variant="title">{t('signin.staffTitle')}</Text> : (
                <>
                  <Text variant="display">{t('signin.title')}</Text>
                  <Text muted>{t('signin.passwordSubtitle')}</Text>
                </>
              )}
              {googleSignIn ? <GoogleButton /> : null}
              <Field label={t('signin.username')} value={username} onChangeText={setUsername} autoCapitalize="none" autoCorrect={false}
                autoComplete="username" />
              <Field label={t('signin.password')} value={password} onChangeText={setPassword} secureTextEntry autoComplete="password"
                onSubmitEditing={() => run(async () => finish(await signIn({ username, password })))} />
              <Button title={t('signin.verify')} loading={busy} disabled={!username || !password}
                onPress={() => run(async () => finish(await signIn({ username, password })))} />
              <Text variant="small" muted>{t('signin.forgot')}</Text>
              <Button title={t('signin.createAccount')} kind="ghost" onPress={() => { setError(null); setStep('create'); }} />
              {emailSignIn ? <Button title={t('signin.useEmail')} kind="ghost" onPress={() => { setError(null); setStep('email'); }} /> : null}
            </View>
          ) : null}

          {step === 'create' ? (
            <View style={{ gap: space.lg }}>
              <Text variant="display">{t('signin.createTitle')}</Text>
              {googleSignIn ? <GoogleButton /> : null}
              <View style={{ gap: space.xs }}>
                <Field label={t('signin.newUsername')} value={username} onChangeText={(v) => setUsername(v.trim().toLowerCase())}
                  autoCapitalize="none" autoCorrect={false} autoComplete="username-new" maxLength={30} />
                <Text variant="small" muted>{t('signin.usernameHint')}</Text>
              </View>
              <Field label={t('signin.newPassword')} value={password} onChangeText={setPassword} secureTextEntry
                autoComplete="password-new" textContentType="newPassword" />
              <Field label={t('signin.repeatPassword')} value={repeat} onChangeText={setRepeat} secureTextEntry
                autoComplete="password-new" textContentType="newPassword" onSubmitEditing={() => void create()} />
              {repeat && repeat !== password ? <Text variant="small" color={colors.danger}>{t('signin.passwordsDiffer')}</Text> : null}
              <Text variant="small" muted>{t('legal.agree')}</Text>
              <Button title={t('signin.create')} loading={busy}
                disabled={username.length < 3 || password.length < 8 || repeat !== password} onPress={() => void create()} />
              <Button title={t('signin.haveAccount')} kind="ghost" onPress={() => { setError(null); setStep('password'); }} />
            </View>
          ) : null}

          {step === 'mfa' ? (
            <View style={{ gap: space.lg }}>
              <Text variant="title">{t('signin.staffTitle')}</Text>
              {secret ? (
                <Text muted>Add this key to your authenticator app, then enter the code it shows: <Text selectable>{secret}</Text></Text>
              ) : <Text muted>{t('signin.mfa')}</Text>}
              <Field label={t('signin.code')} value={code} onChangeText={(v) => setCode(v.replace(/\D/g, '').slice(0, 6))}
                keyboardType="number-pad" autoComplete="one-time-code" maxLength={6} />
              <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: remember }} onPress={() => setRemember(!remember)}
                style={{ flexDirection: 'row', alignItems: 'center', gap: space.sm, minHeight: 44 }}>
                <Ionicons name={remember ? 'checkbox' : 'square-outline'} size={24} color={colors.primary} />
                <View style={{ flex: 1 }}>
                  <Text>{t('signin.rememberDevice')}</Text>
                  <Text variant="small" muted>{t('signin.rememberHint')}</Text>
                </View>
              </Pressable>
              <Button title={t('signin.verify')} loading={busy} disabled={code.length !== 6} onPress={() => run(async () => {
                const result = await api<{ deviceToken?: string }>('/api/auth/totp/verify',
                  { method: 'POST', body: { code, rememberDevice: remember }, profile: false });
                if (result.deviceToken) await storeDeviceToken(result.deviceToken);
                await refresh();
                router.replace('/');
              })} />
            </View>
          ) : null}

          {isGuest && step !== 'mfa' ? (
            <Button title={t('guest.keepListening')} kind="ghost"
              onPress={() => (router.canGoBack() ? router.back() : router.replace('/'))} />
          ) : null}
          {error ? <Text color={colors.danger} accessibilityLiveRegion="polite">{error}</Text> : null}

          {step === 'email' || step === 'code' ? (
            <Button title={t('signin.staff')} kind="ghost" onPress={() => { setError(null); setStep('password'); }} />
          ) : null}
          {step !== 'mfa' ? (
            <View style={{ flexDirection: 'row', justifyContent: 'center', gap: space.lg }}>
              <Pressable accessibilityRole="link" onPress={() => router.push('/privacy')} style={{ padding: space.xs }}>
                <Text variant="small" color={colors.primary}>{t('legal.privacy')}</Text>
              </Pressable>
              <Pressable accessibilityRole="link" onPress={() => router.push('/terms')} style={{ padding: space.xs }}>
                <Text variant="small" color={colors.primary}>{t('legal.terms')}</Text>
              </Pressable>
            </View>
          ) : null}
          {CAN_CHANGE_SERVER ? <ServerAddress onChanged={() => void refresh()} /> : null}
        </ScrollView>
      </KeyboardAvoidingView>
    </Screen>
  );

  async function sendCode() {
    await run(async () => {
      await api('/api/auth/otp/request', { method: 'POST', body: { email: email.trim() }, profile: false });
      setStep('code');
    });
  }

  async function create() {
    if (username.length < 3 || password.length < 8 || repeat !== password) return;
    await run(async () => {
      const result = await signIn({ username, password }, '/api/auth/register');
      // Back to the story they were on: it's the same listener, now with an account.
      if (forAccount && isGuest && router.canGoBack()) router.back();
      else await finish(result);
    });
  }
}

// Google's own button style: white, a grey outline and the four-colour G (their branding rules).
const GOOGLE_G = require('../../assets/images/google-g.png');

function GoogleButton() {
  const { t } = useI18n();
  const colors = useColors();
  return (
    <View style={{ gap: space.md }}>
      <Pressable accessibilityRole="button" onPress={() => window.location.assign(`${getApiBase()}/api/auth/google/start`)}
        style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: space.md,
          minHeight: 48, borderRadius: 999, borderWidth: 1, borderColor: '#747775',
          backgroundColor: pressed ? '#F2F2F2' : '#FFFFFF' })}>
        <Image source={GOOGLE_G} style={{ width: 20, height: 20 }} accessibilityIgnoresInvertColors />
        <Text style={{ color: '#1F1F1F', fontWeight: '600' }}>{t('signin.google')}</Text>
      </Pressable>
      <Text variant="small" muted style={{ textAlign: 'center', color: colors.muted }}>{t('signin.or')}</Text>
    </View>
  );
}

// Review builds only: which desktop the app talks to, changeable when the desktop's address changes.
function ServerAddress({ onChanged }: { onChanged: () => void }) {
  const colors = useColors();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(getApiBase());
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const save = async (url: string | null) => {
    setBusy(true);
    const base = await setApiBase(url);
    setValue(base);
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 5000);
    try {
      const response = await fetch(`${base}/api/health`, { signal: abort.signal });
      setStatus(response.ok ? `Connected to ${base}` : `${base} answered with HTTP ${response.status}`);
    } catch {
      setStatus(`Can't reach ${base}. Is the phone on the same Wi-Fi and the desktop running?`);
    } finally {
      clearTimeout(timer);
    }
    setBusy(false);
    setEditing(false);
    onChanged();
  };

  return (
    <View style={{ gap: space.sm }}>
      {editing ? (
        <>
          <Field label="Server address" value={value} onChangeText={setValue} autoCapitalize="none" autoCorrect={false}
            keyboardType="url" placeholder="192.168.68.87:8080" onSubmitEditing={() => void save(value)} />
          <View style={{ flexDirection: 'row', gap: space.sm }}>
            <Button title="Save" loading={busy} onPress={() => void save(value)} />
            <Button title="Use built-in" kind="ghost" onPress={() => void save(null)} />
          </View>
        </>
      ) : (
        <Pressable onPress={() => setEditing(true)} accessibilityRole="button" accessibilityLabel="Change server address"
          style={{ alignSelf: 'center', padding: space.sm }}>
          <Text variant="small" muted>Server: {getApiBase()} · <Text variant="small" color={colors.primary}>Change</Text></Text>
        </Pressable>
      )}
      {status ? <Text variant="small" muted style={{ textAlign: 'center' }}>{status}</Text> : null}
    </View>
  );
}
