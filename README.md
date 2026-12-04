# Preloading HAAPI logins with BankID

[![Quality](https://img.shields.io/badge/quality-demo-red)](https://curity.io/resources/code-examples/status/)
[![Availability](https://img.shields.io/badge/availability-source-blue)](https://curity.io/resources/code-examples/status/)

An Android app that shows how to preload a BankID autostart token before the
user taps *Login*. The app signs in through the Curity Identity Server's
Hypermedia Authentication API (HAAPI). As soon as it starts, it attests the
device, gets a HAAPI token and starts the BankID login, so when the user taps
*Login*, BankID opens at once.

The app, Super Trader, is written in React Native. Its start screen shows how
long each part of the preload took:

- **HAAPI negotiation:** from creating the HAAPI client to holding a HAAPI
  token. That covers the attestation challenge, generating and attesting the
  device key, and the token request.
- **To autostart token:** from the HAAPI token to a BankID autostart token.
  That covers the authorization request, its redirects and the BankID order.

Tap *Login (no preload)* and the app waits while it does that work, then opens
BankID. Tap *Login (with preload)* and BankID opens at once, because the work
was done while the user was looking at the screen. A BankID autostart token
lives only about 30 seconds, so the app quietly fetches a new one every 25.

Tested with Curity Identity Server 11.6.1, the HAAPI React Native SDK 1.2.0
and a Samsung Galaxy S20+ on Android 13.

## What's in the repo

| Path | What it is |
|---|---|
| `config.xml` | Curity configuration to merge into an existing server: the BankID authenticator, its HTTP client, the BankID test CA, and the app's client |
| `app/` | The Android app: Expo SDK 58, React Native 0.88 and the Curity HAAPI React Native SDK 1.2.0 |
| `app/src/config.ts` | The server's base URL and the client settings |
| `app/src/flow.ts` | One HAAPI flow, driven from attestation to a BankID autostart token |
| `app/App.tsx` | The screens, the preload and its renewal |

## Prerequisites

- **The Curity Identity Server**, running and licensed, with admin access and
  the profiles a standard installation (the Basic Setup wizard) creates:
  `token-service` and `authentication-service`.
- **A public HTTPS URL for that server**, with a certificate the phone trusts.
  The phone follows the links the server builds from its base URL, so the
  server's base URL must be that public URL. For a server on your own machine,
  a tunnel gives it one. Choose a tunnel endpoint close to you: every request
  in a login goes through it.
- **An Android phone** (Android 8.0 or later) that can attest keys in hardware,
  with USB debugging on. An emulator cannot pass attestation.
- **The BankID test app and a test BankID** on that phone. BankID explains
  [how to configure the app for test](https://developers.bankid.com/test-portal/bankid-for-test)
  and [how to issue a test BankID](https://developers.bankid.com/test-portal/testing).
- **BankID's test certificate.** Get it from BankID's
  [developer portal](https://developers.bankid.com/test-portal/test-information).
- **Node.js** (current LTS), the **Android SDK** (`ANDROID_HOME` set) and a
  **JDK 17 or later** (`JAVA_HOME` set).

## Setup

### 1. Set the server's base URL

The base URL is the public HTTPS URL from the prerequisites, for example
`https://idsvr.example.com`. In the admin UI, set it under **System →
General**. If the authentication service overrides the base URL, set it there
too.

### 2. Add BankID's test certificate

In the admin UI, open **Facilities → Keys and Cryptography → TLS → Client SSL
Keys** and add a new key with the id `super-trader-bankid`. Upload BankID's
test certificate with its password, then commit.

The HTTP client in `config.xml` refers to that id, so the key must exist
before the next step.

### 3. Load the configuration into Curity

`config.xml` relies only on the profile ids `token-service` and
`authentication-service`. If yours differ, change the `<id>` of the two
`<profile>` elements first. Everything it adds is prefixed `super-trader`.

In the admin UI, open **Changes → Upload**, choose `config.xml`, select
**Merge**, then commit.

With the key from step 2, BankID needs nothing else on the server:
`config.xml` carries the BankID test CA (see "Configuration").

### 4. Point the app at the server

Set `BASE_URL` in `app/src/config.ts` to the same base URL.

### 5. Build and install the app

Connect the phone over USB (`adb devices` lists it), then:

```bash
cd app
npm install
npm run android:release
```

Build in release mode: a debug build runs slower and makes the timings
meaningless.

The client in `config.xml` accepts only the package
`io.curity.example.supertrader` signed with the React Native template's debug
keystore, which `expo prebuild` writes to `app/android/app/debug.keystore` and
which signs release builds too. If you sign the app with another key, put that
certificate's SHA-256 digest, base64 encoded, in the client's
`signature-digest`:

```bash
keytool -list -v -keystore <keystore> -alias <alias> | grep SHA256: \
  | awk '{print $2}' | tr -d : | xxd -r -p | base64
```

## Walkthrough

1. Start Super Trader. Once the preload is done, the start screen shows both
   latencies.
2. Tap **Login (no preload)**. "Preparing login…" shows while the app does
   the work, then BankID opens. Sign in with the test BankID and return to
   Super Trader. It shows who signed in, how long the tap took to open BankID,
   how long it took from returning to Super Trader to holding the authorization
   code, and how long redeeming the code for tokens took.
3. Tap **Sign out**. The app preloads again.
4. Tap **Login (with preload)**. BankID opens at once. Sign in and return. The
   signed-in screen shows the difference.
5. Leave the start screen open for a minute. Every 25 seconds "Refreshing
   BankID token…" appears for a moment while the app swaps in a fresh token.
   The *with preload* button waits for it.

Each preload also logs `[super-trader] preload negotiation=… toToken=…`, which
`adb logcat` shows.

## How the app works

The HAAPI React Native SDK wraps the native Android HAAPI SDK and has no UI
layer, so the app draws its own screens.

- **`src/flow.ts`.** A `Flow` is one HAAPI accessor and one authorization flow.
  `Flow.create()` calls `initializeForHaapi`, then follows the flow from
  `start()` to the first step that carries a BankID autostart token.
  - **Splitting the two timings.** The SDK fetches the HAAPI token inside
    `start()` and has no call that fetches it on its own. The app listens to
    the SDK's log (`addLogSink`) for the native message "Successfully obtained
    HAAPI Access Token", and that moment splits the two timings. If an SDK
    version words it differently, the screen shows the negotiation as `n/a`
    and the second number covers both.
  - **Reaching BankID.** With one authenticator on the client, the server goes
    straight to BankID. If an authenticator selector or BankID's "same device"
    option appears, the code picks BankID.
  - **Same work, different time.** Each flow uses a new Android Keystore alias,
    so each one attests from scratch. The two buttons do the same work at
    different times.
- **`App.tsx`.** Preloads on start and keeps polling the BankID order.
  - **The two buttons.** *With preload* opens BankID with the token it already
    holds. *No preload* closes that accessor, since the SDK holds one at a
    time, and builds a new flow after the tap.
  - **Finishing the login.** The polling loop does it. When a poll reports
    `done`, it follows the result at once: waiting a poll interval there would
    cost two seconds after the user comes back from BankID. It then exchanges
    the authorization code with `fetchAccessToken` and shows who the ID token
    names.
  - **The signed-in timings.** *Back from BankID to auth code* runs from React
    Native's `AppState` returning to `active` to the authorization code. It
    shows 0 if the code was already there and `n/a` if Android reported no
    return. *Redeem code* times `fetchAccessToken`.
- **Token lifetime.** BankID stops accepting an autostart token about 30
  seconds after the order was created. The server keeps reporting the order as
  pending until BankID's 60-second `maxWaitTime`. So the app renews the preload
  once its token is 25 seconds old. It also ignores a preloaded tap on an older
  token, which can happen right after the phone slept.

## Configuration

| Element | Where | Why |
|---|---|---|
| `super-trader-bankid` | Client SSL key, added in setup step 2 (not in `config.xml`) | BankID's relying-party test certificate, which BankID publishes for anyone to download. |
| `super-trader-bankid-test-ca` | Server truststore | *Test BankID SSL Root CA v1 Test*, which `appapi2.test.bankid.com` chains to. That server sends only its own certificate, so the root must be trusted explicitly. |
| `super-trader-bankid` | HTTP client | HTTPS to BankID's test API, presenting the `super-trader-bankid` key and trusting the server truststore. Its connection pool (idle timeout 20 s, the maximum) keeps the TLS connection to BankID open between calls. Without it, every BankID call opens a new connection. |
| `super-trader-bankid` | Authenticator in `authentication-service` | BankID in `test` mode through that HTTP client. BankID's API version 6 (the default) requires a secure start; here that is the autostart token on the same device. |
| `super-trader` | Client in `token-service` | The app: a public client (`no-authentication`) with the `code` and `haapi` capabilities, scope `openid`, redirect URI `io.curity.example.supertrader:/callback` and only the `super-trader-bankid` authenticator. |
| `attestation` / `android` | On the client | Only the genuine app may use the client: package `io.curity.example.supertrader`, signed with the certificate whose SHA-256 digest is in `signature-digest`. The default Android attestation policy applies. |

## Not for production

This is a demo. It uses BankID's test environment and BankID's published test
certificate, and the app is signed with a debug keystore that anyone can
download. It keeps creating BankID orders while the start screen is open.

## More information

- [The Hypermedia Authentication API](https://curity.io/resources/learn/what-is-hypermedia-authentication-api/)
- [React Native app using HAAPI](https://curity.io/resources/learn/reactnative-haapi/)
- [HAAPI mobile security lifecycle](https://curity.io/resources/learn/haapi-mobile-security-lifecycle/)
- [Integrating with BankID v6](https://curity.io/resources/learn/integrating-with-bankid-v6/)

Please visit [curity.io](https://curity.io/) for more information about the
Curity Identity Server.
