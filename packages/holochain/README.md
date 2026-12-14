# @flowsta/holochain

Link your Holochain app's agent key with the user's Flowsta Vault identity, then get encrypted backups, reinstall recovery, document signing, and a [Cryptographic Autonomy License](https://github.com/holochain/cryptographic-autonomy-license)-compliant user data export for free.

## Overview

Flowsta Vault acts as a local identity provider (like MetaMask for Ethereum) for Holochain apps. This SDK lets you:

- **Link identity** — request a signed identity attestation from the Vault via IPC and commit it to your DHT using the [`flowsta-agent-linking`](https://github.com/WeAreFlowsta/flowsta-agent-linking) Rust crate. Anyone on your DHT can verify the user's Flowsta identity purely via Ed25519 cryptography.
- **Read user profile** — display name, profile picture, and unique username from `getVaultStatus()`, scope-gated. No signup forms or avatar uploads needed.
- **Auto-backup + reinstall recovery (v2.4.0+)** — canonical-shape backups with a dispatcher pattern for restore. One small `match` per entry type covers both sides forever.
- **CAL §4.2.1 data export** — the Vault's "Download Export" produces a portable JSON file with the user's cryptographic keys and your app's records in plain English. The export every CAL-licensed Holochain app must provide; you write nothing.
- **Document signing** — `signDocument()` over Vault IPC.
- **Sign in, and the user's email only when they allow it (v3.2.0, Vault 1.3.0+)** — `authenticateWithVault()` signs a Flowsta login challenge in the Vault; ask for the `email` scope and the Vault's own dialog shows the address it would share, the user decides, and only a verified address is ever handed over.

**No shared DNA or API dependency required for identity linking.** Anyone on your DHT can verify the user's Flowsta identity purely via Ed25519 cryptography.

Full docs: [docs.flowsta.com/sdk/holochain](https://docs.flowsta.com/sdk/holochain) • [Why integrate Flowsta](https://docs.flowsta.com/getting-started/why-flowsta) • [Backups & Reinstall Recovery](https://docs.flowsta.com/sdk/holochain#backups)

## Migrating to v3

v3 makes wrong-identity and error states impossible to mistake for "no data". Two changes can break existing code:

1. **`retrieveFromVault` / `restoreFromVault` now throw where they returned `null` / `{totalRecords: 0}`.** A `null` from `retrieveFromVault` (and a zero-record restore) now means a CONFIRMED absent backup and nothing else. An unreachable Vault throws `VaultNotFoundError`, a locked Vault `VaultLockedError`, a backup belonging to a different identity `IdentityMismatchError`, an unreadable backup `FlowstaHolochainError`. Previously all of these read as "no backup", which made a restore against an offline or wrong-identity Vault report success. If you probed for optional backups with a bare `retrieveFromVault`, check `getVaultStatus()` first or catch these errors.
2. **`backupToVault` refuses two dangerous writes by default.** An empty canonical payload that would replace a non-empty backup throws `EmptyBackupSkippedError` (previously only `startAutoBackup` had this guard; pass `protectNonEmpty: false` to opt out). And when an identity is bound (see below), a Vault holding a different identity throws `IdentityMismatchError`.

New in v3, no code needed:

- **Identity binding** — `linkFlowstaIdentity` records the Vault identity it linked with (persisted in `localStorage` where available), and the write-shaped calls - `backupToVault`, `signDocument`, `authenticateWithVault` - refuse on a definite mismatch. `retrieveFromVault` relies on the Vault's own 409 answer instead (older Vaults without that response can't flag wrong-identity reads). `bindVaultIdentity()` / `getBoundIdentity()` / `clearBoundIdentity()` are exported for apps that manage links themselves, `onIdentityChanged(cb)` polls for Vault identity switches (UX only - the asserting calls check independently), and `agentKeysMatch(a, b)` compares agent keys across their base64url and base58 encodings.
- **Port sweep** — when no `ipcUrl` is given, calls resolve the Vault across ports 27777-27779 instead of assuming 27777 (a second Vault instance shifts ports; "absent" used to fail open).

## Installation

```bash
npm install @flowsta/holochain
```

You also need the `flowsta-agent-linking` Rust crate in your DNA. See [Integration Guide](#integration-guide) below.

## Quick Start

```typescript
import { linkFlowstaIdentity } from '@flowsta/holochain';

// 1. Request identity link from Vault
const result = await linkFlowstaIdentity({
  appName: 'ChessChain',
  clientId: 'flowsta_app_abc123...', // from dev.flowsta.com
  localAgentPubKey: myAgentKey,      // uhCAk... format
});

// 2. Commit attestation to your DHT
await appWebsocket.callZome({
  role_name: 'chess',
  zome_name: 'agent_linking',
  fn_name: 'create_external_link',
  payload: {
    external_agent: decodeHashFromBase64(result.payload.vaultAgentPubKey),
    external_signature: base64ToSignature(result.payload.vaultSignature),
  },
});
```

## API Reference

### `linkFlowstaIdentity(options)`

Request an agent-linking signature from Flowsta Vault. Shows an approval dialog to the user.

| Option | Type | Required | Description |
|--------|------|----------|-------------|
| `appName` | `string` | Yes | Shown in Vault approval dialog |
| `clientId` | `string` | Yes | From dev.flowsta.com |
| `localAgentPubKey` | `string` | Yes | Your agent's pubkey (`uhCAk...` format) |
| `ipcUrl` | `string` | No | Default: sweeps `127.0.0.1:27777-27779` for the Vault (v3) |

Returns `{ success: true, payload: { vaultAgentPubKey, vaultSignature }, linkToken? }`.

#### The link token _(3.11.0)_

A Vault that issues link tokens answers a link with a private token for that link, and `linkFlowstaIdentity` asks for a link that answers only to its token. The SDK stores the token and presents it on every later Vault call, together with your `clientId`. You write no code for this. What it gives you:

- **Your app is told apart from others on the same origin.** Every desktop app built on the same webview scheme presents the same origin (`tauri://localhost`, or `http://tauri.localhost` on Windows). The token names your app, so its backups, app secret, signatures and permissions are its own.
- **Only your app can unlink your app.** `revokeFlowstaIdentity` presents the token.

An older Vault issues no token and everything works as before.

Where it is kept: `localStorage` under `flowsta:vault-link-token:<clientId>:<localAgentPubKey>` (memory when there is no `localStorage`), one token per app and per install key. Treat it like a password: do not log it or send it anywhere but the Vault.

| Helper | Use |
|--------|-----|
| `getVaultLinkToken(clientId, localAgentPubKey?)` | Read the stored token (`null` when there is none). Without a key: the install key linked or selected last. |
| `setVaultLinkToken(clientId, localAgentPubKey, token)` | Supply a token your app keeps elsewhere (a desktop app's own settings file), at startup. Also selects that key. |
| `clearVaultLinkToken(clientId, localAgentPubKey?)` | Forget it. |
| `selectVaultLink(clientId, localAgentPubKey)` | For an app with more than one install key (a profile per identity): say which one is in use now. `linkFlowstaIdentity` and a successful `reconnectIdentity` do this for the key they are given. |

An app whose webview storage can be cleared while the app's own data stays (or the reverse) should keep `result.linkToken` with its link state and call `setVaultLinkToken` at startup. If the token is lost, calls throw `LinkTokenError` (`link_token_required`) and the cure is to link again.

The calls that carry the token and `client_id`: `authenticateWithVault`, `signDocument`, `backupToVault`, `retrieveFromVault`, `restoreFromVault`, `startAutoBackup`, `wouldOverwriteNonEmptyBackup`, `listVaultBackups`, `getAppSecret`, `getAppNetworkSecret`, `getFlowstaLinkStatus`, `checkFlowstaLinkStatus`, `revokeFlowstaIdentity`, and `getVaultStatus` when you pass it `{ clientId }`. Each takes an optional `localAgentPubKey` for apps with more than one install key. `getAppSecret` takes an optional `clientId`, and `listVaultBackups(ipcUrl?, { clientId, localAgentPubKey? })` and `getVaultStatus(ipcUrl?, { clientId, localAgentPubKey? })` take the app as a second argument; without it, `getAppSecret` and `listVaultBackups` speak for the app that linked last from this storage.

### `setVaultOrigin(origin)` _(3.12.0)_: programs that are not a page

The Vault keeps a connection under the origin its request carried, and finds it again by the origin of each later request. A browser page or a webview window sends its origin by itself. A program that is not a page (Node, an Electron main process, a command-line tool) sends none, so it says which origin it is, once at startup:

```typescript
import { setVaultOrigin, linkFlowstaIdentity } from '@flowsta/holochain';

setVaultOrigin('app://yourapp'); // the origin registered for your app at dev.flowsta.com
await linkFlowstaIdentity({ appName: 'Your App', clientId, localAgentPubKey });
```

Pass a scheme, a host and optionally a port, with no path. The same value must be listed for your app at dev.flowsta.com, and every later call must present it too, so set it before any other call. `getVaultOrigin()` returns what is set; `setVaultOrigin(null)` clears it.

Without it, such a program can read the Vault's status, but its request to connect is refused before any dialog (`VaultRequestRefusedError`, `code: 'origin_required'`, from Flowsta Vault 1.8.0; earlier Vaults made a connection that no later call could use). It has no effect in a browser page or a webview window: a browser sends the page's own origin and ignores any other.

### `getFlowstaIdentity(options)`

Query linked Flowsta identities for an agent on your DHT.

```typescript
const linked = await getFlowstaIdentity({
  appWebsocket,
  roleName: 'chess',
  agentPubKey: myAgentKey, // Uint8Array
});
```

### `backupToVault(options, data)`

Store app data in the user's Vault for backup/portability. Works even when the Vault is locked (after first unlock in the session). Each call without a `label` creates a new timestamped snapshot (max 10 per app, oldest auto-rotated). Pass `label: "latest"` to overwrite a single backup.

```typescript
import { backupToVault } from '@flowsta/holochain';

await backupToVault(
  { clientId: 'flowsta_app_abc123...', appName: 'ChessChain', label: 'latest' },
  { games: [...], settings: {...} },
);
```

| Option | Type | Required | Description |
|--------|------|----------|-------------|
| `clientId` | `string` | Yes | From dev.flowsta.com |
| `appName` | `string` | Yes | Shown in Vault UI |
| `label` | `string` | No | Named backup (overwrites same label). Omit for auto-versioned snapshots |
| `contentType` | `string` | No | Default: `application/json` |
| `protectNonEmpty` | `boolean` | No | Default: `true` (v3). Refuse to replace a non-empty backup with an empty canonical payload - throws `EmptyBackupSkippedError` |
| `ipcUrl` | `string` | No | Default: sweeps `127.0.0.1:27777-27779` for the Vault (v3) |

Throws `EmptyBackupSkippedError` on a refused empty overwrite (see `protectNonEmpty`) and `IdentityMismatchError` when a bound identity doesn't match the Vault's.

### `startAutoBackup(config)` _(canonical-shape, v2.4.0+)_

Automatically back up the user's source chain to the Vault as canonical-shape payloads. The Vault recognises this shape and unlocks per-entry-type counts on its Your Data page ("12 polls, 38 votes") + inlines a human-readable view of each record into the user's CAL §4.2.1 data export.

Two signatures — both still supported:

**v2.4.0+ canonical-shape (recommended).** Pass an `AdminWebsocket` + a per-entry-type decoder. Returns an `AutoBackupController { triggerBackupSoon(), stop() }`.

```typescript
import { startAutoBackup } from '@flowsta/holochain';
import { invoke } from '@tauri-apps/api/core';

const controller = startAutoBackup({
  clientId: 'flowsta_app_abc123...',
  appName: 'ChessChain',
  adminWebsocket: adminWs,                  // your AdminWebsocket instance
  cellId: gamesCellId,                      // [DnaHash, AgentPubKey] tuple
  cellRoleName: 'games',
  agentPubKey: myAgentBytes,                // filter source chain to user's authored records
  decodeRecordForExport: (entryType, entryB64) =>
    invoke('decode_record_for_export', { entryType, entryBytesB64: entryB64 }),
  triggerOnWrite: true,                     // default; debounce 30s
  heartbeatMinutes: 30,                     // default; safety-net retry
  label: 'latest',                          // default; single overwriting backup
  onSuccess: (r) => console.log(`Backed up ${r.dataSize} bytes`),
  onError: (e) => console.warn('Backup skipped:', e.message),
});

// Call after each successful zome write to debounce-trigger a backup:
controller.triggerBackupSoon();

// On sign-out / app close:
controller.stop();
```

You provide one Tauri command, `decode_record_for_export`, with one `match` arm per entry type. Each arm decodes the entry's MessagePack bytes with `rmp_serde::from_slice` and converts to JSON via `serde_json::to_value(struct)` — leveraging the existing `#[derive(Serialize)]` on your entry structs. See [docs.flowsta.com/sdk/holochain#backups](https://docs.flowsta.com/sdk/holochain#backups) for the full code.

**Non-empty backup protection (on by default; guards every write since v3).** Auto-backup fires immediately on start — including the first start after a reinstall or on a new device, when the source chain is still empty but the user's Vault holds their real backup. Writing that empty payload would destroy the Vault copy (records AND any keys the payload carries) before the user has recovered anything. Since v3 the guard lives inside `backupToVault` itself, so EVERY write is protected — auto-backup, direct calls, everything: a canonical payload with zero user records that would replace a non-empty backup throws `EmptyBackupSkippedError` (code `empty_backup_skipped`); in `startAutoBackup` it arrives via `onError` so you can tell the skip apart from a real failure. The next non-empty backup writes normally. Set `protectNonEmpty: false` only if your app intentionally writes empty canonical payloads. `wouldOverwriteNonEmptyBackup(options, payload)` remains exported for apps that want the probe's answer without attempting a write.

**Legacy `getData` signature (backwards-compatible).** Pass a `getData()` callback that returns the backup data directly. Returns a `stop()` function. Use this for apps that build the payload themselves on the Rust side (see [the Rust-side alternative](https://docs.flowsta.com/sdk/holochain#rust-side-alternative-for-app-websocket-apps) in the docs):

```typescript
const stop = startAutoBackup({
  clientId: 'flowsta_app_abc123...',
  appName: 'ChessChain',
  intervalMinutes: 60,
  getData: () => invoke('build_canonical_backup'),
  onSuccess: (r) => console.log(`Backed up ${r.dataSize} bytes`),
  onError: (e) => console.warn('Backup skipped:', e.message),
});

stop();
```

### `restoreFromVault(options)` _(2.4.0+)_

Walk a Vault backup and call a dispatcher once per record — used to restore data on a fresh install. Per-record failures are caught; the function continues through the remaining records and returns a `{ totalRecords, succeeded, failed }` summary.

```typescript
import { restoreFromVault, listVaultBackups } from '@flowsta/holochain';

const backups = await listVaultBackups(); // 3.2.0: each app entry carries `labels` - every label it has stored
const ours = backups.apps.find(a => a.clientId === clientId);
if (ours && ours.backupCount > 0 && /* local source chain is empty */) {
  const result = await restoreFromVault({
    clientId,
    dispatcher: async (record) => {
      // record: { entryType, actionHash, createdAtMs, human_readable, raw_record, cellRoleName }
      await invoke('restore_record', {
        entryType: record.entryType,
        entryBytesB64: record.raw_record.entry_b64,
      });
    },
    onProgress: (current, total) => updateProgressUI(current, total),
  });
  console.log(`Restored ${result.succeeded}/${result.totalRecords}`);
}
```

On the Rust side, `restore_record` is the symmetric `match` — decode the entry, then call the matching zome function.

### Backups across the person's devices _(3.7.0, Vault 1.6.0+)_

From Vault 1.6.0 a person's identity can live on several devices, and each of their Vaults keeps a copy of the backups made on the others. Two additive options read across them; without them every call behaves as before, and older Vaults ignore them.

```typescript
import { retrieveFromVault, listVaultBackups } from '@flowsta/holochain';

// The newest backup under this label on ANY of the person's devices (this one included).
// `across` needs a `label`; `fromDevice` is null when it was made on this device,
// otherwise an opaque id for the device that made it.
const recovery = await retrieveFromVault({ clientId, label: 'recovery', across: 'devices' });

// What the other devices hold for this app: [{ device, backups: [{ label, createdAt, dataSize }] }]
const stats = await listVaultBackups();
const elsewhere = stats.otherDevices ?? [];
```

Which labels to read across devices is the app's decision: things that belong to the **person** (a recovery label carrying the app's own keys, a document they expect on every device) are read across; things that belong to the **install** (a per-device index, a cache) are not. Writes always land in this device's own slot. A replay restore (`restoreFromVault`) must be switched off when another device already holds the data - it would author every record again as new.

### One identity, several devices: one private network per app _(3.9.0, Vault 1.6.1+)_

A person installs your app on each of their devices and signs in with the same Flowsta identity on each. For the app's own Holochain data to sync between those installs they must be on **one private network** - the same `network_seed` on every device - and the Vault can hand your app exactly that:

```typescript
import { getAppNetworkSecret } from '@flowsta/holochain';

// Before installing your DNA on a signed-in device:
const { secretHex, source } = await getAppNetworkSecret({ clientId, appName: 'My App' });
// Use secretHex as the DNA's network_seed (and, hashed with a second label, as a data key).
```

`getAppNetworkSecret` never changes a secret an identity already has: it reads a backup under the label on this device, then on any other device, then asks the Vault for the derived secret (`getAppSecret`, Vault 1.6.1+ - the same on every device, nothing to copy or wait for), and only then makes a random one and writes it to this device's backup slot for the others to find. Needs the Vault unlocked.

The five rules that make the rest work, learned building Flowsta's own apps on it:

1. **Every device has its own agent key** on that network. Never the same key on two conductors - gossip fails silently.
2. **List at a founding anchor.** The first device's agent key (or any fixed hash) is the address every device links and reads at; the private half is never needed for an address, so losing the first device loses nothing.
3. **Latest wins, by `updated_at` then author,** for anything two devices may both write; keep every version (history is free).
4. **A deletion is a record.** Never rely on deleting the other device's entry (author-only); write a tombstone every reader honours.
5. **Devices on different Holochain generations wait** with a clear message; the Vault's backup copies (`across: 'devices'`, `device`) are the catch-up lane while they do.

`retrieveFromVault({ across: 'devices', device })` reads the copy one named device holds (ids from `listVaultBackups().otherDevices`), so a per-device label such as a manifest can be read from every sibling, not only the newest.

#### Where the devices meet: your conductor's bootstrap and relay

The SDK supplies identity: the keys, the per-device keys, the private-network secret, the backups. **Where your app's devices find each other is your conductor's business**, not the SDK's: its `network:` config names a bootstrap server (the address book where devices on a network register and look each other up) and a relay (carries traffic between devices that cannot reach each other directly). Any kitsune2 bootstrap server works - Holochain's public one, [your own](https://github.com/holochain/kitsune2) (`kitsune2-bootstrap-srv`), or a community node. Your users' devices never join Flowsta's networks: those (identity, signing, the Vault's private records) run on `bootstrap.flowsta.com`, which checks a sign-in and only admits apps with auth material Flowsta issued. Using it for your own network is optional and comes with registering your app; nothing in the SDK needs it.

#### Keeping the devices in step

Two habits decide whether a change on one device shows on the others in a minute or in a day. **Post a backup after every change that should travel, not only after Holochain writes** (settings, pictures, a per-device manifest; debounce a minute) - an app that backs up only when its DHT data changes leaves a new item with no data yet stranded where it was made. **Poll the list, read what moved**: `listVaultBackups()` is cheap and carries `createdAt` for every copy the other devices hold; call it once a minute and read a sibling's copy (`retrieveFromVault({ across: 'devices', device })`) only when that stamp changed, with a full read every few rounds.

#### 6. Keep the device listed _(3.10.0)_

A sixth rule, learned the hard way: the conductor's networking (kitsune2 0.4.x) re-sends each agent's note to the bootstrap every 15 minutes, retries a refused send unchanged on a backoff that reaches 5 minutes, and the server refuses notes older than 3 minutes. A device that is awake and cut off for more than 3 minutes across a re-sign (Wi-Fi gone, server down) is never listed again until its conductor restarts; a request caught by a laptop sleep never times out. Sleep itself is harmless. Measured 2026-10-19. `keepRegistered` is the cure Flowsta's own apps ship - no restart:

```typescript
import { keepRegistered } from '@flowsta/holochain';

// Once the conductor is up (any @holochain/client AdminWebsocket 0.20+):
const keeper = keepRegistered({
  adminWebsocket,
  servers: [
    { url: 'https://bootstrap.example.com' },                       // open
    // { url: 'https://bootstrap.flowsta.com', authMaterialBase64 }, // sign-in gated
  ],
  log: (line) => console.info(line),
});
// on shutdown: keeper.stop()
```

Once a minute it reads the conductor's own fresh notes over the admin port, PUTs the ones a server lacks (notes 45 s to 170 s old: old enough that the conductor has plainly not sent them, young enough to be accepted), and hands the conductor listed peers it has not heard of (`addAgentInfo`) - against every server you name, so a second server is a line in a list. Each note is registered at most once (the conductor's own rate), and a listing at the server's cap of 32 notes per network (`RENDEZVOUS_LISTING_CAP`) is not read as a stall - in a network with more agents than that a note is simply evicted. A stall is judged only on the server the conductor itself was configured with (its config's `network.bootstrap_url`): the first in `servers`, or `conductorServer` when the conductor started on another one because the first was down. On the other servers the conductor never registers, so the keeper's registrations there are extra reach - other devices still find this one if the conductor's server goes dark - counted in `registeredElsewhere` and said once. It writes a line only when the picture changes: the first time it stepped in, when the conductor registers again, when no server answers. `intervalMs: 0` gives you `runOnce()` for your own loop; `parseRendezvousNote`, `rendezvousIdCore`, `notesToRegister`, `notesToFeed` and `isConductorsRendezvous` are exported too.

### CAL §4.2.1 — keys come from the Vault, not the backup _(2.4.0+)_

A `BackupPayload` carries **data only**. It does not — and should not — carry the user's cryptographic keys: their identity lives in their Flowsta Vault, and your app never holds the key material.

CAL §4.2.1 (the user's data **plus** the keys to operate it) is satisfied at the Vault level. The Vault's "Export All Data" bundles the user's data **plus the device seed** — the key material their 24-word recovery phrase derives — so the export is self-sufficient: they can re-derive their identity on any compatible Holochain conductor and use their data, with no lock-in.

To get a user's data back on a new device the recommended path is **recognition**: they sign in with their Flowsta identity, the Vault recognises their agent set, and their on-network data re-syncs from the DHT — no replay or key import. (`restoreFromVault` above remains available if your app wants to explicitly replay its backed-up records onto a fresh source chain instead.)

### `dumpCellStateForBackup(options)` _(2.4.0+)_

Build a canonical-shape `records[]` array from a Holochain admin `dumpFullState` call. Used internally by `startAutoBackup`'s v2.4 signature; exposed so apps can serialise to file (debug) or transform before posting:

```typescript
import { dumpCellStateForBackup } from '@flowsta/holochain';

const { records, summary } = await dumpCellStateForBackup({
  adminWebsocket: adminWs,
  cellId: gamesCellId,
  agentPubKey: myAgentBytes,
  roleName: 'games',
  decodeRecordForExport: (entryType, entryB64) =>
    invoke('decode_record_for_export', { entryType, entryBytesB64: entryB64 }),
});
```

### `authenticateWithVault(challenge, options?)`

Sign a Flowsta auth challenge through the local Vault ("Sign in with your Vault"). Browser-safe: plain `fetch`, no dependencies. The user approves in a Vault dialog; a locked Vault brings its unlock screen forward and holds the request through the unlock (the call waits up to 125 s).

```typescript
import { authenticateWithVault } from '@flowsta/holochain';

// 1. A challenge from the Flowsta API
const { challenge } = await fetch('https://auth-api.flowsta.com/auth/vault/challenge', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ client_id: YOUR_CLIENT_ID }),
}).then((r) => r.json());

// 2. The Vault signs it - pass the challenge EXACTLY as issued
const result = await authenticateWithVault(challenge, {
  appName: 'ChessChain',
  reason: 'Sign in to ChessChain',
  clientId: YOUR_CLIENT_ID,   // 3.2.0: needed for scopes
  scopes: ['email'],          // 3.2.0: ask for the email in the same dialog
});
// { signature, agentPubKey, did, email?, emailVerified? }

// 3. Exchange for a session
await fetch('https://auth-api.flowsta.com/auth/vault/token', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ challenge, signature: result.signature, agent_pub_key: result.agentPubKey }),
});
```

Options: `{ ipcUrl?, appName?, reason?, clientId?, scopes? }`. With `clientId` + `scopes: ['email']` _(3.2.0, Vault 1.3.0+)_ the dialog shows the user the address that will be shared and says your app receives it as text it can keep; if they allow, `email` and `emailVerified: true` come back and the Vault files the same grant with Flowsta, so `/oauth/userinfo` agrees. Scopes your app is not registered for are ignored, an unverified email is never offered, a remembered site still sees the dialog the first time it asks for email, and the user can stop sharing at any time in the Vault's Connections page. Throws `VaultBlockedError` _(3.1.0)_, `VaultNotFoundError`, `VaultLockedError` (only if the user does not unlock in time), `UserDeniedError`, `IdentityMismatchError` _(3.0.0)_, or `FlowstaHolochainError` with code `'timeout'`. On Safari, Brave and phones use `startRelayLogin` instead (see the browser table below).

### `getVaultStatus(ipcUrl?, link?)`

Pass `{ clientId, localAgentPubKey? }` as the second argument _(3.11.0)_ to say which linked app is asking, so the profile fields are your app's own when several apps share its origin; the call then sends `client_id` and the stored link token. Without it the request is unchanged.

Check if Flowsta Vault is running and unlocked. When the vault is unlocked, the returned `VaultStatus` carries the currently-active account's profile fields so you can render a `Signed in as ${displayName}` chip without hitting `/status` directly:

- `displayName` _(2.3.0+)_ — scope-gated by `display_name`
- `profilePicture` _(2.3.0+)_ — scope-gated by `profile_picture`
- `webUsername` _(2.4.1+)_ — scope-gated by `username`
- `email` + `emailVerified` _(3.2.0+, Vault 1.3.0+)_ — present only after the user allowed your app's `email` scope **in a Vault dialog** (request it on `authenticateWithVault` with `scopes: ['email']`); only a verified address is ever shared, and the user is told your app receives it as text it can keep
- `activeIdentity` _(3.5.0+, Vault 1.5.0+)_ — the identity the Vault holds, reported unlocked or locked; `identityEpoch` counts every identity change on that device (compare epochs, not keys: A→B→A is still a change); `instanceId` names the answering Vault process

Scopes are configured per `client_id` at [dev.flowsta.com](https://dev.flowsta.com); the user approves them once at link time. Fields are `undefined` until granted.

```typescript
const status = await getVaultStatus();
if (status.blocked) {
  // 3.1.0: the BROWSER refused the loopback request (Chrome's Local
  // Network Access permission). The Vault may be running - point the user
  // at the browser's site settings, or offer relay login. Never "install".
} else if (!status.running) {
  // Prompt user to open Flowsta Vault
} else if (status.unlocked) {
  console.log(`Signed in as ${status.displayName ?? 'Flowsta Account'}`);
  if (status.webUsername) console.log(`@${status.webUsername}`);
}
```

### Which browsers reach the Vault _(verified 2026-08, re-checked 2026-09)_

Every loopback call here targets `http://127.0.0.1` from your page. Who lets that through:

| Browser | Reaches the Vault? | What to do |
|---|---|---|
| Chrome / Edge / other Chromium | **Yes, behind a permission** - Chrome 142+ asks "Look for and connect to any device on your local network" on the first request (Chrome 145+: "Apps on device"). | Nothing special to send; a denial surfaces as `status.blocked` / `VaultBlockedError` - show the settings path, not "install the Vault" |
| Firefox | **Yes** (loopback exempt from mixed-content blocking since Firefox 55; its own Local Network Access check currently auto-allows) | Direct path |
| Safari | **No** (WebKit treats loopback as mixed content; WebKit merged a Local Network Access permission check in September 2026, but until Safari ships the prompt it still refuses) | `startRelayLogin` + `openVaultDeepLink` |
| Brave | **No** unless the site is on Brave's `localhost-permission-allow-list` (silent block; `navigator.brave.isBrave()` detects it) | Relay, or tell the user about `brave://settings/content/localhostAccess` |
| Phones | No Vault on the device | `startRelayLogin` (typed code) |
| Desktop apps (Tauri/Electron) | Yes | Direct path |

`loopbackPermissionState()` _(3.1.0)_ returns `'granted' | 'denied' | 'prompt' | 'unknown'` if you want to explain the prompt before it appears.

### `onIdentityChanged(callback, options?)`

Polls the Vault (5 s by default) and calls back with `(next, previous)` when the identity it holds changes. Starts from the bound identity. With Vault 1.5.0 it compares `identityEpoch` and sees the switch even while the Vault is locked _(3.5.0)_; older Vaults are watched by key while unlocked. Returns a stop function.

### `reconnectIdentity({ clientId, localAgentPubKey })` _(3.4.0)_

Call it when `onIdentityChanged` fires (or at startup when `getVaultIdentity()` differs from `getBoundIdentity()`), after your app has swapped to that identity's own data (`partitionKeyFor`). If the identity now in the Vault already holds a link for your app, the binding moves silently (`reconnected`); if not, you get `approval_needed` and run `linkFlowstaIdentity` as for a stranger. `locked` and `offline` change nothing. Every call still asserts the bound identity per request - this helper is the UX, not the safety.

```typescript
const r = await reconnectIdentity({ clientId: CLIENT_ID, localAgentPubKey: myProfileAgentKey });
if (r.state === 'approval_needed') await linkFlowstaIdentity({ appName, clientId: CLIENT_ID, localAgentPubKey: myProfileAgentKey });
```

Also in 3.4.0: `resolveVaultUrl` sweeps the three ports in parallel and prefers the unlocked Vault holding your bound identity; `signDocument` and `authenticateWithVault` send `expected_identity`; `onIdentityChanged` starts from the binding; `getVaultIdentity()`.

Also in 3.5.0 (pairs with Vault 1.5.0, harmless before): `resolveVaultUrl` ranks a locked Vault that holds your bound identity above an unlocked Vault holding someone else - loopback ports are shared by every user account on a computer, so the unlocked one may not be this person's; `getFlowstaLinkStatus` and `listVaultBackups` send `expected_identity` in the query string when bound, and a 1.5.0 Vault under a different identity refuses them; `getVaultStatus` carries `activeIdentity`, `identityEpoch` and `instanceId`.

### `partitionKeyFor(agentPubKey)` _(3.3.0)_

The key the Flowsta apps use to keep one identity's data apart from another's: the first 16 hex characters of SHA-256 over the agent key's 39 raw bytes. It is the same for the base64url and base58 spellings of a key, and the same key the Flowsta Vault and ProofPoll use for their own per-identity folders. Resolves to `null` when the string is not an agent key.

Use it when your app keeps data for more than one Flowsta identity on the same device or origin - an IndexedDB database, a folder, a key prefix - so the storage is named after the identity without the agent key itself appearing in a name. `getBoundIdentity()` is one slot per origin (the identity the app operates under now, overwritten by the next `linkFlowstaIdentity`), so treat it as the pointer to the active partition, not as a history.

```typescript
const { agentPubKey } = await linkFlowstaIdentity({ clientId, appName });
const partition = await partitionKeyFor(agentPubKey); // e.g. 'dd5ccd5218d2630e'
const db = await openDB(`myapp-${partition}`);
```

### `getFlowstaLinkStatus(options)` _(2.3.0)_

Returns the canonical three-state link status. This is the recommended
replacement for `checkFlowstaLinkStatus` — the old boolean conflated
"Vault running, doesn't recognise this app's agent" and "Vault not
running right now", which led apps to silently revoke users when the
Vault was simply closed.

```typescript
import { getFlowstaLinkStatus } from '@flowsta/holochain';

const status = await getFlowstaLinkStatus({
  clientId: import.meta.env.VITE_FLOWSTA_CLIENT_ID,
  localAgentPubKey: myAgentKey,
});

switch (status.state) {
  case 'linked':
    // Vault is running and recognises this app's agent. Full access.
    break;
  case 'unlinked':
    // Vault is running but doesn't recognise this app's agent — the
    // user unlinked from Vault's UI, switched Flowsta accounts, or
    // restored a fresh Vault from a different recovery phrase. Surface
    // a "reconnect or disconnect" prompt rather than silently revoking.
    break;
  case 'offline':
    // Vault not reachable. Trust local link state as authoritative —
    // the Vault may simply be closed.
    break;
}
```

The recommended UX pattern: render a top-of-page banner when state is
`unlinked`, explaining the mismatch and offering "Reconnect" (re-link
with the current Vault account) or "Disconnect" (deliberately revoke).
Never auto-revoke on `unlinked` — past data created against the local
agent stays the user's regardless of their Vault link choice.

ProofPoll has the reference implementation: see
[ProofPoll/src/lib/context.ts](https://github.com/WeAreFlowsta/ProofPoll/blob/main/src/lib/context.ts)
and [ProofPoll/src/routes/layout.tsx](https://github.com/WeAreFlowsta/ProofPoll/blob/main/src/routes/layout.tsx)
for the layout-level banner + greyed-out profile chip pattern.

### `revokeFlowstaIdentity(options)`

Tell the Vault your app is unlinking, and wait for what it did. Never throws.

| Option | Type | Required | Description |
|--------|------|----------|-------------|
| `appName` | `string` | Yes | Your app's name |
| `localAgentPubKey` | `string` | Yes | The install key the app linked with |
| `clientId` | `string` | No | From dev.flowsta.com. Pass it _(3.11.0)_; default: the app that linked last from this storage |
| `ipcUrl` | `string` | No | Default: sweeps `127.0.0.1:27777-27779` |

Returns `{ reachable, removed }` _(3.11.0)_ after waiting up to 10 seconds for the Vault's answer:

- `reachable: true, removed: true`: the Vault removed the link.
- `reachable: true, removed: false`: the Vault answered and removed nothing (it had no such link, or did not accept the request).
- `reachable: false`: no Vault answered. Your app is disconnected on its own side and the Vault still lists it.

```typescript
const { reachable, removed } = await revokeFlowstaIdentity({ appName, clientId, localAgentPubKey });
showNotice(
  reachable
    ? 'Disconnected.'
    : 'Disconnected here. Your Vault was not reachable and still lists this app.',
);
```

The stored link token is presented, and forgotten once the link is removed. An app may remove only its own link. Before 3.11.0 this call gave up after 3 seconds and returned `{ success }`; `success` is still returned (it equals `removed`), so existing callers keep working. With a Vault older than link tokens, `removed` follows that Vault's `success`.

### `checkFlowstaLinkStatus(options)` _(deprecated — use `getFlowstaLinkStatus`)_

Returns a `{ linked: boolean }` indicating whether Vault still recognises
the agent. Kept for backwards compatibility; new code should use
`getFlowstaLinkStatus` to distinguish the offline state from a genuine
unlink.

### `getFlowstaTeams(options?)` _(unreleased, Flowsta Vault 2.0+)_

Teams are made in Flowsta Vault. A team adds your app there, and its agreement then says who can do each thing your app declared in its registration at dev.flowsta.com. This call tells your app which of the person's teams those are and what the person may do in each.

```typescript
import { getFlowstaTeams, canInTeam } from '@flowsta/holochain';

const { teams } = await getFlowstaTeams({ clientId: 'your-client-id' });
for (const team of teams) {
  console.log(team.title, team.roles);            // "Book club", ["member"]
  if (canInTeam(team, 'app:yourapp:polls:create')) showCreatePoll(team.team);
}
```

Each team: `team` (its id, the same for every member), `title`, `ended`, `roles` (the person's, in the team's own words), `can` (`{ power, says, how }`, where `how` is `do` or `ask`), `paused` (your app's tools paused in the team now), and `read` and `contribute` (whether the team's agreement lets the person read what the team keeps, and add to it). A team that has not added your app is never listed, and neither is anyone else in a team.

When there is no team yet, `openVaultTeams()` opens the Vault on New team; `openVaultTeams(team.team)` opens a team on "Add an app".

The first call asks the person once in the Vault, so it can take up to a minute; later calls answer at once. Throws `UserDeniedError` when they say no, `NoTeamPowersError` when your registration declares nothing for teams, and the usual `VaultLockedError`, `VaultNotFoundError`, `IdentityMismatchError` and `LinkTokenError`.

### `getFlowstaTeamSpace(options)` _(unreleased, Flowsta Vault 2.0+)_

A team's space for your app: a network seed and a key. Every member's Vault makes the same two values for your app, and no one outside the team, and no other app, can make them. Install your app's network for the team with the seed and only the team's members can join it; seal what you keep for the team with the key.

```typescript
import { getFlowstaTeamSpace } from '@flowsta/holochain';

const space = await getFlowstaTeamSpace({ clientId: 'your-client-id', team: team.team });
space.networkSeed; // 64 hex characters: the network seed for this team's network of your app
space.key;         // Uint8Array, 32 bytes
space.generation;  // goes up when the team moves to a new home
```

The Vault gives a space only for a team the person is in, that goes on, and whose agreement names your app. If the person has not yet let your app see their teams, the Vault asks them once, as `getFlowstaTeams` does.

Ask again each time your app starts, and keep neither value outside the device. When someone is removed from a team, the team moves to a new home and `generation` goes up: the seed and the key are new, the removed person's Vault is never given them, and your app moves what the team keeps to the new space. The removed person still knows the old space and whatever was in it. For a short while after a move, members whose Vaults have not caught up are still given the old space.

Throws `NoSuchTeamError` when the person is in no such team that uses your app, a `FlowstaHolochainError` with code `not_ready` when the team's home has not reached this device yet (try again shortly), and otherwise what `getFlowstaTeams` throws.

### `checkFlowstaTeam(options)` _(unreleased, Flowsta Vault 2.0+)_

Ask the person's Vault about identities your app met in a team's space: whether each is in the team, as a person or an AI, and what the team's agreement lets them do in your app.

A team's space is a network anyone holding its seed can write to, and your app's network cannot read the team's history. So before your app shows or counts what someone else wrote there, it asks the Vault of the person in front of it. That Vault holds the team's signed history and checks it. Every member's Vault reads the same history, so every member's copy of your app reaches the same answer.

```typescript
import { checkFlowstaTeam, memberCanInTeam } from '@flowsta/holochain';

const checked = await checkFlowstaTeam({
  clientId: 'your-client-id',
  team: team.team,
  who: polls.map((poll) => poll.authorDid), // 200 at most
});

const shown = polls.filter((poll) => memberCanInTeam(checked, poll.authorDid, 'app:polls:polls:create'));
```

Each member in the answer has `did`, `kind` (`'person'`, `'ai'`, or `null` for anyone who is not in the team) and `can` (the powers they act on in your app). `memberCanInTeam(checked, did, power)` is true when they hold the power, the team has not ended, and the power's tool is not paused. The Vault answers only about the identities you name: it gives no app the team's list of members. It reads the team as it stands now.

Throws what `getFlowstaTeamSpace` throws.

### `sealWithFlowsta(options)` and `checkFlowstaSeal(options)` _(unreleased, Flowsta Vault 2.0+)_

A public date for something your app holds. Hash it (a document, a result, a move in a game), and the person's Vault seals the 32 bytes on the identity's next public record, written once a day. That record is a single root: it says nothing of what was sealed, how many things, or for which app. The Vault asks the person once for your app.

```typescript
import { sealWithFlowsta, checkFlowstaSeal } from '@flowsta/holochain';

const asked = await sealWithFlowsta({ clientId: 'your-client-id', hash }); // Uint8Array(32) or 64 hex characters
// Later, with the same hash: asked.sealed is true and asked.seal holds the seal.

const checked = await checkFlowstaSeal({ clientId: 'your-client-id', seal });
// checked.app, checked.hash, checked.sealedBy: [{ did, sealedAt }]
```

Ask again with the same bytes to learn where the seal stands; nothing is sealed twice. Pass `now: true` to have the record written at once, a few times a day for each app at most: past that, or soon after your last one, the seal waits for the next record. Keep the seal with the thing it dates, or hand it to anyone: any Vault checks it, and nothing is asked of the person who checks. A seal is bound to your app's registration. Before trusting a date, compare `checked.app` and `checked.hash` with what you expected; `sealedBy` holds the identity the seal names once their public record bears it out, and is empty until then. The time is the one the record states: the sealing device sets it, and the network holds it to within minutes of its own.

`sealWithFlowsta` throws `UserDeniedError` when the person says no, and a `FlowstaHolochainError` with code `too_many_waiting` or `not_ready`. `checkFlowstaSeal` throws one with code `invalid_seal` when the seal does not hold together.

### `signDocument(options)`

Ask the Vault to sign a file hash. The user sees an approval dialog showing your app name and the file's label + hash. If they approve, the Vault signs with their Ed25519 device key and (if the signing DNA is installed) commits a `SignatureRecord` to the DHT.

```typescript
import { signDocument } from '@flowsta/holochain';

const result = await signDocument({
  clientId: 'your_flowsta_app_client_id',
  appName: 'My Desktop App',
  fileHash: 'a7f3b9c1e2d4...', // SHA-256 hex
  label: 'Report.pdf',
  intent: 'authorship',
  aiGeneration: 'none',
  contentRights: {
    license: 'cc-by',
    aiTraining: 'not_allowed',
    contactPreference: 'allow_contact_requests',
  },
});

console.log(result.signature);    // Base64 Ed25519 signature
console.log(result.agentPubKey);  // uhCAk... agent pub key
console.log(result.actionHash);   // DHT action hash (or null)
```

Throws:
- `VaultNotFoundError` — Vault isn't running
- `VaultLockedError` — Vault is running but locked
- `UserDeniedError` — User rejected the request
- `SigningDnaNotInstalledError` — Vault is too old
- `IdentityMismatchError` — the Vault holds a different identity than the one this app is bound to (v3)

Your app must be linked in the Vault (via `linkFlowstaIdentity`) and origin-stable across calls — `/sign-document` is gated on caller origin matching a linked app.

### `getSigningStatus(ipcUrl?)`

Lightweight check to decide whether to render a "Sign with Flowsta" button.

```typescript
const status = await getSigningStatus();
if (status.available) {
  // Show the sign button
}
```

Returns `{ available, vaultRunning, vaultUnlocked }`. Does **not** prompt the user or require an approval.

## Error Handling

| Error | When | Suggested UX |
|-------|------|--------------|
| `VaultNotFoundError` | Vault not running | "Install or start Flowsta Vault" |
| `VaultBlockedError` _(3.1.0)_ | The browser refused the loopback request (Local Network Access permission denied; Brave's localhost block). The Vault may be running. | "Allow this site to reach apps on your device in the browser's site settings" - or offer relay login. Never "install the Vault" |
| `VaultLockedError` | Vault is locked | "Please unlock your Flowsta Vault" |
| `UserDeniedError` | User rejected dialog | "Identity linking cancelled" |
| `InvalidClientIdError` | Bad client_id | "App not registered at dev.flowsta.com" |
| `MissingClientIdError` | No client_id | Developer error |
| `ApiUnreachableError` | Can't verify app | "Check internet connection" |
| `BackupTooLargeError` _(2.4.0)_ | Payload exceeds Vault's 50 MB per-app limit | "Backup too large — try clearing old entries" |
| `DispatcherFailedError` _(2.4.0)_ | A `restoreFromVault` dispatcher threw on a record | Surface in the restore summary; offer retry |
| `RestoreInProgressError` _(2.4.0)_ | Concurrent `restoreFromVault` calls collided | Disable the restore button while one is running |
| `DecodeFailedError` _(2.4.0)_ | `decodeRecordForExport` threw on an entry | Backup continues; record carries `_warning: "decode_failed"` |
| `EmptyBackupSkippedError` _(3.0.0: every write; introduced 2.6.0)_ | A backup write was refused: an empty payload would overwrite a non-empty Vault backup | Not a failure — finish recovery; the next non-empty backup writes normally |
| `LinkTokenError` _(3.11.0)_ | The Vault does not accept this app's link token (`code: 'invalid_link_token'`: the app was disconnected in the Vault or linked again elsewhere; the SDK has forgotten the token), or the link needs its token and the app holds none (`code: 'link_token_required'`) | "Reconnect to your Vault" - run `linkFlowstaIdentity` again |
| `AppAmbiguousError` _(3.11.0)_ | Several linked apps share this origin and the call did not say which one it is | Developer error: pass `clientId`, or link through `linkFlowstaIdentity` so the SDK holds a token |
| `OriginNotRegisteredError` _(3.11.0)_ | `linkFlowstaIdentity` from an origin that is not on the list the app registered at dev.flowsta.com. No dialog is shown | Developer error: add the origin to the app |
| `VaultRequestRefusedError` _(3.11.0)_ | The request reached the Vault under a name other than `127.0.0.1` / `localhost` (`code: 'not_addressed_here'`), or a request carried no `Origin` where one is needed: a browser's POST, or a request to connect from a program that is not a page, which calls `setVaultOrigin` first (`code: 'origin_required'`) | Developer error: call `http://127.0.0.1:<port>` with a normal `fetch` |
| `IdentityMismatchError` _(3.0.0)_ | The Vault's active identity differs from the one this app is bound to (writes), or a backup doesn't decrypt under the active identity (reads, Vault 409) | "Unlock the matching Vault, or sign in again" |

```typescript
import { linkFlowstaIdentity, VaultNotFoundError, UserDeniedError } from '@flowsta/holochain';

try {
  const result = await linkFlowstaIdentity({ ... });
} catch (error) {
  if (error instanceof VaultNotFoundError) {
    showMessage('Please install and open Flowsta Vault');
  } else if (error instanceof UserDeniedError) {
    showMessage('Identity linking was cancelled');
  }
}
```

## Integration Guide

### 1. Add zomes to your DNA

Pin the tag for your Holochain line: `v0.4.0` for Holochain 0.7.1, `v0.3.0` for 0.6.x.

```toml
# integrity Cargo.toml
[dependencies]
flowsta-agent-linking-integrity = { git = "https://github.com/WeAreFlowsta/flowsta-agent-linking", tag = "v0.4.0" }

# coordinator Cargo.toml
[dependencies]
flowsta-agent-linking-coordinator = { git = "https://github.com/WeAreFlowsta/flowsta-agent-linking", tag = "v0.4.0" }
```

```yaml
# dna.yaml
integrity:
  zomes:
    - name: agent_linking_integrity
      bundled: ../../target/.../flowsta_agent_linking_integrity.wasm
coordinator:
  zomes:
    - name: agent_linking
      bundled: ../../target/.../flowsta_agent_linking_coordinator.wasm
      dependencies:
        - name: agent_linking_integrity
```

### 2. Install SDK

```bash
npm install @flowsta/holochain
```

### 3. Register your app

Register at [dev.flowsta.com](https://dev.flowsta.com) to get a `client_id`.

### 4. Link and query

See [Quick Start](#quick-start) above.

## License

MIT
