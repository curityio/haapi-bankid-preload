import { useEffect, useRef, useState } from 'react';
import { AppState, Pressable, StyleSheet, Text, View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { isHaapiError } from '@curity/identityserver-haapi-react-native-sdk';
import { BASE_URL } from './src/config';
import { Flow, type Timings } from './src/flow';

type Preload =
  | { state: 'loading' }
  | { state: 'ready'; timings: Timings; refreshing?: boolean }
  | { state: 'error'; message: string };

// BankID stops accepting an autostart token about 30 s after the order was created,
// well before the server reports the order as failed, so a preload is renewed before that.
const TOKEN_MAX_AGE_MS = 25_000;
type Screen =
  | { name: 'home' }
  | { name: 'preparing' }
  | { name: 'waiting' }
  | {
      name: 'signedIn';
      who: string;
      tapMs: number;
      preloaded: boolean;
      backToCodeMs: number;
      redeemMs: number;
    }
  | { name: 'error'; message: string };

const now = () => performance.now();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ms = (n: number) => (Number.isNaN(n) ? 'n/a' : `${Math.round(n)} ms`);
// A HAAPI error can come with an empty message, for example when the server hides its details.
// Its code and the server's error code still say where it went wrong.
function message(e: unknown): string {
  if (isHaapiError(e) && !e.message) {
    return e.serverError?.error ? `${e.code} (${e.serverError.error})` : e.code;
  }
  return e instanceof Error ? e.message : String(e);
}

function whoIs(idToken?: string): string {
  try {
    const payload = idToken!.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const claims = JSON.parse(atob(payload));
    return claims.name ?? claims.sub;
  } catch {
    return 'you';
  }
}

export default function App() {
  const [preload, setPreload] = useState<Preload>({ state: 'loading' });
  const [screen, setScreen] = useState<Screen>({ name: 'home' });
  const flow = useRef<Flow | undefined>(undefined);
  const generation = useRef(0);
  const loggingIn = useRef(false);
  const tap = useRef({ ms: 0, preloaded: false });
  // When Super Trader came back to the foreground after the user went to BankID.
  const away = useRef({ left: false, returnedAt: NaN });

  // Supersedes whatever flow is running: its poll loop stops and its accessor closes.
  function supersede(): number {
    flow.current?.close();
    flow.current = undefined;
    loggingIn.current = false;
    return ++generation.current;
  }

  async function startPreload() {
    const g = supersede();
    setPreload({ state: 'loading' });
    setScreen({ name: 'home' });
    try {
      const f = await Flow.create(BASE_URL);
      if (g !== generation.current) return f.close();
      flow.current = f;
      console.log(`[super-trader] preload negotiation=${Math.round(f.negotiationMs)} toToken=${Math.round(f.toTokenMs)}`);
      setPreload({ state: 'ready', timings: f.timings });
      pollLoop(f, g);
    } catch (e) {
      if (g === generation.current) setPreload({ state: 'error', message: message(e) });
    }
  }

  async function pollLoop(f: Flow, g: number) {
    while (g === generation.current) {
      await sleep(f.pollIntervalMs);
      if (g !== generation.current) return;
      try {
        const result = await f.poll();
        if (g !== generation.current) return;
        if (result.status === 'done') {
          supersede();
          setScreen({
            name: 'signedIn',
            who: whoIs(result.idToken),
            tapMs: tap.current.ms,
            preloaded: tap.current.preloaded,
            // 0 when the code was already there as the user came back.
            backToCodeMs: Math.max(0, result.codeAt - away.current.returnedAt),
            redeemMs: result.redeemMs,
          });
          return;
        }
        if (result.status === 'expired' && loggingIn.current) {
          supersede();
          setScreen({ name: 'error', message: 'The BankID login expired or was cancelled.' });
          return;
        }
        if (!loggingIn.current && (result.status === 'expired' || f.tokenAgeMs > TOKEN_MAX_AGE_MS)) {
          setPreload((p) => (p.state === 'ready' ? { ...p, refreshing: true } : p));
          await f.toAutostartToken();
          if (g === generation.current) setPreload({ state: 'ready', timings: f.timings });
        }
      } catch (e) {
        if (g !== generation.current) return;
        supersede();
        setScreen({ name: 'error', message: message(e) });
        return;
      }
    }
  }

  async function loginWithPreload() {
    const f = flow.current;
    if (!f || loggingIn.current || preload.state !== 'ready' || preload.refreshing) return;
    if (f.tokenAgeMs > TOKEN_MAX_AGE_MS) return; // stale after the app slept; the poll loop renews it
    const t0 = now();
    try {
      await f.launchBankId();
    } catch (e) {
      supersede();
      setScreen({ name: 'error', message: message(e) });
      return;
    }
    tap.current = { ms: now() - t0, preloaded: true };
    away.current = { left: false, returnedAt: NaN };
    loggingIn.current = true;
    setScreen({ name: 'waiting' });
  }

  async function loginWithoutPreload() {
    const g = supersede();
    setScreen({ name: 'preparing' });
    const t0 = now();
    try {
      const f = await Flow.create(BASE_URL);
      if (g !== generation.current) return f.close();
      flow.current = f;
      await f.launchBankId();
      tap.current = { ms: now() - t0, preloaded: false };
      away.current = { left: false, returnedAt: NaN };
      loggingIn.current = true;
      setScreen({ name: 'waiting' });
      pollLoop(f, g);
    } catch (e) {
      if (g === generation.current) setScreen({ name: 'error', message: message(e) });
    }
  }

  useEffect(() => {
    const appState = AppState.addEventListener('change', (state) => {
      if (!loggingIn.current) return;
      if (state === 'background') away.current.left = true;
      if (state === 'active' && away.current.left && Number.isNaN(away.current.returnedAt)) {
        away.current.returnedAt = now();
      }
    });
    startPreload();
    return () => {
      appState.remove();
      supersede();
    };
  }, []);

  return (
    <View style={styles.screen}>
      <StatusBar style="light" />
      <Text style={styles.title}>Super Trader</Text>
      {screen.name === 'home' && (
        <>
          <View style={styles.latencies}>
            <Text style={styles.heading}>Latencies:</Text>
            {preload.state === 'loading' && <Text style={styles.line}>Preloading…</Text>}
            {preload.state === 'error' && <Text style={styles.error}>Preload failed: {preload.message}</Text>}
            {preload.state === 'ready' && (
              <>
                <Text style={styles.line}>HAAPI negotiation: {ms(preload.timings.negotiationMs)}</Text>
                <Text style={styles.line}>To autostart token: {ms(preload.timings.toTokenMs)}</Text>
                {preload.refreshing && <Text style={styles.note}>Refreshing BankID token…</Text>}
              </>
            )}
          </View>
          <View style={styles.buttons}>
            <Button label="Login (no preload)" onPress={loginWithoutPreload} />
            <Button
              label="Login (with preload)"
              onPress={loginWithPreload}
              disabled={preload.state !== 'ready' || preload.refreshing}
            />
          </View>
        </>
      )}
      {screen.name === 'preparing' && <Text style={styles.status}>Preparing login…</Text>}
      {screen.name === 'waiting' && (
        <>
          <Text style={styles.status}>Waiting for BankID…</Text>
          <View style={styles.buttons}>
            <Button label="Cancel" onPress={startPreload} />
          </View>
        </>
      )}
      {screen.name === 'signedIn' && (
        <>
          <Text style={styles.status}>Signed in as {screen.who}</Text>
          <Text style={styles.line}>
            Tap to BankID: {ms(screen.tapMs)} ({screen.preloaded ? 'with preload' : 'no preload'})
          </Text>
          <Text style={styles.line}>Back from BankID to auth code: {ms(screen.backToCodeMs)}</Text>
          <Text style={styles.line}>Redeem code: {ms(screen.redeemMs)}</Text>
          <View style={styles.buttons}>
            <Button label="Sign out" onPress={startPreload} />
          </View>
        </>
      )}
      {screen.name === 'error' && (
        <>
          <Text style={styles.error}>{screen.message}</Text>
          <View style={styles.buttons}>
            <Button label="Start over" onPress={startPreload} />
          </View>
        </>
      )}
    </View>
  );
}

function Button({ label, onPress, disabled }: { label: string; onPress: () => void; disabled?: boolean }) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      style={({ pressed }) => [styles.button, pressed && styles.pressed, disabled && styles.disabled]}
    >
      <Text style={styles.buttonText}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#0f1720', paddingHorizontal: 24, paddingTop: 96, paddingBottom: 64 },
  title: { color: '#e6edf3', fontSize: 40, fontWeight: '700', fontFamily: 'monospace', textAlign: 'center' },
  latencies: { marginTop: 40, flex: 1 },
  heading: { color: '#8b98a5', fontSize: 18, fontFamily: 'monospace', marginBottom: 20 },
  line: { color: '#e6edf3', fontSize: 18, fontFamily: 'monospace', marginBottom: 8 },
  note: { color: '#8b98a5', fontSize: 14, fontFamily: 'monospace', marginTop: 12 },
  status: { color: '#e6edf3', fontSize: 22, fontFamily: 'monospace', marginTop: 56, marginBottom: 16 },
  error: { color: '#ff7b72', fontSize: 16, fontFamily: 'monospace', marginTop: 24 },
  buttons: { flexDirection: 'row', gap: 12, marginTop: 'auto' },
  button: { flex: 1, borderWidth: 1, borderColor: '#3fb950', borderRadius: 8, paddingVertical: 16, alignItems: 'center' },
  pressed: { backgroundColor: '#3fb95033' },
  disabled: { opacity: 0.35 },
  buttonText: { color: '#3fb950', fontSize: 15, fontFamily: 'monospace', fontWeight: '600', textAlign: 'center' },
});
