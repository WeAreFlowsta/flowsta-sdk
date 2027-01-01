/**
 * Flowsta Holochain SDK
 *
 * Enables third-party Holochain applications to link their agent keys
 * with the user's Flowsta Vault identity. The Vault acts as a local
 * identity provider (like MetaMask for Ethereum) for Holochain apps.
 *
 * The developer adds the `flowsta-agent-linking` Rust crate to their DNA,
 * then uses this SDK to request a signed identity attestation from the
 * Vault via IPC. The attestation is committed to their own DHT as an
 * `IsSamePersonEntry` that anyone can verify via Ed25519 cryptography.
 *
 * @example
 * ```typescript
 * import { linkFlowstaIdentity } from '@flowsta/holochain';
 *
 * const result = await linkFlowstaIdentity({
 *   appName: 'ChessChain',
 *   clientId: 'flowsta_app_abc123...',
 *   localAgentPubKey: myAgentKey, // uhCAk... format
 * });
 *
 * // Pass to your zome's create_external_link
 * await appWebsocket.callZome({
 *   role_name: 'chess',
 *   zome_name: 'agent_linking',
 *   fn_name: 'create_external_link',
 *   payload: {
 *     external_agent: decodeHashFromBase64(result.payload.vaultAgentPubKey),
 *     external_signature: base64ToSignature(result.payload.vaultSignature),
 *   },
 * });
 * ```
 */

import { identityKey, sameIdentity, toBase64, toHex, whyNotSigned } from './signed';

// ── Error Classes ──────────────────────────────────────────────────

export class FlowstaHolochainError extends Error {
  constructor(
    message: string,
    public code: string,
    public description?: string,
  ) {
    super(message);
    this.name = 'FlowstaHolochainError';
  }
}

export class VaultNotFoundError extends FlowstaHolochainError {
  constructor() {
    super(
      'Flowsta Vault is not running. The user must open Flowsta Vault.',
      'vault_not_found',
    );
    this.name = 'VaultNotFoundError';
  }
}

/**
 * The BROWSER refused to let this page reach the Vault's loopback address -
 * Chrome 142+'s Local Network Access permission was denied (or Brave's
 * localhost block). The Vault may well be running; the page just can't see
 * it. Don't tell the user to install a Vault they have: point them at the
 * browser's site settings (Chrome: Privacy and security → Site settings →
 * Local network access / "Apps on device") or offer relay login.
 */
export class VaultBlockedError extends FlowstaHolochainError {
  constructor() {
    super(
      'The browser blocked this page from reaching Flowsta Vault on this computer (local network access permission). Allow it in the browser\'s site settings, or sign in with a relay code.',
      'vault_blocked',
    );
    this.name = 'VaultBlockedError';
  }
}

export class VaultLockedError extends FlowstaHolochainError {
  constructor() {
    super(
      'Flowsta Vault is locked. The user must unlock it first.',
      'vault_locked',
    );
    this.name = 'VaultLockedError';
  }
}

export class UserDeniedError extends FlowstaHolochainError {
  constructor(message = 'User denied the identity link request.') {
    super(
      message,
      'user_denied',
    );
    this.name = 'UserDeniedError';
  }
}

export class InvalidClientIdError extends FlowstaHolochainError {
  constructor(message?: string) {
    super(
      message || 'Invalid client_id. Register your app at dev.flowsta.com',
      'invalid_client_id',
    );
    this.name = 'InvalidClientIdError';
  }
}

export class MissingClientIdError extends FlowstaHolochainError {
  constructor() {
    super(
      'client_id is required. Register your app at dev.flowsta.com to get one.',
      'missing_client_id',
    );
    this.name = 'MissingClientIdError';
  }
}

export class ApiUnreachableError extends FlowstaHolochainError {
  constructor() {
    super(
      'Could not verify app with Flowsta. Check internet connection.',
      'api_unreachable',
    );
    this.name = 'ApiUnreachableError';
  }
}

export class BackupTooLargeError extends FlowstaHolochainError {
  constructor(sizeBytes: number, maxBytes: number) {
    super(
      `Backup payload is ${sizeBytes} bytes, exceeds Vault limit of ${maxBytes} bytes.`,
      'backup_too_large',
    );
    this.name = 'BackupTooLargeError';
  }
}

/**
 * Thrown by `restoreFromVault` when EVERY record fails to dispatch (a broken
 * dispatcher, not bad data). Partial failures do NOT throw — they're returned
 * in `RestoreFromVaultResult.failed`.
 */
export class DispatcherFailedError extends FlowstaHolochainError {
  constructor(
    public readonly record: BackupRecord,
    public readonly cause: unknown,
  ) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(
      `Restore dispatcher failed for ${record.entryType}: ${reason}`,
      'dispatcher_failed',
    );
    this.name = 'DispatcherFailedError';
  }
}

export class RestoreInProgressError extends FlowstaHolochainError {
  constructor() {
    super(
      'A restore operation is already in progress for this client_id.',
      'restore_in_progress',
    );
    this.name = 'RestoreInProgressError';
  }
}

/**
 * Reserved. Decode failures during backup do NOT throw — the record keeps its
 * signed `raw_record` (restore is unaffected) and `human_readable` degrades to
 * `{ _warning: 'decode_failed' }`. This class exists for apps that want to
 * throw it from their own decoders.
 */
export class DecodeFailedError extends FlowstaHolochainError {
  constructor(public readonly entryType: string, public readonly cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(
      `Decoder failed for entry type "${entryType}": ${reason}`,
      'decode_failed',
    );
    this.name = 'DecodeFailedError';
  }
}

/**
 * An auto-backup was skipped because writing it would have replaced a
 * non-empty Vault backup with an EMPTY one (v2.6.0+).
 *
 * This is the fresh-install trap: after a reinstall or on a new device, the
 * app's source chain is empty while the user's Vault still holds their real
 * backup - and `startAutoBackup` fires immediately on start. Without this
 * guard, that first write destroys the Vault copy (records AND any keys the
 * payload carries) before the user has recovered anything.
 *
 * Delivered to `onError` so apps can tell the skip apart from a failure.
 * It is not an error in the user's world - the right response is usually to
 * finish recovery (recognition or `restoreFromVault`), after which the next
 * backup carries real records and writes normally.
 */
export class EmptyBackupSkippedError extends FlowstaHolochainError {
  constructor() {
    super(
      'Backup skipped: this payload has no user records but the Vault backup does. ' +
        'Recover this device first (recognition or restoreFromVault); the next ' +
        'non-empty backup will write normally.',
      'empty_backup_skipped',
    );
    this.name = 'EmptyBackupSkippedError';
  }
}

/**
 * The Vault holds a DIFFERENT identity than this app is bound to (or than a
 * stored backup was written under). Thrown instead of proceeding, because
 * every write against the wrong identity is potential data loss and every
 * read is another identity's data.
 *
 * Do NOT treat this like `EmptyBackupSkippedError` and retry after a restore:
 * the right response is to stop, tell the user which identity the app
 * belongs to, and let them switch the Vault (or re-link deliberately with
 * `linkFlowstaIdentity`, which re-binds).
 */
export class IdentityMismatchError extends FlowstaHolochainError {
  constructor(
    public readonly expected?: string,
    public readonly actual?: string,
    detail?: string,
  ) {
    super(
      detail ||
        'The Vault is signed in to a different identity than this app is linked to. ' +
          'Switch the Vault back to the linked identity, or re-link this app deliberately.',
      'identity_mismatch',
    );
    this.name = 'IdentityMismatchError';
  }
}

/**
 * The Vault refused the link token this app presented, or refused a call
 * that needs one. _(3.11.0, Vault with link tokens)_
 *
 * `code` says which:
 * - `invalid_link_token`: the token matches no link (the app was
 *   disconnected in the Vault, or linked again elsewhere, which ends the
 *   older token). The SDK has already forgotten the stored token.
 * - `link_token_required`: this app's link only answers with its token, and
 *   the call carried none (the app's storage was cleared, or the token is
 *   kept somewhere the SDK was not told about - see `setVaultLinkToken`).
 *
 * Either way the cure is the same: run `linkFlowstaIdentity` again. The
 * person approves once and the app gets a fresh token.
 */
export class LinkTokenError extends FlowstaHolochainError {
  constructor(code: 'invalid_link_token' | 'link_token_required', description?: string) {
    super(
      description ||
        (code === 'invalid_link_token'
          ? 'The Vault no longer recognizes this app\'s link. Link the app again with linkFlowstaIdentity.'
          : 'This app\'s link needs its link token and none was sent. Link the app again with linkFlowstaIdentity.'),
      code,
      description,
    );
    this.name = 'LinkTokenError';
  }
}

/**
 * Several linked apps on this computer share this app's origin (two desktop
 * apps built on the same webview scheme, for example) and the call did not
 * say which one it is. Pass your `clientId` to the call, or link with
 * `linkFlowstaIdentity` so the SDK holds a link token. _(3.11.0)_
 */
export class AppAmbiguousError extends FlowstaHolochainError {
  constructor(description?: string) {
    super(
      description ||
        'Several apps on this computer share this origin. Pass your clientId so the Vault knows which app is calling.',
      'app_ambiguous',
      description,
    );
    this.name = 'AppAmbiguousError';
  }
}

/**
 * The app has registered the origins it calls from at dev.flowsta.com, and
 * this request came from an origin that is not on that list. Thrown by
 * `linkFlowstaIdentity`; no dialog is shown. Add the origin to the app at
 * dev.flowsta.com. _(3.11.0)_
 */
export class OriginNotRegisteredError extends FlowstaHolochainError {
  constructor(description?: string) {
    super(
      description ||
        'This origin is not registered for the app. Add it to the app\'s origins at dev.flowsta.com.',
      'origin_not_registered',
      description,
    );
    this.name = 'OriginNotRegisteredError';
  }
}

/**
 * The Vault refused the request because of how it arrived, before looking
 * at what it asked. _(3.11.0)_
 *
 * `code` says which:
 * - `not_addressed_here`: the request reached the Vault under a name other
 *   than `localhost`, `127.x.x.x` or `::1` (`host.docker.internal`, a
 *   `*.localhost` name). Call the Vault at `http://127.0.0.1:<port>`.
 * - `origin_required`: the request carried no `Origin` where one is needed.
 *   From a page, call the Vault with a normal cross-origin `fetch`. From a
 *   program that is not a page (Node, an Electron main process), a request
 *   to connect needs the app's registered origin: call `setVaultOrigin`
 *   first.
 */
export class VaultRequestRefusedError extends FlowstaHolochainError {
  constructor(code: 'not_addressed_here' | 'origin_required', description?: string) {
    super(
      description ||
        (code === 'not_addressed_here'
          ? 'The Vault only answers requests addressed to this computer (127.0.0.1 or localhost).'
          : 'The Vault refused a request that carried no Origin header. A program that is not a page calls setVaultOrigin first.'),
      code,
      description,
    );
    this.name = 'VaultRequestRefusedError';
  }
}

// ── Identity binding ──────────────────────────────────────────────
//
// Bind-at-link, assert-on-call: `linkFlowstaIdentity` records the Vault
// identity it linked with, and every later Vault call refuses on a
// definite mismatch - the developer writes no code. The binding persists
// in localStorage where available (an SPA reload must not silently
// unbind - that would fail OPEN), with a module variable fallback.
//
// Key comparison decodes through BYTES: agent keys appear as
// uhCAk + base64url (Vault) and uhCAk + base58 (some API surfaces), so a
// string compare would false-mismatch. When neither form decodes, the
// comparison abstains (null) and the call proceeds - refusal requires a
// DEFINITE mismatch, never an unparseable key.

const BOUND_IDENTITY_STORAGE_KEY = 'flowsta:vault-bound-identity';
let _boundIdentityMemory: string | null = null;

function storageAvailable(): Storage | null {
  try {
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch {
    // Restricted context (some webviews throw on access).
  }
  return null;
}

/**
 * Record the Vault identity this app operates under. Called automatically by
 * `linkFlowstaIdentity` on success; exported for apps that link through
 * another channel (e.g. a stored `identity-link.json`) and want the same
 * protection.
 */
export function bindVaultIdentity(agentPubKey: string): void {
  _boundIdentityMemory = agentPubKey;
  storageAvailable()?.setItem(BOUND_IDENTITY_STORAGE_KEY, agentPubKey);
}

/**
 * The bound Vault identity, or null when nothing is bound.
 *
 * One slot per origin: this is the identity the app is operating under
 * right now, not a history. `linkFlowstaIdentity` under a second Flowsta
 * identity overwrites it. An app that keeps data for more than one identity
 * stores that data under `partitionKeyFor(agentPubKey)` and treats this
 * value as the pointer to the active partition.
 */
/** `expected_identity` for a GET's query string when this app is bound
 *  (the Vault checks it like the POST body field - 1.5.0) _(3.5.0)_. */
function expectedIdentityQuery(prefix: '?' | '&'): string {
  const bound = getBoundIdentity();
  return bound ? `${prefix}expected_identity=${encodeURIComponent(bound)}` : '';
}

export function getBoundIdentity(): string | null {
  const stored = storageAvailable()?.getItem(BOUND_IDENTITY_STORAGE_KEY);
  return stored ?? _boundIdentityMemory;
}

/** Forget the binding (app-side unlink / sign-out). */
export function clearBoundIdentity(): void {
  _boundIdentityMemory = null;
  storageAvailable()?.removeItem(BOUND_IDENTITY_STORAGE_KEY);
}

const BASE58_ALPHABET =
  '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function base58Decode(s: string): Uint8Array | null {
  let n = 0n;
  for (const c of s) {
    const v = BASE58_ALPHABET.indexOf(c);
    if (v < 0) return null;
    n = n * 58n + BigInt(v);
  }
  const bytes: number[] = [];
  while (n > 0n) {
    bytes.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  for (const c of s) {
    if (c === '1') bytes.unshift(0);
    else break;
  }
  return Uint8Array.from(bytes);
}

/**
 * Decode a `u…` agent key string to its 39 raw bytes, trying base64url then
 * base58. Returns null when neither yields a plausible holo-hash
 * (39 bytes starting 0x84 0x20 0x24).
 */
function agentKeyBytes(key: string): Uint8Array | null {
  if (!key || !key.startsWith('u')) return null;
  const body = key.slice(1);
  const plausible = (b: Uint8Array | null): b is Uint8Array =>
    !!b && b.length === 39 && b[0] === 0x84 && b[1] === 0x20 && b[2] === 0x24;

  try {
    const std = body.replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(std);
    const b = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    if (plausible(b)) return b;
  } catch {
    // fall through to base58
  }
  const b58 = base58Decode(body);
  return plausible(b58) ? b58 : null;
}

/**
 * Byte-compare two agent key strings across encodings.
 * true = same key, false = DEFINITELY different, null = cannot compare.
 */
export function agentKeysMatch(a: string, b: string): boolean | null {
  if (a === b) return true;
  const ba = agentKeyBytes(a);
  const bb = agentKeyBytes(b);
  if (!ba || !bb) return null;
  return ba.every((v, i) => v === bb[i]);
}

/** Length of the identity partition key (hex chars). */
export const PARTITION_KEY_LENGTH = 16;

/**
 * The folder-safe key the Flowsta apps use to keep one identity's data apart
 * from another's: the first 16 hex characters of SHA-256 over the agent
 * key's 39 raw bytes. Identical for the base64url and base58 spellings of
 * the same key, and identical to the key the Flowsta Vault and ProofPoll
 * use for their own per-identity folders - so an app can name
 * its storage (an IndexedDB database, a folder, a key prefix) after the
 * identity without ever writing the agent key itself into a name.
 *
 * Returns null when the string is not an agent key. Needs Web Crypto
 * (`crypto.subtle`): every browser, Node 19+.
 */
export async function partitionKeyFor(agentPubKey: string): Promise<string | null> {
  const bytes = agentKeyBytes(agentPubKey.trim());
  if (!bytes) return null;
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new FlowstaHolochainError('Web Crypto is not available in this context', 'no_crypto');
  const digest = new Uint8Array(await subtle.digest('SHA-256', Uint8Array.from(bytes)));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, PARTITION_KEY_LENGTH);
}

/** Refuse when the Vault's current identity definitely differs from the binding. */
function assertBoundIdentity(vaultAgentPubKey: string | undefined): void {
  const bound = getBoundIdentity();
  // No binding, or the Vault key is unknown (locked /status reports null,
  // which is never a mismatch) - nothing to assert.
  if (!bound || !vaultAgentPubKey) return;
  if (agentKeysMatch(bound, vaultAgentPubKey) === false) {
    throw new IdentityMismatchError(bound, vaultAgentPubKey);
  }
}

// ── Link token ────────────────────────────────────────────────────
//
// A Vault that issues link tokens answers `linkFlowstaIdentity` with a
// private token for that link. The app presents it on every later call,
// which is what tells two apps that share an origin apart (every desktop app
// on the same webview scheme does) and what proves an unlink comes from the
// app itself. The SDK keeps it per app and per install key and sends it
// without the developer writing code; an older Vault issues none and
// nothing changes.

const LINK_TOKEN_STORAGE_PREFIX = 'flowsta:vault-link-token:';
const LINK_AGENT_STORAGE_PREFIX = 'flowsta:vault-link-agent:';
const LINK_CLIENT_STORAGE_KEY = 'flowsta:vault-link-client';
const _linkMemory = new Map<string, string>();

function linkStoreGet(key: string): string | null {
  try {
    const stored = storageAvailable()?.getItem(key);
    if (stored) return stored;
  } catch {
    // Storage present but refusing reads - the memory copy stands in.
  }
  return _linkMemory.get(key) ?? null;
}

function linkStoreSet(key: string, value: string): void {
  _linkMemory.set(key, value);
  try {
    storageAvailable()?.setItem(key, value);
  } catch {
    // Full or refused - the memory copy serves this session.
  }
}

function linkStoreRemove(key: string): void {
  _linkMemory.delete(key);
  try {
    storageAvailable()?.removeItem(key);
  } catch {
    // Nothing to remove from a storage that refuses access.
  }
}

/** The install key whose token is kept under `clientId`, spelled as stored. */
function storedLinkAgent(clientId: string, localAgentPubKey?: string): string | null {
  const selected = linkStoreGet(LINK_AGENT_STORAGE_PREFIX + clientId);
  if (!localAgentPubKey) return selected;
  if (linkStoreGet(LINK_TOKEN_STORAGE_PREFIX + clientId + ':' + localAgentPubKey)) return localAgentPubKey;
  // The same key in its other spelling (base64url / base58).
  if (selected && agentKeysMatch(selected, localAgentPubKey) === true) return selected;
  return null;
}

/**
 * The link token the Vault issued for this app (`clientId`) and install key,
 * or null when there is none (never linked from here, an older Vault, or the
 * token was cleared). Without `localAgentPubKey`: the token of the install
 * key this app linked or selected last (`selectVaultLink`). _(3.11.0)_
 */
export function getVaultLinkToken(clientId: string, localAgentPubKey?: string): string | null {
  const agent = storedLinkAgent(clientId, localAgentPubKey);
  return agent ? linkStoreGet(LINK_TOKEN_STORAGE_PREFIX + clientId + ':' + agent) : null;
}

/**
 * Keep a link token for this app and install key, and make it the one later
 * calls present. Called by `linkFlowstaIdentity` on success; exported for
 * apps that keep the token elsewhere (a desktop app's own settings file)
 * and hand it to the SDK at startup. Kept in `localStorage` where
 * available, in memory otherwise. _(3.11.0)_
 */
export function setVaultLinkToken(clientId: string, localAgentPubKey: string, token: string): void {
  linkStoreSet(LINK_TOKEN_STORAGE_PREFIX + clientId + ':' + localAgentPubKey, token);
  selectVaultLink(clientId, localAgentPubKey);
}

/**
 * Forget the link token for this app and install key (without
 * `localAgentPubKey`: the one this app linked or selected last). Called by
 * the SDK when the Vault answers `invalid_link_token` and when
 * `revokeFlowstaIdentity` removed the link. _(3.11.0)_
 */
export function clearVaultLinkToken(clientId: string, localAgentPubKey?: string): void {
  const agent = storedLinkAgent(clientId, localAgentPubKey) ?? localAgentPubKey;
  if (!agent) return;
  linkStoreRemove(LINK_TOKEN_STORAGE_PREFIX + clientId + ':' + agent);
  if (localAgentPubKey && agent !== localAgentPubKey) {
    linkStoreRemove(LINK_TOKEN_STORAGE_PREFIX + clientId + ':' + localAgentPubKey);
  }
}

/**
 * Say which install key this app is using now, for an app that keeps more
 * than one (a profile per Flowsta identity). Calls that are not given a
 * `localAgentPubKey` present this key's token. `linkFlowstaIdentity` and a
 * successful `reconnectIdentity` select the key they were called with, so
 * an app with one install key never needs this. _(3.11.0)_
 */
export function selectVaultLink(clientId: string, localAgentPubKey: string): void {
  linkStoreSet(LINK_AGENT_STORAGE_PREFIX + clientId, localAgentPubKey);
  linkStoreSet(LINK_CLIENT_STORAGE_KEY, clientId);
}

/** What a Vault call presents to say which linked app it is. */
interface VaultLinkRef {
  /** The app's client id, when the call or the stored link knows it. */
  clientId?: string;
  /** The link token to present, when one is stored. */
  token?: string;
  /** Where that token is stored, so a refusal can forget exactly that one. */
  tokenClientId?: string;
  tokenAgent?: string;
}

/**
 * Work out what a call presents. A call that names no client id speaks for
 * the app that linked last from this storage. `companion`: the call's client
 * id may be another app's (signing in for a companion web client), so the
 * token of the app that linked here is presented when the named one has none.
 */
function vaultLinkFor(clientId?: string, localAgentPubKey?: string, companion = false): VaultLinkRef {
  const linkedClient = linkStoreGet(LINK_CLIENT_STORAGE_KEY);
  const named = clientId || linkedClient || undefined;
  if (!named) return {};
  const candidates = companion && clientId && linkedClient && linkedClient !== clientId ? [clientId, linkedClient] : [named];
  for (const candidate of candidates) {
    const agent = storedLinkAgent(candidate, localAgentPubKey);
    const token = agent ? linkStoreGet(LINK_TOKEN_STORAGE_PREFIX + candidate + ':' + agent) : null;
    if (agent && token) return { clientId: named, token, tokenClientId: candidate, tokenAgent: agent };
  }
  return { clientId: named };
}

/** `client_id` and `link_token` for a GET's query string. */
function vaultLinkQuery(link: VaultLinkRef, prefix: '?' | '&', withClientId = true): string {
  const parts: string[] = [];
  if (withClientId && link.clientId) parts.push(`client_id=${encodeURIComponent(link.clientId)}`);
  if (link.token) parts.push(`link_token=${encodeURIComponent(link.token)}`);
  return parts.length ? prefix + parts.join('&') : '';
}

function isLinkTokenRefusal(error: unknown): error is 'invalid_link_token' | 'link_token_required' {
  return error === 'invalid_link_token' || error === 'link_token_required';
}

/** After `invalid_link_token`: forget the token that was presented, so the next link starts clean. */
function forgetRefusedLinkToken(error: unknown, link: VaultLinkRef): void {
  if (error === 'invalid_link_token' && link.tokenClientId && link.tokenAgent) {
    clearVaultLinkToken(link.tokenClientId, link.tokenAgent);
  }
}

/**
 * The refusals every Vault route can answer with, as typed errors. Called
 * from each call's own error mapping, before its generic fallback.
 */
function throwVaultRefusal(data: { error?: unknown; description?: string }, link: VaultLinkRef): void {
  const error = data.error;
  if (isLinkTokenRefusal(error)) {
    forgetRefusedLinkToken(error, link);
    throw new LinkTokenError(error, data.description);
  }
  if (error === 'app_ambiguous') throw new AppAmbiguousError(data.description);
  if (error === 'origin_not_registered') throw new OriginNotRegisteredError(data.description);
  if (error === 'not_addressed_here' || error === 'origin_required') {
    throw new VaultRequestRefusedError(error, data.description);
  }
}

// ── The origin a program presents ─────────────────────────────────
//
// The Vault keeps a connection under the origin its request carried and
// finds it again by the origin of each later request. A browser page and a
// webview window send theirs by themselves. A program that is not a page
// (Node, an Electron main process, a command-line tool) sends none, so it
// says which origin it is: the one registered for the app.

let _vaultOrigin: string | null = null;

/**
 * Say which origin this program presents to the Vault. For programs that
 * are not a page: Node, an Electron main process, a command-line tool. Pass
 * the origin you registered for your app at dev.flowsta.com (for example
 * `app://yourapp` or `http://localhost:3000`): a scheme, a host and
 * optionally a port, with no path. `null` clears it.
 *
 * Call it once at startup, before any other call. Without it such a
 * program can read the Vault's status, but its request to connect is
 * refused (`VaultRequestRefusedError`, `origin_required`), because the
 * Vault could not find the connection again.
 *
 * It has no effect in a browser page or a webview window: a browser sends
 * the page's own origin and ignores any other. _(3.12.0)_
 */
export function setVaultOrigin(origin: string | null): void {
  if (origin === null) {
    _vaultOrigin = null;
    return;
  }
  if (typeof origin !== 'string' || !/^[a-z][a-z0-9+.-]*:\/\/[^\/\s?#]+$/i.test(origin)) {
    throw new FlowstaHolochainError(
      'setVaultOrigin takes an origin: a scheme, a host and optionally a port, with no path (for example app://yourapp or http://localhost:3000).',
      'invalid_origin',
    );
  }
  _vaultOrigin = origin;
}

/** The origin set with `setVaultOrigin`, or `null`. _(3.12.0)_ */
export function getVaultOrigin(): string | null {
  return _vaultOrigin;
}

/** Every request to the Vault goes through here, so each carries the origin. */
function vaultFetch(input: string, init: RequestInit = {}): Promise<Response> {
  if (!_vaultOrigin) return fetch(input, init);
  const headers = new Headers(init.headers ?? {});
  headers.set('Origin', _vaultOrigin);
  return fetch(input, { ...init, headers });
}

// ── Vault discovery (port sweep) ──────────────────────────────────
//
// The Vault binds 27777, or the next port up when that is taken (a second
// instance, another app squatting the port). Hardcoding 27777 made every
// call read "Vault absent" on a shifted port - and absence fails OPEN in
// several callers. Explicit `ipcUrl` always wins; otherwise sweep once and
// cache, re-sweeping after any connection failure.

const VAULT_PORTS = [27777, 27778, 27779];
let _resolvedVaultUrl: string | null = null;

/**
 * Fetch options that let an https page call the Vault's http://127.0.0.1
 * bridge under Chrome's Local Network Access rules (declaring the target
 * exempts the request from mixed-content checks). Ignored elsewhere.
 */
const LOOPBACK_FETCH_INIT = { targetAddressSpace: 'loopback' } as object;

/**
 * What the browser has decided about this page reaching the loopback.
 * Chrome 142+ gates public-origin → 127.0.0.1 requests behind a permission
 * ('loopback-network' from Chrome 145, 'local-network-access' before);
 * Firefox runs the same check in auto-allow mode; other browsers and
 * desktop apps answer `'unknown'`. A denial makes every Vault call fail
 * exactly like an absent Vault - this is how the SDK tells them apart.
 * _(3.1.0)_
 */
export async function loopbackPermissionState(): Promise<'granted' | 'denied' | 'prompt' | 'unknown'> {
  try {
    const perms = (globalThis as any).navigator?.permissions;
    if (!perms?.query) return 'unknown';
    for (const name of ['loopback-network', 'local-network-access']) {
      try {
        const st = await perms.query({ name });
        if (st?.state) return st.state;
      } catch {
        /* name not supported here - try the next */
      }
    }
  } catch {
    /* no Permissions API */
  }
  return 'unknown';
}

/** What one port answered to `/status`, or null when nothing did. */
interface PortProbe {
  url: string;
  unlocked: boolean;
  initialized: boolean;
  agentPubKey: string | null;
  /** The identity the Vault holds, unlocked OR locked (Vault 1.5.0+). */
  activeIdentity: string | null;
}

async function probeStatusDetail(url: string, timeoutMs = 1500): Promise<PortProbe | null> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    const r = await vaultFetch(`${url}/status`, { signal: controller.signal, ...LOOPBACK_FETCH_INIT });
    clearTimeout(timeout);
    if (!r.ok) return null;
    const data = await r.json().catch(() => ({}));
    return {
      url,
      unlocked: !!data.unlocked,
      initialized: data.initialized !== false,
      agentPubKey: (data.agent_pub_key || data.agentPubKey || null) as string | null,
      activeIdentity: (data.active_identity || data.agent_pub_key || null) as string | null,
    };
  } catch {
    return null;
  }
}

/**
 * Rank the Vaults that answered (3.4.0). The Vault binds 27777 or the next
 * port up, and on a shared computer another OS user's Vault, or a staging
 * build, can hold a lower port - so the FIRST answer is not the right one.
 * Order: unlocked under the identity this app is bound to > holding the
 * bound identity while locked (Vault 1.5.0 says who it holds even locked,
 * 3.5.0) > unlocked > initialized (locked) > any answer; ties go to the
 * lower port. A locked Vault that is OURS outranks an unlocked one that is
 * not: on a shared computer the unlocked one may be another person's.
 */
function rankProbes(probes: PortProbe[], bound: string | null): PortProbe | null {
  const score = (p: PortProbe): number => {
    const holdsBound = !!(bound && p.activeIdentity && agentKeysMatch(bound, p.activeIdentity) === true);
    if (p.unlocked && holdsBound) return 5;
    if (holdsBound) return 4;
    if (p.unlocked) return 3;
    if (p.initialized) return 2;
    return 1;
  };
  let best: PortProbe | null = null;
  let bestScore = 0;
  for (const p of probes) {
    const sc = score(p);
    if (sc > bestScore) {
      best = p;
      bestScore = sc;
    }
  }
  return best;
}

/**
 * Resolve the Vault IPC base URL. An explicit `ipcUrl` is returned as-is;
 * otherwise ports 27777-27779 are probed IN PARALLEL on every call and the
 * best answer wins (see `rankProbes`) - a locked copy on 27777 no longer
 * hides the unlocked one on 27778 _(3.4.0; before, the first port that
 * answered was cached until a call failed)_. When nothing answers, the
 * last known URL or the default port is returned - callers surface their
 * own not-found semantics.
 */
export async function resolveVaultUrl(ipcUrl?: string): Promise<string> {
  if (ipcUrl) return ipcUrl;
  const probes = await Promise.all(VAULT_PORTS.map((port) => probeStatusDetail(`http://127.0.0.1:${port}`)));
  const best = rankProbes(probes.filter((p): p is PortProbe => p !== null), getBoundIdentity());
  if (best) {
    _resolvedVaultUrl = best.url;
    return best.url;
  }
  return _resolvedVaultUrl ?? `http://127.0.0.1:${VAULT_PORTS[0]}`;
}

/**
 * The agent key of the Vault that is unlocked right now, or null when the
 * Vault is locked, absent, or blocked by the browser. Cheap: one status
 * read after the port sweep. _(3.4.0)_
 */
export async function getVaultIdentity(ipcUrl?: string): Promise<string | null> {
  const status = await getVaultStatus(ipcUrl);
  return status.unlocked && status.agentPubKey ? status.agentPubKey : null;
}

/**
 * One insertion point for the running/unlocked/identity checks the signing
 * and linking calls all share. Returns the parsed status on success.
 *
 * @throws {VaultBlockedError} the browser refused the loopback request (3.1.0)
 * @throws {VaultNotFoundError} not running / unreachable
 * @throws {VaultLockedError} running but locked
 * @throws {IdentityMismatchError} unlocked under a definitely different identity
 */
async function requireUnlockedVault(ipcUrl: string): Promise<VaultStatus> {
  const status = await getVaultStatus(ipcUrl);
  if (status.blocked) throw new VaultBlockedError();
  if (!status.running) throw new VaultNotFoundError();
  if (!status.unlocked) throw new VaultLockedError();
  assertBoundIdentity(status.agentPubKey);
  return status;
}

/**
 * Watch for the Vault switching identities. UX only - correctness never
 * depends on receiving this; every call asserts independently. Polls
 * `/status` (there is no push channel to apps) and fires when the unlocked
 * agent key changes. Locked (`agentPubKey` null) is NOT a change.
 * Returns a stop function.
 */
export function onIdentityChanged(
  callback: (next: string, previous: string | null) => void,
  options: { ipcUrl?: string; intervalMs?: number } = {},
): () => void {
  // Seeded from the binding (3.4.0): an app that starts against a Vault
  // already switched to another identity hears about it on the first tick
  // instead of only after a second switch.
  let previous: string | null = getBoundIdentity();
  // Vault 1.5.0 counts every identity change on the device
  // (`identity_epoch`) and names the identity it holds even while locked
  // (`active_identity`). Comparing epochs catches A→B→A between two
  // polls, and a switch seen through a locked Vault; key comparison stays
  // for older Vaults. (3.5.0)
  let previousEpoch: number | null = null;
  let stopped = false;
  const tick = async () => {
    if (stopped) return;
    try {
      const url = await resolveVaultUrl(options.ipcUrl);
      const status = await getVaultStatus(url);
      const held = status.activeIdentity ?? (status.unlocked ? status.agentPubKey : undefined);
      if (typeof status.identityEpoch === 'number') {
        const epochMoved = previousEpoch !== null && status.identityEpoch !== previousEpoch;
        previousEpoch = status.identityEpoch;
        if (held) {
          if (epochMoved || (previous && agentKeysMatch(previous, held) === false)) {
            callback(held, previous);
          }
          previous = held;
        }
        return;
      }
      if (status.unlocked && status.agentPubKey) {
        if (previous && agentKeysMatch(previous, status.agentPubKey) === false) {
          callback(status.agentPubKey, previous);
        }
        previous = status.agentPubKey;
      }
    } catch {
      // Unreachable Vault is not an identity change.
    }
  };
  const timer = setInterval(tick, options.intervalMs ?? 5000);
  void tick();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

/** Result of `reconnectIdentity` _(3.4.0)_. */
export type ReconnectIdentityResult =
  | { state: 'reconnected'; agentPubKey: string; appName?: string }
  | { state: 'approval_needed'; agentPubKey: string }
  | { state: 'locked' }
  | { state: 'offline' };

/**
 * After the Vault switched identities: rebind silently when the identity
 * now in the Vault already holds a link for this app (the person consented
 * before), otherwise tell the app to run the full approval ceremony
 * (`linkFlowstaIdentity`) because this app is a stranger to that identity.
 * Pass the local agent key of the profile the app has swapped to.
 * Correctness never depends on this helper: every call still asserts the
 * bound identity per request. _(3.4.0)_
 */
export async function reconnectIdentity(options: {
  clientId: string;
  localAgentPubKey: string;
  ipcUrl?: string;
}): Promise<ReconnectIdentityResult> {
  const status = await getVaultStatus(options.ipcUrl);
  if (!status.running) return { state: 'offline' };
  if (!status.unlocked || !status.agentPubKey) return { state: 'locked' };
  const link = await getFlowstaLinkStatus({
    clientId: options.clientId,
    localAgentPubKey: options.localAgentPubKey,
    ipcUrl: options.ipcUrl,
  });
  if (link.state === 'offline') return { state: 'offline' };
  if (link.state === 'linked') {
    bindVaultIdentity(status.agentPubKey);
    // Later calls present this install key's link token.
    selectVaultLink(options.clientId, options.localAgentPubKey);
    return { state: 'reconnected', agentPubKey: status.agentPubKey, appName: link.appName };
  }
  return { state: 'approval_needed', agentPubKey: status.agentPubKey };
}

// ── Backup Types ──────────────────────────────────────────────────

export interface FlowstaBackupOptions {
  /** Developer client_id from dev.flowsta.com */
  clientId: string;
  /** Human-readable app name */
  appName: string;
  /** Optional label for versioned backups (default: "latest") */
  label?: string;
  /** MIME type hint (default: "application/json") */
  contentType?: string;
  /**
   * The team all of this save is of, by its id. Name it on every save of a
   * team's data, and keep each team's in a save of its own: once the person
   * is no longer in the team, the saves that name it go with the rest. A
   * save that names none stays. Needs Flowsta Vault 2.0.
   */
  team?: string;
  /** Vault IPC URL. Default: sweep ports 27777-27779. */
  ipcUrl?: string;
  /**
   * The install key this app linked with. Only needed by an app that keeps
   * more than one: it picks which link token the call presents. Default: the
   * key linked or selected last (`selectVaultLink`). _(3.11.0)_
   */
  localAgentPubKey?: string;
  /**
   * Never replace a non-empty Vault backup with an empty canonical payload.
   * Default: true (v3 - previously only `startAutoBackup` had this guard).
   * Only disable if your app intentionally writes empty payloads.
   */
  protectNonEmpty?: boolean;
}

export interface FlowstaBackupResult {
  success: boolean;
  label: string;
  dataSize: number;
  createdAt: number;
}

export interface FlowstaBackupRetrieveOptions {
  /** Developer client_id */
  clientId: string;
  /** Backup label to retrieve (default: "latest") */
  label?: string;
  /**
   * `'devices'`: the newest backup with this label on ANY of the person's
   * devices, not only this one (Vault 1.6.0+; an older Vault answers with
   * this device's own). For data that belongs to the person rather than to
   * one install. Omitted: this device's own backup, as always.
   */
  across?: 'devices';
  /**
   * With `across: 'devices'`: the copy held from this one device (a `device`
   * id from `listVaultBackups().otherDevices`) instead of the newest - so an
   * app can read EVERY sibling's copy of a per-device label (Vault 1.6.1+).
   */
  device?: string;
  /** Vault IPC URL. Default: probe 27777-27779 and pick the Vault holding this app's identity */
  ipcUrl?: string;
  /**
   * The install key this app linked with. Only needed by an app that keeps
   * more than one: it picks which link token the call presents. Default: the
   * key linked or selected last (`selectVaultLink`). _(3.11.0)_
   */
  localAgentPubKey?: string;
}

/** The backups one of the person's other devices holds for this app. */
export interface FlowstaOtherDeviceBackups {
  /** An opaque id for that device (stable; not a name). */
  device: string;
  backups: Array<{ label?: string; createdAt: number; dataSize: number }>;
}

export interface FlowstaBackupEntry {
  clientId: string;
  appName: string;
  backupCount: number;
  totalSize: number;
  lastBackupAt: number;
  /**
   * Every label this app has stored in the Vault (unlabelled snapshots are
   * not listed). Lets an app reconcile its own index against what the Vault
   * holds without retrieving each label. Vault 1.3.0+; older Vaults omit it.
   */
  labels?: string[];
}

export interface FlowstaBackupStats {
  appCount: number;
  totalBackups: number;
  totalSize: number;
  apps: FlowstaBackupEntry[];
  /** What the person's other devices hold for this app (Vault 1.6.0+; absent when there is none). */
  otherDevices?: FlowstaOtherDeviceBackups[];
}

export interface FlowstaAutoBackupConfig {
  /** Developer client_id from dev.flowsta.com */
  clientId: string;
  /** Human-readable app name */
  appName: string;
  /** Function that returns the data to back up */
  getData: () => unknown | Promise<unknown>;
  /** Backup interval in minutes (default: 60). Set to 0 for manual only. */
  intervalMinutes?: number;
  /** Optional label (default: "latest" — overwrites each time) */
  label?: string;
  /** Vault IPC URL. Default: probe 27777-27779 and pick the Vault holding this app's identity */
  ipcUrl?: string;
  /**
   * The install key this app linked with. Only needed by an app that keeps
   * more than one: it picks which link token the call presents. Default: the
   * key linked or selected last (`selectVaultLink`). _(3.11.0)_
   */
  localAgentPubKey?: string;
  /**
   * Never replace a non-empty Vault backup with an empty payload (v2.6.0+).
   * Default: true. When a write is skipped, `onError` receives an
   * `EmptyBackupSkippedError`. Only disable if your app intentionally
   * writes empty canonical payloads.
   */
  protectNonEmpty?: boolean;
  /** Called when backup succeeds */
  onSuccess?: (result: FlowstaBackupResult) => void;
  /** Called when backup fails */
  onError?: (error: Error) => void;
}

// ── Types ──────────────────────────────────────────────────────────

export interface LinkFlowstaIdentityOptions {
  /** Human-readable app name shown in Vault approval dialog */
  appName: string;
  /** Developer client_id from dev.flowsta.com (required for MAU tracking) */
  clientId: string;
  /** The third-party agent's public key in uhCAk... format */
  localAgentPubKey: string;
  /** Vault IPC URL. Default: probe 27777-27779 and pick the Vault holding this app's identity */
  ipcUrl?: string;
}

export interface LinkFlowstaIdentityResult {
  success: boolean;
  payload: {
    /** Vault's agent public key in uhCAk... format */
    vaultAgentPubKey: string;
    /** Base64 standard encoded Ed25519 signature (64 bytes) */
    vaultSignature: string;
  };
  /**
   * The private token the Vault issued for this link (absent on a Vault that
   * issues none). The SDK has already stored it and presents it on later
   * calls; it is returned for apps that keep their link state elsewhere and
   * supply it with `setVaultLinkToken`. Treat it like a password: never log
   * it, never send it anywhere but the Vault. _(3.11.0)_
   */
  linkToken?: string;
}

export interface GetFlowstaIdentityOptions {
  /** @holochain/client AppWebsocket instance */
  appWebsocket: {
    callZome(args: {
      role_name: string;
      zome_name: string;
      fn_name: string;
      payload: unknown;
    }): Promise<unknown>;
  };
  /** DNA role name in the hApp manifest */
  roleName: string;
  /** Zome name. Default: 'agent_linking' */
  zomeName?: string;
  /** Agent public key to query (raw bytes, e.g. from @holochain/client) */
  agentPubKey: Uint8Array;
}

export interface RevokeFlowstaIdentityOptions {
  /** Human-readable app name */
  appName: string;
  /** The third-party agent's public key in uhCAk... format */
  localAgentPubKey: string;
  /**
   * Developer client_id from dev.flowsta.com. Optional for compatibility;
   * pass it so the Vault is told which app is unlinking and the right link
   * token is presented. Default: the app that linked last from this storage. _(3.11.0)_
   */
  clientId?: string;
  /** Vault IPC URL. Default: probe 27777-27779 and pick the Vault holding this app's identity */
  ipcUrl?: string;
}

/** What `revokeFlowstaIdentity` learned from the Vault. _(3.11.0)_ */
export interface RevokeFlowstaIdentityResult {
  /** A Vault answered the request. False: none was running or reachable, and it still lists the app. */
  reachable: boolean;
  /** The Vault removed this app's link. */
  removed: boolean;
  /** @deprecated Same as `removed`; kept for callers written before 3.11.0. */
  success: boolean;
}

/** Which linked app a call speaks for, when the call has no options of its own. _(3.11.0)_ */
export interface VaultLinkSelector {
  /** Developer client_id from dev.flowsta.com */
  clientId: string;
  /** The install key the app linked with. Default: the key linked or selected last. */
  localAgentPubKey?: string;
}

export interface CheckFlowstaLinkStatusOptions {
  /** Developer client_id from dev.flowsta.com */
  clientId: string;
  /** The third-party agent's public key in uhCAk... format */
  localAgentPubKey: string;
  /** Vault IPC URL. Default: probe 27777-27779 and pick the Vault holding this app's identity */
  ipcUrl?: string;
}

export interface VaultStatus {
  /** Whether Flowsta Vault is running and reachable */
  running: boolean;
  /** Whether the vault is unlocked */
  unlocked: boolean;
  /** `true` when `running` is false because the BROWSER refused the loopback
   *  request (Local Network Access permission denied), not because nothing
   *  answered. The Vault may be running; the page cannot see it. _(3.1.0)_ */
  blocked?: boolean;
  /** Agent public key (if unlocked) */
  agentPubKey?: string;
  /** The identity's Permanent ID, `did:flowsta:<agent key>` (if unlocked) _(3.6.0)_. */
  did?: string;
  /** The identity the Vault holds, unlocked or locked _(Vault 1.5.0, 3.5.0)_. */
  activeIdentity?: string;
  /** Counts every identity change on that device _(Vault 1.5.0, 3.5.0)_. */
  identityEpoch?: number;
  /** Per-process id of the answering Vault _(Vault 1.5.0, 3.5.0)_. */
  instanceId?: string;
  /** Display name of the currently-unlocked Flowsta account.
   *  Only populated when the requesting app has the `display_name` scope
   *  configured at dev.flowsta.com and the user approved it at link time. */
  displayName?: string;
  /** Profile picture (data URI or URL) of the currently-unlocked Flowsta account.
   *  Only populated when the requesting app has the `profile_picture` scope. */
  profilePicture?: string;
  /** Unique global username of the currently-unlocked Flowsta account
   *  (claimed at flowsta.com). Only populated when the requesting app has
   *  the `username` scope configured at dev.flowsta.com. */
  webUsername?: string;
  /** The user's email address. Present only when the requesting app has the
   *  `email` scope AND the user allowed it in a Vault dialog (sign-in, relay
   *  or link approval) - the Vault files that grant with Flowsta too, so
   *  `/oauth/userinfo` agrees. Only a verified address is ever shared.
   *  Vault 1.3.0+. _(3.2.0)_ */
  email?: string;
  /** `true` alongside `email` - the Vault shares verified addresses only. _(3.2.0)_ */
  emailVerified?: boolean;
  /** Vault version */
  version?: string;
}

/**
 * Rich link-status returned by `getFlowstaLinkStatus()`. Distinguishes the
 * three states a third-party app can find itself in vs. Flowsta Vault.
 *
 * Use this instead of the boolean returned by the older `checkFlowstaLinkStatus`
 * — it lets you tell apart "the user genuinely unlinked / changed Vault account"
 * (`state: 'unlinked'`) from "Vault isn't running right now"
 * (`state: 'offline'`), which want very different UX responses.
 */
export type FlowstaLinkStatus =
  | {
      /** Vault is running, the app's agent is in its linked-apps list. */
      state: 'linked';
      /** Display name Vault has on file for this app, if known. */
      appName?: string;
    }
  | {
      /**
       * Vault is running but does NOT recognize the app's agent as linked.
       * Could mean the user unlinked from Vault's UI, switched to a
       * different Flowsta account, or restored a fresh Vault from a
       * different recovery phrase. In all cases the recommended UX is the
       * same: surface a clear "reconnect or disconnect" prompt to the user
       * rather than silently revoking on their behalf.
       */
      state: 'unlinked';
    }
  | {
      /**
       * Vault is not reachable. Treat existing local link state as
       * authoritative for now (offline-tolerant) — don't revoke yet,
       * the Vault may simply be closed.
       */
      state: 'offline';
    };

// ── Functions ──────────────────────────────────────────────────────

/**
 * Check the status of Flowsta Vault.
 *
 * @param ipcUrl - Vault IPC URL. Default: sweep ports 27777-27779.
 * @param link - Say which linked app is asking (`{ clientId, localAgentPubKey? }`),
 *   so the profile fields are this app's own when several apps share its
 *   origin. Sends `client_id` and the stored link token. Omitted: the
 *   request is exactly what it was before 3.11.0. _(3.11.0)_
 * @returns Vault status (running, unlocked, agentPubKey, version; `blocked`
 *   when the browser refused the loopback request - 3.1.0)
 */
export async function getVaultStatus(ipcUrl?: string, link?: VaultLinkSelector): Promise<VaultStatus> {
  const url = await resolveVaultUrl(ipcUrl);
  try {
    const presented = link ? vaultLinkFor(link.clientId, link.localAgentPubKey) : {};
    const read = async (query: string): Promise<Response> => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 2000);
      try {
        return await vaultFetch(`${url}/status${query}`, {
          signal: controller.signal,
          ...LOOPBACK_FETCH_INIT,
        });
      } finally {
        clearTimeout(timeout);
      }
    };

    let response = await read(vaultLinkQuery(presented, '?'));
    if (!response.ok && presented.token) {
      // A refused token must not read as "no Vault": forget it when the
      // Vault says it is invalid, and ask again the plain way.
      const refusal = await response.json().catch(() => ({}));
      if (isLinkTokenRefusal(refusal.error)) {
        forgetRefusedLinkToken(refusal.error, presented);
        response = await read('');
      }
    }

    if (!response.ok) {
      return { running: false, unlocked: false };
    }

    const data = await response.json();
    return {
      running: true,
      unlocked: !!data.unlocked,
      agentPubKey: data.agent_pub_key || data.agentPubKey,
      ...(data.did ? { did: data.did as string } : {}),
      ...(data.active_identity ? { activeIdentity: data.active_identity as string } : {}),
      ...(typeof data.identity_epoch === 'number' ? { identityEpoch: data.identity_epoch as number } : {}),
      ...(data.instance_id ? { instanceId: data.instance_id as string } : {}),
      displayName: data.display_name || data.displayName,
      profilePicture: data.profile_picture || data.profilePicture,
      webUsername: data.web_username || data.webUsername,
      ...(data.email ? { email: data.email as string, emailVerified: data.email_verified === true } : {}),
      version: data.version,
    };
  } catch {
    // A network error is either nothing listening OR the browser refusing
    // the loopback (Local Network Access). Ask before reporting "not running".
    if ((await loopbackPermissionState()) === 'denied') {
      return { running: false, unlocked: false, blocked: true };
    }
    return { running: false, unlocked: false };
  }
}

/**
 * Get the current link status between this app and Flowsta Vault, with
 * enough nuance to distinguish "Vault running but says no" from
 * "Vault not running right now".
 *
 * This is the recommended replacement for `checkFlowstaLinkStatus` —
 * the old boolean conflates the offline and unlinked states, which leads
 * apps to silently revoke users when the Vault is simply closed.
 *
 * @example
 * ```typescript
 * const status = await getFlowstaLinkStatus({
 *   clientId: import.meta.env.VITE_FLOWSTA_CLIENT_ID,
 *   localAgentPubKey: myAgentKey,
 * });
 *
 * switch (status.state) {
 *   case 'linked':
 *     // All good — full feature access.
 *     break;
 *   case 'unlinked':
 *     // Vault running but doesn't recognize this link. Show a banner
 *     // letting the user re-link with their current Vault account, or
 *     // disconnect deliberately. Do NOT auto-revoke.
 *     break;
 *   case 'offline':
 *     // Vault not running. Trust local state, surface a subtle hint
 *     // ("reconnect Vault to sync") if needed.
 *     break;
 * }
 * ```
 */
export async function getFlowstaLinkStatus(
  options: CheckFlowstaLinkStatusOptions,
): Promise<FlowstaLinkStatus> {
  const ipcUrl = await resolveVaultUrl(options.ipcUrl);
  const link = vaultLinkFor(options.clientId, options.localAgentPubKey);

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000);

    const response = await vaultFetch(
      `${ipcUrl}/link-status?client_id=${encodeURIComponent(options.clientId)}&app_agent_pub_key=${encodeURIComponent(options.localAgentPubKey)}${vaultLinkQuery(link, '&', false)}${expectedIdentityQuery('&')}`,
      { signal: controller.signal },
    );
    clearTimeout(timeout);

    if (!response.ok) {
      // The Vault answered and does not accept this app's link token (or the
      // link needs one this app no longer holds): the link cannot be used
      // from here, which is what "unlinked" tells the app - link again.
      const refusal = await response.json().catch(() => ({}));
      if (isLinkTokenRefusal(refusal.error)) {
        forgetRefusedLinkToken(refusal.error, link);
        return { state: 'unlinked' };
      }
      // Any other HTTP-level error from a running Vault. Treat as offline so
      // we don't surface a misleading "unlinked" state — the request shape
      // may be wrong or the endpoint temporarily unhealthy.
      return { state: 'offline' };
    }

    const data = await response.json();
    if (data.linked) {
      return { state: 'linked', appName: data.app_name };
    }
    return { state: 'unlinked' };
  } catch {
    // fetch threw — Vault not reachable.
    return { state: 'offline' };
  }
}

/**
 * Request an agent-linking signature from Flowsta Vault.
 *
 * This is the main function for third-party Holochain developers to link
 * their app's agent key with the user's Flowsta identity. The Vault shows
 * an approval dialog, computes the sorted key pair payload, and signs it.
 *
 * After receiving the result, pass it to your zome's `create_external_link`:
 *
 * @example
 * ```typescript
 * import { linkFlowstaIdentity } from '@flowsta/holochain';
 *
 * const result = await linkFlowstaIdentity({
 *   appName: 'ChessChain',
 *   clientId: 'flowsta_app_abc123...',
 *   localAgentPubKey: myAgentKey,
 * });
 *
 * await appWebsocket.callZome({
 *   role_name: 'chess',
 *   zome_name: 'agent_linking',
 *   fn_name: 'create_external_link',
 *   payload: {
 *     external_agent: decodeHashFromBase64(result.payload.vaultAgentPubKey),
 *     external_signature: base64ToSignature(result.payload.vaultSignature),
 *   },
 * });
 * ```
 *
 * @throws {VaultNotFoundError} Vault is not running or unreachable
 * @throws {VaultLockedError} Vault is locked
 * @throws {UserDeniedError} User rejected the approval dialog
 * @throws {InvalidClientIdError} client_id not registered at dev.flowsta.com
 * @throws {MissingClientIdError} client_id not provided
 * @throws {ApiUnreachableError} Cannot reach Flowsta API to verify app (first link requires internet)
 * @throws {OriginNotRegisteredError} The app registered its origins at dev.flowsta.com and this one is not among them
 * @throws {FlowstaHolochainError} Other errors (timeout, invalid key, etc.)
 */
export async function linkFlowstaIdentity(
  options: LinkFlowstaIdentityOptions,
): Promise<LinkFlowstaIdentityResult> {
  const ipcUrl = await resolveVaultUrl(options.ipcUrl);

  // Step 1: Vault running + unlocked. Deliberately NO identity assertion
  // here - linking is the one call where a different identity is a
  // legitimate, user-approved choice (it re-binds below).
  const status = await getVaultStatus(ipcUrl);
  if (!status.running) throw new VaultNotFoundError();
  if (!status.unlocked) throw new VaultLockedError();

  // Step 2: Request identity link signature
  const response = await vaultFetch(`${ipcUrl}/link-identity`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      app_name: options.appName,
      client_id: options.clientId,
      app_agent_pub_key: options.localAgentPubKey,
      // The link answers only with its token from now on (a Vault that
      // issues link tokens; an older one ignores the field).
      require_link_token: true,
    }),
  });

  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    const error = data.error || 'unknown_error';

    if (error === 'vault_locked') throw new VaultLockedError();
    if (error === 'user_denied') throw new UserDeniedError();
    throwVaultRefusal(data, {});
    if (error === 'invalid_client_id' || error === 'app_not_found' || error === 'app_disabled') throw new InvalidClientIdError(data.description);
    if (error === 'missing_client_id') throw new MissingClientIdError();
    if (error === 'api_unreachable') throw new ApiUnreachableError();

    throw new FlowstaHolochainError(
      data.description || `Identity link failed: ${error}`,
      error,
      data.description,
    );
  }

  const data = await response.json();

  // Bind-at-link: every later Vault call now asserts this identity
  // automatically and refuses on a definite mismatch.
  if (data.vault_agent_pub_key) {
    bindVaultIdentity(data.vault_agent_pub_key);
  }

  // A new link ends any older token for this key. Keep the new one, or
  // none when the Vault issues none (an older Vault: nothing else changes).
  const linkToken = typeof data.link_token === 'string' && data.link_token ? data.link_token : undefined;
  clearVaultLinkToken(options.clientId, options.localAgentPubKey);
  if (linkToken) {
    setVaultLinkToken(options.clientId, options.localAgentPubKey, linkToken);
  } else {
    selectVaultLink(options.clientId, options.localAgentPubKey);
  }

  return {
    success: true,
    payload: {
      vaultAgentPubKey: data.vault_agent_pub_key,
      vaultSignature: data.vault_signature,
    },
    ...(linkToken ? { linkToken } : {}),
  };
}

/**
 * Query linked Flowsta identities for an agent on your DHT.
 *
 * Calls the `get_linked_agents` function on the agent-linking coordinator zome.
 * Returns an array of linked agent public keys (as raw bytes).
 *
 * @example
 * ```typescript
 * const linked = await getFlowstaIdentity({
 *   appWebsocket,
 *   roleName: 'chess',
 *   agentPubKey: myAgentKey,
 * });
 * console.log(`Linked to ${linked.length} Flowsta identities`);
 * ```
 */
export async function getFlowstaIdentity(
  options: GetFlowstaIdentityOptions,
): Promise<Uint8Array[]> {
  const zomeName = options.zomeName || 'agent_linking';

  const result = await options.appWebsocket.callZome({
    role_name: options.roleName,
    zome_name: zomeName,
    fn_name: 'get_linked_agents',
    payload: options.agentPubKey,
  });

  return result as Uint8Array[];
}

/**
 * Tell Flowsta Vault this app is unlinking, and wait for what it did.
 *
 * Waits up to 10 seconds for the Vault's answer and never throws:
 * - `{ reachable: true, removed: true }`: the Vault removed the link.
 * - `{ reachable: true, removed: false }`: the Vault answered and removed
 *   nothing (it had no such link, or it did not accept the request).
 * - `{ reachable: false, removed: false }`: no Vault answered. The app is
 *   disconnected on its own side, and the Vault still lists it until the
 *   person removes it there or the app unlinks again.
 *
 * Say what happened: "Disconnected", or "Disconnected here. Your Vault was
 * not reachable and still lists this app." The DHT revocation (calling
 * `revoke_link` on your zome) is separate and still yours to do.
 *
 * The stored link token is presented when there is one, which is what
 * proves the unlink comes from the app that made the link, and it is
 * forgotten once the link is removed. Before 3.11.0 this call gave up after
 * 3 seconds and returned `{ success }` only; `success` is still there.
 *
 * @example
 * ```typescript
 * // After calling revoke_link on your zome:
 * const { reachable, removed } = await revokeFlowstaIdentity({
 *   appName: 'ProofPoll',
 *   clientId: 'flowsta_app_abc123...',
 *   localAgentPubKey: myAgentKey,
 * });
 * if (!reachable) showNotice('Disconnected here. Your Vault was not reachable and still lists this app.');
 * ```
 */
export async function revokeFlowstaIdentity(
  options: RevokeFlowstaIdentityOptions,
): Promise<RevokeFlowstaIdentityResult> {
  // Sweep 27777-27779 like every other call: on a shifted port the revoke
  // silently never reached the Vault and it kept listing the app.
  const ipcUrl = await resolveVaultUrl(options.ipcUrl);
  const link = vaultLinkFor(options.clientId, options.localAgentPubKey);

  let response: Response;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    response = await vaultFetch(`${ipcUrl}/revoke-identity`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        app_name: options.appName,
        app_agent_pub_key: options.localAgentPubKey,
        ...(link.clientId ? { client_id: link.clientId } : {}),
        ...(link.token ? { link_token: link.token } : {}),
      }),
    });
  } catch {
    return { reachable: false, removed: false, success: false };
  } finally {
    clearTimeout(timeout);
  }

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    forgetRefusedLinkToken(data.error, link);
    return { reachable: true, removed: false, success: false };
  }

  // A Vault that reports `removed` says whether a link went; an older one
  // answers `{ success: true }` alone.
  const removed = typeof data.removed === 'boolean' ? data.removed : !!data.success;
  if (removed && link.tokenClientId && link.tokenAgent) {
    clearVaultLinkToken(link.tokenClientId, link.tokenAgent);
  }
  return { reachable: true, removed, success: removed };
}

/**
 * Check if Flowsta Vault still considers this agent linked.
 *
 * @deprecated Prefer {@link getFlowstaLinkStatus} which returns a richer
 * `{ state: 'linked' | 'unlinked' | 'offline' }` shape. This function
 * collapses "Vault not running" and "Vault says no link" into the same
 * `{ linked: false }` response, which often leads apps to silently revoke
 * users when the Vault is simply closed. Kept for backward compatibility.
 *
 * @example
 * ```typescript
 * const status = await checkFlowstaLinkStatus({
 *   localAgentPubKey: myAgentKey,
 * });
 *
 * if (!status.linked) {
 *   // Vault revoked -- clean up DHT entry
 *   await appWebsocket.callZome({ ... fn_name: 'revoke_link', ... });
 * }
 * ```
 */
export async function checkFlowstaLinkStatus(
  options: CheckFlowstaLinkStatusOptions,
): Promise<{ linked: boolean; appName?: string }> {
  const ipcUrl = await resolveVaultUrl(options.ipcUrl);
  const link = vaultLinkFor(options.clientId, options.localAgentPubKey);

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000);

    const response = await vaultFetch(
      `${ipcUrl}/link-status?client_id=${encodeURIComponent(options.clientId)}&app_agent_pub_key=${encodeURIComponent(options.localAgentPubKey)}${vaultLinkQuery(link, '&', false)}${expectedIdentityQuery('&')}`,
      { signal: controller.signal },
    );
    clearTimeout(timeout);

    if (!response.ok) {
      const refusal = await response.json().catch(() => ({}));
      forgetRefusedLinkToken(refusal.error, link);
      return { linked: false };
    }

    const data = await response.json();
    return {
      linked: !!data.linked,
      appName: data.app_name,
    };
  } catch {
    return { linked: false };
  }
}

// ── Backup Functions ──────────────────────────────────────────────

/**
 * Back up data to the user's Flowsta Vault.
 *
 * The vault encrypts the data at rest using AES-256-GCM. The user can
 * view, export, or delete backups from the Vault's "Your Data" page.
 *
 * @example
 * ```typescript
 * import { backupToVault } from '@flowsta/holochain';
 *
 * const myData = await getMyAppData();
 * const result = await backupToVault({
 *   clientId: 'flowsta_app_abc123...',
 *   appName: 'ProofPoll',
 * }, myData);
 *
 * console.log(`Backed up ${result.dataSize} bytes`);
 * ```
 *
 * @throws {VaultNotFoundError} Vault is not running
 * @throws {VaultLockedError} Vault is locked
 * @throws {IdentityMismatchError} Vault holds a different identity than this app is bound to
 * @throws {EmptyBackupSkippedError} Empty canonical payload would replace a non-empty backup (v3: guard is default-on here, not just in `startAutoBackup`)
 * @throws {NotInTeamError} The save names a team the person is no longer in
 * @throws {BackupTooLargeError} Payload exceeds the Vault's 50 MB per-backup limit
 * @throws {LinkTokenError} The Vault no longer accepts this app's link token: link again
 * @throws {FlowstaHolochainError} Backup failed for another reason
 */
export async function backupToVault(
  options: FlowstaBackupOptions,
  data: unknown,
): Promise<FlowstaBackupResult> {
  const ipcUrl = await resolveVaultUrl(options.ipcUrl);

  // Identity assertion: a write against the wrong identity is potential
  // data loss. Only enforced when a binding exists and the Vault key is
  // readable - the Vault-side gates stay the load-bearing protection.
  const bound = getBoundIdentity();
  if (bound) {
    const status = await getVaultStatus(ipcUrl);
    if (status.unlocked) assertBoundIdentity(status.agentPubKey);
  }

  // Never replace a non-empty backup with an empty one. Default-on for
  // ALL writes (v3) - the fresh-install clobber went through direct
  // `backupToVault` callers too, not just auto-backup.
  if (
    (options.protectNonEmpty ?? true) &&
    (await wouldOverwriteNonEmptyBackup({ ...options, ipcUrl }, data))
  ) {
    throw new EmptyBackupSkippedError();
  }

  const link = vaultLinkFor(options.clientId, options.localAgentPubKey);
  const body = JSON.stringify({
    client_id: options.clientId,
    link_token: link.token,
    app_name: options.appName,
    label: options.label ?? 'latest',
    data,
    content_type: options.contentType,
    team: options.team,
    // Server-side gate: the Vault (1.3.0+) refuses the write when its
    // active identity differs from this one; older Vaults ignore the field
    // and the client-side assertion above stands alone.
    expected_identity: bound || undefined,
  });
  const dataSize = new TextEncoder().encode(body).length;

  let response: Response;
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);

    response = await vaultFetch(`${ipcUrl}/backup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body,
    });
    clearTimeout(timeout);
  } catch {
    throw new VaultNotFoundError();
  }

  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    if (err.error === 'vault_locked' || err.error === 'vault_never_unlocked') throw new VaultLockedError();
    if (err.error === 'identity_mismatch') {
      throw new IdentityMismatchError(bound || undefined, undefined, err.description);
    }
    if (err.error === 'not_in_team') throw new NotInTeamError(err.description);
    if (err.error === 'backup_too_large' || response.status === 413) {
      throw new BackupTooLargeError(dataSize, 50 * 1024 * 1024);
    }
    throwVaultRefusal(err, link);
    throw new FlowstaHolochainError(
      err.description || 'Backup failed',
      err.error || 'backup_failed',
      err.description,
    );
  }

  const result = await response.json();
  return {
    success: true,
    label: result.label,
    dataSize: result.data_size,
    createdAt: result.created_at,
  };
}

/**
 * Retrieve a backup from the user's Flowsta Vault.
 *
 * @example
 * ```typescript
 * import { retrieveFromVault } from '@flowsta/holochain';
 *
 * const backup = await retrieveFromVault({
 *   clientId: 'flowsta_app_abc123...',
 * });
 *
 * if (backup) {
 *   await importData(backup.data);
 * }
 * ```
 *
 * @returns The backup data and metadata, or null when NO backup exists
 *   (a confirmed 404 - the only case that returns null in v3)
 * @throws {VaultNotFoundError} Vault unreachable (v3: was null, which read as
 *   "no backup" and made `restoreFromVault` report success on an offline Vault)
 * @throws {VaultLockedError} Vault locked / never unlocked this session
 * @throws {IdentityMismatchError} slot exists but belongs to a different
 *   identity (Vault 409; v3: was null → silent wrong-identity "success")
 * @throws {LinkTokenError} the Vault no longer accepts this app's link token: link again
 * @throws {FlowstaHolochainError} slot exists but is unreadable, or any other
 *   Vault error - never collapsed into "absent"
 */
export async function retrieveFromVault(
  options: FlowstaBackupRetrieveOptions,
): Promise<{
  data: unknown;
  label?: string;
  createdAt: number;
  dataSize: number;
  /** With `across: 'devices'`: the device that wrote it, `null` for this one. */
  fromDevice?: string | null;
} | null> {
  const ipcUrl = await resolveVaultUrl(options.ipcUrl);
  const link = vaultLinkFor(options.clientId, options.localAgentPubKey);

  let response: Response;
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);

    response = await vaultFetch(`${ipcUrl}/backup/retrieve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        client_id: options.clientId,
        link_token: link.token,
        label: options.label ?? 'latest',
        expected_identity: getBoundIdentity() || undefined,
        ...(options.across ? { across: options.across } : {}),
        ...(options.across && options.device ? { device: options.device } : {}),
      }),
    });
    clearTimeout(timeout);
  } catch {
    throw new VaultNotFoundError();
  }

  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    // Absent is the ONLY "no backup". Everything else is a real condition
    // the caller must see - collapsing errors into null is how a restore
    // against the wrong identity used to report success.
    if (response.status === 404 || err.error === 'backup_not_found') return null;
    if (err.error === 'vault_locked' || err.error === 'vault_never_unlocked') {
      throw new VaultLockedError();
    }
    if (response.status === 409 || err.error === 'identity_mismatch') {
      throw new IdentityMismatchError(
        getBoundIdentity() || undefined,
        undefined,
        err.description,
      );
    }
    throwVaultRefusal(err, link);
    throw new FlowstaHolochainError(
      err.description || 'Backup retrieve failed',
      err.error || 'retrieve_failed',
      err.description,
    );
  }

  const result = await response.json();
  return {
    data: result.data,
    label: result.label,
    createdAt: result.created_at,
    dataSize: result.data_size,
    ...('from_device' in result ? { fromDevice: result.from_device as string | null } : {}),
  };
}

export interface FlowstaAppSecretOptions {
  /** What the secret is for, 1-64 of letters, digits, `.`, `_`, `-` (e.g. `'network'`). */
  label: string;
  /** Vault IPC URL. Default: probe 27777-27779 and pick the Vault holding this app's identity */
  ipcUrl?: string;
  /**
   * Developer client_id. Optional for compatibility; pass it so the Vault is
   * told which app is asking when several share this origin. Default: the
   * app that linked last from this storage. _(3.11.0)_
   */
  clientId?: string;
  /**
   * The install key this app linked with. Only needed by an app that keeps
   * more than one: it picks which link token the call presents. Default: the
   * key linked or selected last (`selectVaultLink`). _(3.11.0)_
   */
  localAgentPubKey?: string;
}

/**
 * A 32-byte secret for this app and label that is the SAME on every one of
 * the person's devices (Vault 1.6.1+): the Vault derives it from the identity
 * seed, scoped to this app, so no device has to copy it from another. Use it
 * as a private network seed or a data key. Needs the Vault unlocked.
 *
 * Returns `null` on a Vault that cannot answer (older than 1.6.1, or an
 * identity with no device-hosted seed) - fall back to a backup-carried
 * secret, which `getAppNetworkSecret` does for you.
 */
export async function getAppSecret(
  options: FlowstaAppSecretOptions,
): Promise<{ secretHex: string; label: string } | null> {
  const ipcUrl = await resolveVaultUrl(options.ipcUrl);
  const link = vaultLinkFor(options.clientId, options.localAgentPubKey);
  let response: Response;
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    response = await vaultFetch(`${ipcUrl}/app-secret`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        label: options.label,
        expected_identity: getBoundIdentity() || undefined,
        client_id: link.clientId,
        link_token: link.token,
      }),
    });
    clearTimeout(timeout);
  } catch {
    throw new VaultNotFoundError();
  }
  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    if (response.status === 404 || err.error === 'not_available') return null;
    if (err.error === 'vault_locked' || err.error === 'vault_never_unlocked') throw new VaultLockedError();
    if (err.error === 'identity_mismatch') {
      throw new IdentityMismatchError(getBoundIdentity() || undefined, undefined, err.description);
    }
    throwVaultRefusal(err, link);
    throw new FlowstaHolochainError(err.description || 'App secret failed', err.error || 'app_secret_failed', err.description);
  }
  const result = await response.json();
  return { secretHex: String(result.secret_hex), label: String(result.label ?? options.label) };
}

export interface FlowstaAppNetworkSecretOptions {
  /** Developer client_id */
  clientId: string;
  /** Human-readable app name (for the backup that carries the secret on older Vaults) */
  appName: string;
  /** The backup label and secret label (default `'app-network'`). */
  label?: string;
  /** Vault IPC URL. Default: probe 27777-27779 and pick the Vault holding this app's identity */
  ipcUrl?: string;
  /**
   * The install key this app linked with. Only needed by an app that keeps
   * more than one: it picks which link token the call presents. Default: the
   * key linked or selected last (`selectVaultLink`). _(3.11.0)_
   */
  localAgentPubKey?: string;
}

export interface FlowstaAppNetworkSecret {
  /** 32 bytes as hex - use as the DNA's `network_seed` (and, hashed with a second label, a data key). */
  secretHex: string;
  /**
   * `existing`: read from a backup (this device's or another's) - the secret
   * this identity already uses; `derived`: the Vault derived it (1.6.1+);
   * `created`: made here at random and written to this device's backup slot
   * for the other devices to find.
   */
  source: 'existing' | 'derived' | 'created';
}

/**
 * One private-network secret per identity per app, the same on every one of
 * the person's devices: what makes "install on each device, sign in with
 * the same identity, everything syncs" possible for a Holochain app.
 *
 * Order, so a secret never changes once an identity has one: a backup under
 * `label` on this device, then on any other device (`across: 'devices'`),
 * then the Vault-derived secret (1.6.1+; the same on every device, with no
 * copy to wait for), and only then a random one written to this device's
 * backup slot. A derived or created secret is also written to the slot so a
 * device on an older Vault finds the same one across devices.
 *
 * Use `secretHex` as the DNA's `network_seed`; give every device its OWN
 * agent key on that network (never the same key on two conductors); list
 * at a founding anchor; treat a deletion as a record. Needs the Vault
 * unlocked (throws `VaultLockedError`).
 */
export async function getAppNetworkSecret(
  options: FlowstaAppNetworkSecretOptions,
): Promise<FlowstaAppNetworkSecret> {
  const label = options.label ?? 'app-network';
  const fromBackup = (b: { data: unknown } | null): string | null => {
    const d = b?.data as { secret_hex?: unknown } | undefined;
    return typeof d?.secret_hex === 'string' && /^[0-9a-f]{64}$/i.test(d.secret_hex) ? d.secret_hex : null;
  };
  const who = { clientId: options.clientId, localAgentPubKey: options.localAgentPubKey, ipcUrl: options.ipcUrl };
  const own = fromBackup(await retrieveFromVault({ ...who, label }));
  if (own) return { secretHex: own, source: 'existing' };
  const elsewhere = fromBackup(await retrieveFromVault({ ...who, label, across: 'devices' }));
  if (elsewhere) return { secretHex: elsewhere, source: 'existing' };

  const derived = await getAppSecret({ ...who, label });
  let secretHex: string;
  let source: FlowstaAppNetworkSecret['source'];
  if (derived) {
    secretHex = derived.secretHex;
    source = 'derived';
  } else {
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    secretHex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    source = 'created';
  }
  try {
    await backupToVault(
      { ...who, appName: options.appName, label, protectNonEmpty: false },
      { secret_hex: secretHex, source },
    );
  } catch {
    // The slot write is a courtesy for older Vaults on other devices; the
    // secret itself is already in hand.
  }
  return { secretHex, source };
}

/**
 * True when writing `payload` would replace a non-empty Vault backup with an
 * empty one (v2.6.0+) - the fresh-install trap `EmptyBackupSkippedError`
 * describes. `startAutoBackup` calls this automatically (see
 * `protectNonEmpty`); it is exported for apps that post with `backupToVault`
 * directly.
 *
 * Judgement is deliberately conservative:
 * - Non-canonical payloads (no `_summary.totalRecords`) are never blocked -
 *   there is nothing to compare.
 * - A payload WITH records is never blocked.
 * - An empty payload is allowed only when the Vault slot is confirmed empty
 *   or absent (HTTP 404). A failed probe, or an existing backup whose record
 *   count can't be read, blocks the write - when in doubt, don't overwrite.
 *
 * @throws {LinkTokenError} the Vault refused this app's link token (3.11.0):
 *   that is not a judgement about the backup, and the caller must hear it
 */
export async function wouldOverwriteNonEmptyBackup(
  options: { clientId: string; label?: string; ipcUrl?: string; localAgentPubKey?: string },
  payload: unknown,
): Promise<boolean> {
  const total = (payload as Partial<BackupPayload> | undefined)?._summary
    ?.totalRecords;
  if (typeof total !== 'number' || total > 0) return false;

  const ipcUrl = await resolveVaultUrl(options.ipcUrl);
  const link = vaultLinkFor(options.clientId, options.localAgentPubKey);
  let response: Response;
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);
    response = await vaultFetch(`${ipcUrl}/backup/retrieve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        client_id: options.clientId,
        link_token: link.token,
        label: options.label ?? 'latest',
      }),
    });
    clearTimeout(timeout);
  } catch {
    return true; // probe failed - when in doubt, don't overwrite
  }
  if (response.status === 404) return false; // first-ever backup
  if (response.status === 403) {
    // A refused link token is the caller's to hear about, not a reason to
    // report "would overwrite": the write that follows gets the same answer.
    const refusal = await response.clone().json().catch(() => ({}));
    if (isLinkTokenRefusal(refusal.error)) {
      forgetRefusedLinkToken(refusal.error, link);
      throw new LinkTokenError(refusal.error, refusal.description);
    }
  }
  // Any other non-OK blocks: 409 identity_mismatch means the slot holds
  // ANOTHER identity's backup - the strongest possible reason not to write.
  if (!response.ok) return true;

  try {
    const existing = await response.json();
    const existingTotal = (existing?.data as Partial<BackupPayload> | undefined)
      ?._summary?.totalRecords;
    // An unreadable record count on an EXISTING backup counts as non-empty.
    return typeof existingTotal !== 'number' || existingTotal > 0;
  } catch {
    return true;
  }
}

/**
 * List all backups stored in the user's Flowsta Vault.
 *
 * @param ipcUrl - Vault IPC URL. Default: probe 27777-27779.
 * @param link - Which linked app is asking (`{ clientId, localAgentPubKey? }`).
 *   Default: the app that linked last from this storage. Its `client_id` and
 *   link token go in the query string. _(3.11.0)_
 * @returns Backup stats for all apps, or empty stats if vault is unavailable
 */
export async function listVaultBackups(
  ipcUrl?: string,
  link?: VaultLinkSelector,
): Promise<FlowstaBackupStats> {
  const empty: FlowstaBackupStats = { appCount: 0, totalBackups: 0, totalSize: 0, apps: [] };
  ipcUrl = await resolveVaultUrl(ipcUrl);
  const presented = vaultLinkFor(link?.clientId, link?.localAgentPubKey);

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);

    const linkQuery = vaultLinkQuery(presented, '?');
    const response = await vaultFetch(
      `${ipcUrl}/backup/list${linkQuery}${expectedIdentityQuery(linkQuery ? '&' : '?')}`,
      { signal: controller.signal },
    );
    clearTimeout(timeout);

    if (!response.ok) {
      const refusal = await response.json().catch(() => ({}));
      forgetRefusedLinkToken(refusal.error, presented);
      return empty;
    }

    const data = await response.json();
    return {
      appCount: data.app_count,
      totalBackups: data.total_backups,
      totalSize: data.total_size,
      apps: (data.apps || []).map((a: Record<string, unknown>) => ({
        clientId: a.client_id,
        appName: a.app_name,
        backupCount: a.backup_count,
        totalSize: a.total_size,
        lastBackupAt: a.last_backup_at,
        ...(Array.isArray(a.labels) ? { labels: a.labels as string[] } : {}),
      })),
      ...(Array.isArray(data.other_devices)
        ? {
            otherDevices: data.other_devices.map((d: Record<string, unknown>) => ({
              device: d.device as string,
              backups: ((d.backups as Array<Record<string, unknown>>) || []).map((b) => ({
                label: b.label as string | undefined,
                createdAt: b.created_at as number,
                dataSize: b.data_size as number,
              })),
            })),
          }
        : {}),
    };
  } catch {
    return empty;
  }
}

// ── Teams ─────────────────────────────────────────────────────────

/** One thing a team's agreement lets the person do in this app. */
export interface FlowstaTeamPower {
  /** The power as your app declared it: `app:<your id>:<word>` or `app:<your id>:<tool>:<part>`. */
  power: string;
  /** The line the team signed for it. */
  says: string;
  /**
   * `do`: the person acts. `ask`: it takes a yes from others in the team
   * each time, asked and answered in Flowsta Vault.
   */
  how: 'do' | 'ask';
}

/** A team that added this app, as the person's Vault tells the app of it. */
export interface FlowstaTeam {
  /** The team's id: the same for every member. */
  team: string;
  /** The team's name. */
  title: string;
  /** The team has ended: nothing new is done in it. */
  ended: boolean;
  /** The roles the person holds in the team, in the team's own words. */
  roles: string[];
  /** What the person may do in this app in the team. Empty: nothing. */
  can: FlowstaTeamPower[];
  /** This app's tools that are paused in the team now (`app:<your id>:<tool>`). */
  paused: string[];
  /** The team's agreement lets the person read what the team keeps. */
  read: boolean;
  /** The team's agreement lets the person add to what the team keeps. */
  contribute: boolean;
}

export interface FlowstaTeams {
  /** Your app's id in teams, as its registration declares it. */
  app: string;
  teams: FlowstaTeam[];
}

export interface GetFlowstaTeamsOptions {
  /** Developer client_id. Default: the app that linked last from this storage. */
  clientId?: string;
  /** The install key this app linked with, for an app that keeps more than one. */
  localAgentPubKey?: string;
  /** Vault IPC URL. Default: probe 27777-27779. */
  ipcUrl?: string;
}

/** The app's registration says nothing of what it lets people do in a team. */
export class NoTeamPowersError extends FlowstaHolochainError {
  constructor(description?: string) {
    super(
      description || "This app's registration says nothing of what it lets people do in a team.",
      'no_team_powers',
      description,
    );
    this.name = 'NoTeamPowersError';
  }
}

/**
 * The person's teams that use this app, from their Flowsta Vault.
 *
 * Teams are made in Flowsta Vault, and a team adds your app there: its
 * agreement then says who can do each thing your app declared. This call
 * tells your app, for the person at this computer, which teams those are,
 * the roles they hold in each, and what they may do in your app there. It
 * never lists a team that has not added your app, and never who else is in
 * a team.
 *
 * The first call asks the person once, in the Vault ("Let <your app> see
 * your teams that use it?"), so allow it up to a minute; later calls answer
 * at once. Show what `can` holds and nothing more: for a Holochain app the
 * team's own network also refuses what a role may not do.
 *
 * @throws UserDeniedError - the person said no (the Vault does not ask
 *   again for a few minutes). A question left unanswered for a minute
 *   throws FlowstaHolochainError with code `timeout`.
 * @throws NoTeamPowersError - the app's registration declares nothing for teams.
 * @throws VaultLockedError, VaultNotFoundError, IdentityMismatchError, LinkTokenError
 */
export async function getFlowstaTeams(options: GetFlowstaTeamsOptions = {}): Promise<FlowstaTeams> {
  const ipcUrl = await resolveVaultUrl(options.ipcUrl);
  const link = vaultLinkFor(options.clientId, options.localAgentPubKey);
  let response: Response;
  try {
    const controller = new AbortController();
    // The person may be reading the Vault's question.
    const timeout = setTimeout(() => controller.abort(), 70000);
    const linkQuery = vaultLinkQuery(link, '?');
    response = await vaultFetch(`${ipcUrl}/teams${linkQuery}${expectedIdentityQuery(linkQuery ? '&' : '?')}`, {
      signal: controller.signal,
    });
    clearTimeout(timeout);
  } catch {
    throw new VaultNotFoundError();
  }
  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    if (err.error === 'vault_locked' || err.error === 'vault_never_unlocked') throw new VaultLockedError();
    if (err.error === 'identity_mismatch') {
      throw new IdentityMismatchError(getBoundIdentity() || undefined, undefined, err.description);
    }
    if (err.error === 'user_denied') throw new UserDeniedError('The person did not let this app see their teams.');
    if (err.error === 'no_team_powers') throw new NoTeamPowersError(err.description);
    throwVaultRefusal(err, link);
    throw new FlowstaHolochainError(err.description || 'Teams could not be read', err.error || 'teams_failed', err.description);
  }
  const data = await response.json();
  const list = Array.isArray(data.teams) ? (data.teams as Array<Record<string, unknown>>) : [];
  return {
    app: String(data.app ?? ''),
    teams: list.map((one) => ({
      team: String(one.team ?? ''),
      title: String(one.title ?? ''),
      ended: one.ended === true,
      roles: Array.isArray(one.roles) ? (one.roles as unknown[]).map(String) : [],
      can: (Array.isArray(one.can) ? (one.can as Array<Record<string, unknown>>) : []).map((may) => ({
        power: String(may.power ?? ''),
        says: String(may.says ?? ''),
        how: may.how === 'ask' ? 'ask' : 'do',
      })),
      paused: Array.isArray(one.paused) ? (one.paused as unknown[]).map(String) : [],
      read: one.read === true,
      contribute: one.contribute === true,
    })),
  };
}

/**
 * True when the person may do `power` in `team` now: the team's agreement
 * gives it to a role they hold, the team has not ended, and the tool the
 * power belongs to is not paused. `how` on the power says whether they act
 * or ask.
 */
export function canInTeam(team: FlowstaTeam, power: string): boolean {
  if (team.ended || !team.can.some((may) => may.power === power)) return false;
  // app:<id>:<tool>:<part> belongs to the tool app:<id>:<tool>; app:<id>:<word> is its own tool.
  const tool = power.split(':').slice(0, 3).join(':');
  return !team.paused.includes(tool);
}

/** A team's space for this app, from the person's Flowsta Vault. */
export interface FlowstaTeamSpace {
  /** The team's id. */
  team: string;
  /** The id this app goes by in teams. */
  app: string;
  /**
   * Which of the team's homes the space comes from. It goes up when the
   * team moves, as it does after someone is removed: the seed and the key
   * are then new, and the app moves what it keeps to the new space.
   * Everything first made in this space is signed with this number:
   * `couldInFlowstaTeam` asks for it.
   */
  generation: number;
  /** The point in the team's history this home began at. Nothing in the space was made before it. Empty from a Vault that does not say. */
  started: string;
  /**
   * The space's own name. Keep one network for each, and keep the name with
   * it: `getFlowstaTeamsLeft` says by this name what is to be removed once
   * the person is no longer in the team. Empty from a Vault that does not
   * name its spaces yet.
   */
  space: string;
  /** The network seed for the team's own network of this app: 64 hex characters. */
  networkSeed: string;
  /** The space's key, 32 bytes, for sealing what the app keeps for the team. */
  key: Uint8Array;
  /**
   * The Vault has had the time to hear what the team did while this device
   * was off, and hears it now. While this is `false` the team may have moved
   * on from this space already, so what your app finds in it can be from
   * someone who was removed. Before your app writes down what it held while
   * the space was the team's, wait until this is `true`. Always `false` from
   * a Vault that does not say.
   */
  caughtUp: boolean;
}

export interface GetFlowstaTeamSpaceOptions extends GetFlowstaTeamsOptions {
  /** The team's id, as `getFlowstaTeams` gives it. */
  team: string;
  /**
   * `false`: where the person has not let the app see their teams, throw
   * `UserDeniedError` and ask them nothing. For what your app does by itself,
   * with nobody looking.
   */
  askPerson?: boolean;
}

/** The person is in no such team that uses this app, or the team has ended. */
export class NoSuchTeamError extends FlowstaHolochainError {
  constructor(description?: string) {
    super(description || 'The person is in no such team that uses this app.', 'no_such_team', description);
    this.name = 'NoSuchTeamError';
  }
}

async function askTeamRoute(
  ipcUrl: string,
  link: VaultLinkRef,
  route: 'team-space' | 'team-check' | 'team-could',
  team: string,
  more: Record<string, unknown> = {},
): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000);
  try {
    return await vaultFetch(`${ipcUrl}/${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        team,
        ...more,
        ...(link.clientId ? { client_id: link.clientId } : {}),
        ...(link.token ? { link_token: link.token } : {}),
        expected_identity: getBoundIdentity() || undefined,
      }),
      signal: controller.signal,
    });
  } catch {
    throw new VaultNotFoundError();
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * A team's space for this app: a network seed and a key that every member's
 * Vault makes the same, and that no one outside the team and no other app
 * can make.
 *
 * Install your app's network for the team with `networkSeed` and only the
 * team's members can join it; seal what you keep for the team with `key`.
 * The Vault gives the space only for a team the person is in, that goes on,
 * and whose agreement names your app.
 *
 * Keep neither value outside the device, and ask again when your app
 * starts: `generation` goes up when the team moves to a new home, as it
 * does after someone is removed. The removed person still knows the old
 * space, so move what the team keeps to the new one. For a short while
 * after a move, members whose Vaults have not caught up are still on the
 * old space.
 *
 * If the person has not yet let your app see their teams, the Vault asks
 * them once, as `getFlowstaTeams` does.
 *
 * @throws NoSuchTeamError - the person is in no such team that uses this app.
 * @throws FlowstaHolochainError with code `not_ready` - the team is theirs and
 *   its home has not reached this device yet: try again shortly.
 * @throws UserDeniedError, NoTeamPowersError, VaultLockedError,
 *   VaultNotFoundError, IdentityMismatchError, LinkTokenError - as `getFlowstaTeams`.
 */
export async function getFlowstaTeamSpace(options: GetFlowstaTeamSpaceOptions): Promise<FlowstaTeamSpace> {
  const data = await askTeam(options, 'team-space', {}, "The team's space could not be read", 'team_space_failed');
  const seed = String(data.network_seed ?? '');
  let key = new Uint8Array();
  try {
    key = Uint8Array.from(atob(String(data.key ?? '')), (c) => c.charCodeAt(0));
  } catch {
    // Left empty: refused below.
  }
  if (!/^[0-9a-f]{64}$/.test(seed) || key.length !== 32) {
    throw new FlowstaHolochainError("The Vault's answer held no space", 'team_space_failed');
  }
  return {
    team: String(data.team ?? ''),
    app: String(data.app ?? ''),
    generation: Number(data.generation) || 0,
    started: typeof data.started === 'string' ? data.started : '',
    space: typeof data.space === 'string' ? data.space : '',
    networkSeed: seed,
    key,
    caughtUp: data.caught_up === true,
  };
}

/**
 * Ask one of the Vault's team routes, asking the person for their teams
 * first when they have not been asked. Gives the answer's body.
 */
async function askTeam(
  options: GetFlowstaTeamSpaceOptions,
  route: 'team-space' | 'team-check' | 'team-could',
  more: Record<string, unknown>,
  failed: string,
  failedCode: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any> {
  const ipcUrl = await resolveVaultUrl(options.ipcUrl);
  const link = vaultLinkFor(options.clientId, options.localAgentPubKey);
  let response = await askTeamRoute(ipcUrl, link, route, options.team, more);
  let err: { error?: unknown; description?: string } = {};
  if (!response.ok) {
    err = await response.json().catch(() => ({}));
    if (err.error === 'teams_not_allowed' && options.askPerson !== false) {
      // The person has not been asked yet: ask, then come back once.
      await getFlowstaTeams({ ...options, ipcUrl });
      response = await askTeamRoute(ipcUrl, link, route, options.team, more);
      if (!response.ok) err = await response.json().catch(() => ({}));
    }
  }
  if (!response.ok) {
    if (err.error === 'vault_locked' || err.error === 'vault_never_unlocked') throw new VaultLockedError();
    if (err.error === 'identity_mismatch') {
      throw new IdentityMismatchError(getBoundIdentity() || undefined, undefined, err.description);
    }
    if (err.error === 'no_such_team') throw new NoSuchTeamError(err.description);
    if (err.error === 'no_team_powers') throw new NoTeamPowersError(err.description);
    if (err.error === 'teams_not_allowed') throw new UserDeniedError('The person did not let this app see their teams.');
    throwVaultRefusal(err, link);
    throw new FlowstaHolochainError(
      err.description || failed,
      typeof err.error === 'string' ? err.error : route === 'team-could' && (response.status === 404 || response.status === 405) ? 'not_available' : failedCode,
      err.description,
    );
  }
  return response.json();
}

/** What the Vault says of one identity your app asked about. */
export interface FlowstaTeamMember {
  /** The identity asked about, as its `did:flowsta:` id. */
  did: string;
  /** A person or an AI in the team. `null` for anyone else. */
  kind: 'person' | 'ai' | null;
  /** The powers the team's agreement lets them act on in this app. */
  can: string[];
}

/** What the person's Vault says of identities your app met in a team's space. */
export interface FlowstaTeamChecked {
  /** The team's id. */
  team: string;
  /** Which of the team's homes this was read from. */
  generation: number;
  /**
   * The newest point in the team's history the Vault holds. Sign it into what
   * the person makes now, so that `couldInFlowstaTeam` can say later whether
   * they could. Empty from a Vault that does not say.
   */
  point: string;
  /** The team has ended: nothing new is done in it. */
  ended: boolean;
  /** This app's tools that are paused in the team now. */
  paused: string[];
  /** One for each identity asked about, in the order asked. */
  members: FlowstaTeamMember[];
}

export interface CheckFlowstaTeamOptions extends GetFlowstaTeamSpaceOptions {
  /** The identities to ask about, as `did:flowsta:` ids: 200 at most, or none when you only want `point`. */
  who: string[];
}

/**
 * Ask the person's Vault about identities your app met in a team's space:
 * whether each is in the team, as a person or an AI, and what the team's
 * agreement lets them do in your app.
 *
 * A team's space is a network anyone holding its seed can write to, and
 * your app's network cannot read the team's history. So before your app
 * shows or counts what someone else wrote there, it asks the Vault of the
 * person in front of it, which holds the team's signed history and checks
 * it. Every member's Vault reads the same history, so every member's copy
 * of your app reaches the same answer.
 *
 * The Vault answers only about the identities named: it gives no app the
 * team's list of members. Decide with `memberCanInTeam`.
 *
 * This says what they may do **now**. What someone made earlier counts when
 * they could make it then: ask `couldInFlowstaTeam`.
 *
 * @throws as `getFlowstaTeamSpace`.
 */
export async function checkFlowstaTeam(options: CheckFlowstaTeamOptions): Promise<FlowstaTeamChecked> {
  const data = await askTeam(options, 'team-check', { who: options.who }, 'The team could not be checked', 'team_check_failed');
  if (!Array.isArray(data.members)) {
    throw new FlowstaHolochainError("The Vault's answer held no members", 'team_check_failed');
  }
  const texts = (value: unknown): string[] => (Array.isArray(value) ? value.filter((one) => typeof one === 'string') : []);
  return {
    team: String(data.team ?? ''),
    generation: Number(data.generation) || 0,
    point: typeof data.point === 'string' ? data.point : '',
    ended: data.ended === true,
    paused: texts(data.paused),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    members: data.members.map((one: any) => ({
      did: String(one?.did ?? ''),
      kind: one?.kind === 'person' || one?.kind === 'ai' ? one.kind : null,
      can: texts(one?.can),
    })),
  };
}

/**
 * True when `did` may do `power` now, from what `checkFlowstaTeam` gave:
 * they are in the team, its agreement gives the power to a role they hold,
 * the team has not ended, and the tool the power belongs to is not paused.
 */
export function memberCanInTeam(checked: FlowstaTeamChecked, did: string, power: string): boolean {
  const tool = power.split(':').slice(0, 3).join(':');
  const one = checked.members.find((member) => member.did === did);
  return !checked.ended && !checked.paused.includes(tool) && !!one && one.kind !== null && one.can.includes(power);
}

/** Something your app holds of a team, and what you want to know of it: could its author make it when they made it? */
export interface FlowstaTeamMade {
  /** The identity that made it, as its `did:flowsta:` id. Check their signature first: the Vault does not see the record. */
  who: string;
  /** One of your app's own powers. Left out, the question is only whether they were taking part in the team. */
  power?: string;
  /** The `point` of `checkFlowstaTeam` the record was signed with. */
  at: string;
  /** The record's own time (unix ms). */
  made: number;
  /** The `generation` of the space it was first made in, as the record was signed with it. */
  generation: number;
  /** Other points it can't be older than, four at most: for a vote, the point of its poll. */
  notBefore?: string[];
  /** Only a person counts, no AI. */
  person?: boolean;
}

/**
 * - `yes`
 * - `no`: they were not in the team then, or could not do that in it. One answer for both.
 * - `not_known`: the Vault has not read that point of the team's history yet.
 *   Hide nothing without a word. Ask again once `point` is another one, and a
 *   day later as well: what was missing can arrive without moving it.
 */
export type FlowstaTeamCould = 'yes' | 'no' | 'not_known';

export interface FlowstaTeamCouldAnswers {
  /** The newest point in the history they were read from. */
  point: string;
  /** One for each record, in the order asked. */
  could: FlowstaTeamCould[];
}

export interface CouldInFlowstaTeamOptions extends GetFlowstaTeamSpaceOptions {
  /** 500 at most in one call, with 1000 points between them. */
  records: FlowstaTeamMade[];
}

/**
 * Ask the person's Vault whether the authors of what your app holds of a team
 * could make it when they made it. So a poll and its votes stay when someone
 * leaves the team, or may make none any more.
 *
 * "When" is a point in the team's history, and not a clock: a time can be
 * written by anyone. So your app signs two things into everything a person
 * makes in a team: `point` of `checkFlowstaTeam`, asked for just before, and
 * `generation` of `getFlowstaTeamSpace`. Ask about a record before you write
 * it, too: a `no` then is what the others would get.
 *
 * What is left to your app:
 *
 * - Give every limit there is in `notBefore`. Without its poll's point,
 *   someone who lost the right to vote can name an older one.
 * - Refuse a record dated before the one it is about.
 * - The answers belong to the `point` they come with. A change that reaches
 *   this device later can turn one, so keep them with their `point` and ask
 *   again once `checkFlowstaTeam` gives another.
 * - Where `checkFlowstaTeam` gives another `generation` than the space you
 *   hold, ask for the space again before you write.
 * - An app that asks about many points can narrow down when a change in the
 *   team was made. Keep what you learn to what you show.
 *
 * Answered for a team your app holds a space of on this device, also once the
 * team has ended or the person is no longer in it, until your app removed it
 * (`getFlowstaTeamsLeft`).
 *
 * @throws as `getFlowstaTeamSpace`; with code `not_available` from a Vault
 *   that is too old for the question. Say so, and hide nothing without a word.
 */
export async function couldInFlowstaTeam(options: CouldInFlowstaTeamOptions): Promise<FlowstaTeamCouldAnswers> {
  const records = options.records.map(({ who, power, at, made, generation, notBefore, person }) => ({
    who,
    ...(power !== undefined ? { power } : {}),
    at,
    made,
    generation,
    not_before: notBefore ?? [],
    person: person === true,
  }));
  const data = await askTeam(options, 'team-could', { records }, 'The team could not be asked about', 'team_could_failed');
  // One for each, or none can be told from another.
  if (!Array.isArray(data.answers) || data.answers.length !== records.length) {
    throw new FlowstaHolochainError("The Vault's answer is not about these records", 'team_could_failed');
  }
  return {
    point: typeof data.point === 'string' ? data.point : '',
    could: data.answers.map((one: unknown) => (one === 'yes' || one === 'no' ? one : 'not_known')),
  };
}

// ── Once the person is no longer in a team ────────────────────────

/** How long an answer counts. */
const LEAVING_GOOD_MS = 5 * 60 * 1000;

/**
 * What to do with what your app holds of one team:
 *
 * - `wait`: nothing yet. Save nothing more of it, ask again later, and keep
 *   the team's network running: what the person added last may not have
 *   reached anyone else yet, and after a day the answer is to remove it.
 * - `copy`: hand over a copy of what the person added. Remove nothing.
 * - `copy_and_remove`: hand over the copy, then ask again with its hash.
 * - `remove`: remove the spaces named, and nothing else. Go by their names,
 *   never by a number: two spaces can have the same one.
 */
export type FlowstaTeamLeftDo = 'wait' | 'copy' | 'copy_and_remove' | 'remove';

/** A team the person is no longer in, and what to do with what your app holds of it. */
export interface FlowstaTeamLeft {
  /** The team's id. */
  readonly team: string;
  /** The last of the team's homes this is about, to show or to log. Not to choose by: another space can have the same number. */
  readonly generation: number;
  /** The spaces this is about, each by the `space` that `getFlowstaTeamSpace` gave. These and no others. */
  readonly spaces: readonly string[];
  readonly do: FlowstaTeamLeftDo;
  /** With `wait`: a time (unix ms) to ask again at, where one is known. */
  readonly until?: number;
  /** With `remove`: the hash of the copy it rests on, where the person keeps one. */
  readonly copy?: string;
  /** When your app asked, and until when the answer counts (unix ms). `mayRemoveTeamData` reads them. */
  readonly asked: number;
  readonly ends: number;
}

interface LeavingOptions extends GetFlowstaTeamsOptions {
  /**
   * The identity your app acts for: a `did:flowsta:` id or an agent key.
   * Default: the one this app is bound to (`getBoundIdentity`).
   */
  identity?: string;
}

export interface GetFlowstaTeamsLeftOptions extends LeavingOptions {
  /** The copies your app handed over, by team: each by the `hash` that `handOverFlowstaTeamCopy` gave. */
  copies?: Record<string, string>;
  /**
   * The teams that have everything the person added: you know that it is on
   * the device of someone else in the team. Leave out one you can't tell of:
   * the Vault then waits a day.
   */
  shared?: string[];
}

export interface HandOverFlowstaTeamCopyOptions extends LeavingOptions {
  /** The team's id. */
  team: string;
  /**
   * What the person added themselves, all of it and nothing by anyone else,
   * in a form they can read without your app. If they added nothing, a copy
   * that says so: an empty one is refused.
   */
  data: Uint8Array | string;
  /** MIME type hint. */
  contentType?: string;
}

/** A copy the Vault keeps for the person. */
export interface FlowstaTeamCopy {
  team: string;
  /** SHA-256 of the copy, 64 hex characters: hand it back in `copies`. */
  hash: string;
  size: number;
}

export interface FlowstaTeamRemovedOptions extends LeavingOptions {
  /** The team's id. */
  team: string;
  /** The spaces that are gone. The Vault names one no more once it was reported. */
  spaces: readonly string[];
  /** How many things were in them, where your app can say. The person sees it in their Vault. */
  count?: number;
}

/** The Vault's answer is not signed for this call by a device of the person. Nothing is to be removed. */
export class TeamAnswerNotSignedError extends FlowstaHolochainError {
  constructor(why: string) {
    super(`The Vault's answer does not hold: ${why}. Nothing is to be removed.`, 'team_answer_not_signed', why);
    this.name = 'TeamAnswerNotSignedError';
  }
}

/** The person is no longer in the team this save names, so it was not kept. Ask `getFlowstaTeamsLeft` what to do. */
export class NotInTeamError extends FlowstaHolochainError {
  constructor(description?: string) {
    super(description || 'The person is no longer in this team, so nothing more of it is saved.', 'not_in_team', description);
    this.name = 'NotInTeamError';
  }
}

/** When each answer was asked for, by a clock that nobody sets. */
const leavingAsked = new WeakMap<FlowstaTeamLeft, { steady: number; identity: string }>();

const steadyNow = (): number => (typeof performance === 'undefined' ? Date.now() : performance.now());

/** One question to the Vault about teams the person left, and what it takes for its answer to count. */
async function askLeaving(
  options: LeavingOptions,
  route: 'team-past' | 'team-copy' | 'team-left',
  more: Record<string, unknown>,
  waitMs: number,
): Promise<{ data: Record<string, unknown>; clientId: string; identity: string }> {
  const identity = options.identity ?? getBoundIdentity();
  if (!identity || !identityKey(identity)) {
    throw new FlowstaHolochainError('Say which identity your app acts for: this app is bound to none.', 'no_identity');
  }
  const ipcUrl = await resolveVaultUrl(options.ipcUrl);
  const link = vaultLinkFor(options.clientId, options.localAgentPubKey);
  if (!link.clientId) throw new FlowstaHolochainError("Say your app's client id.", 'no_client_id');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), waitMs);
  let response: Response;
  let data: Record<string, unknown>;
  try {
    response = await vaultFetch(`${ipcUrl}/${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...more,
        client_id: link.clientId,
        ...(link.token ? { link_token: link.token } : {}),
        expected_identity: identity.replace(/^did:flowsta:/, ''),
      }),
      signal: controller.signal,
    });
    data = ((await response.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  } catch {
    throw new VaultNotFoundError();
  } finally {
    clearTimeout(timeout);
  }
  const description = typeof data.description === 'string' ? data.description : undefined;
  if (!response.ok) {
    if (data.error === 'vault_locked' || data.error === 'vault_never_unlocked') throw new VaultLockedError();
    if (data.error === 'identity_mismatch') throw new IdentityMismatchError(identity, undefined, description);
    throwVaultRefusal({ error: data.error, description }, link);
    const code = typeof data.error === 'string' && data.error ? data.error : response.status === 404 || response.status === 405 ? 'not_available' : 'team_left_failed';
    throw new FlowstaHolochainError(description || 'The Vault could not say what to do with what this app holds of a team', code, description);
  }
  if (route !== 'team-left') {
    if (!identityKey(data.did)) throw new TeamAnswerNotSignedError('it names no identity');
    if (!sameIdentity(data.did, identity)) throw new IdentityMismatchError(identity, String(data.did).replace(/^did:flowsta:/, ''));
  }
  return { data, clientId: link.clientId, identity };
}

const freshNonce = (): string => toHex(crypto.getRandomValues(new Uint8Array(32)));

const stillGood = (asked: number, ends: number, steady: number): boolean => {
  const now = Date.now();
  return now >= asked && now <= ends && ends - asked <= 2 * LEAVING_GOOD_MS && steadyNow() - steady <= LEAVING_GOOD_MS;
};

const wholeNumber = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/**
 * The teams the person is no longer in whose space your app was given on
 * this device, and what to do with each.
 *
 * Your app keeps what a team made on networks of its own. When the person
 * leaves, is removed, or the team ends, the team's agreement says what stays
 * on their devices and whether they keep a copy of what they added. Their
 * Vault works that out, waits where there is something to wait for, and
 * tells your app. Only your app can do it. Ask when it starts and about
 * once an hour. A team that is not in the answer says nothing: everything of
 * it stays, or the Vault cannot tell. The same goes for one `getFlowstaTeams`
 * no longer gives. Remove only what an answer names.
 *
 * Three things only your app can know:
 *
 * - **The team has what the person added last.** Right after they pressed
 *   Leave the Vault says `wait`, for a day at most. Name the team in
 *   `shared` once you know that someone else in the team holds all of it.
 *   If you can't tell, leave it out.
 * - **Another identity still needs the space.** Two of one person's
 *   identities can be in the same team, whose space has one name. Keep a
 *   note of which identities you were given each space for
 *   (`noteTeamSpace`), and remove it only once every one of them was itself
 *   told to (`strikeTeamSpaces`). One that is out of the team can still be
 *   waiting, or be owed its copy.
 * - **What the copy holds.** Only what the person added themselves. If you
 *   can't read all of it just now, hand over nothing and try again later.
 *
 * Every answer is signed by the person's device over a value this call made
 * up, for your app alone, and counts for five minutes. This call checks
 * that. Whether that device was taken off the identity since is not looked
 * up. Ask again right before you remove anything, and remove only while
 * `mayRemoveTeamData` is true.
 *
 * @example
 * ```typescript
 * const copies: Record<string, string> = {};
 * for (const left of await getFlowstaTeamsLeft()) {
 *   if (left.do !== 'copy' && left.do !== 'copy_and_remove') continue;
 *   const data = await whatTheyAdded(left.team);
 *   if (data === null) continue; // Not all of it could be read: next time.
 *   copies[left.team] = (await handOverFlowstaTeamCopy({ team: left.team, data })).hash;
 * }
 * for (const left of await getFlowstaTeamsLeft({ copies })) {
 *   // Noted with `noteTeamSpace` each time `getFlowstaTeamSpace` gave one.
 *   // Load, strike and save with nothing in between: another part of your
 *   // app may note one meanwhile.
 *   const holders = await loadHolders();
 *   // Those no other identity needs. Empty while nothing is to go.
 *   const free = strikeTeamSpaces(holders, left);
 *   await saveHolders(holders);
 *   const gone: string[] = [];
 *   for (const space of left.spaces) {
 *     if (!mayRemoveTeamData(left)) break;
 *     // Gone for this identity: removed, or left to another one.
 *     if (!free.includes(space) || (await removeSpace(space))) gone.push(space);
 *   }
 *   if (gone.length > 0) await flowstaTeamRemoved({ team: left.team, spaces: gone });
 * }
 * ```
 *
 * @throws TeamAnswerNotSignedError - the answer does not hold. Nothing is to be removed.
 * @throws FlowstaHolochainError with code `not_ready` - ask again shortly;
 *   `not_available` - this Vault is older than 2.0.
 * @throws VaultLockedError, VaultNotFoundError, IdentityMismatchError, LinkTokenError
 */
export async function getFlowstaTeamsLeft(options: GetFlowstaTeamsLeftOptions = {}): Promise<FlowstaTeamLeft[]> {
  const copies = options.copies ?? {};
  const [nonce, asked, steady] = [freshNonce(), Date.now(), steadyNow()];
  const shared = [...(options.shared ?? [])];
  const { data, clientId, identity } = await askLeaving(options, 'team-past', { nonce, copies, shared }, 30000);
  const not = (why: string) => new TeamAnswerNotSignedError(why);
  if (!Array.isArray(data.past)) throw not('it holds no list');
  const did = String(data.did);
  const left: FlowstaTeamLeft[] = [];
  for (const one of data.past as Array<Record<string, unknown> | null>) {
    const { team, generation, spaces, do: word, ends, signed } = one ?? {};
    const until = one?.until ?? undefined;
    const copy = one?.copy ?? undefined;
    if (typeof team !== 'string' || !team || typeof word !== 'string' || !wholeNumber(generation) || !wholeNumber(ends)) throw not('it does not read');
    // A comma is what stands between two of them in what is signed.
    if (!Array.isArray(spaces) || spaces.length === 0 || !spaces.every((space) => typeof space === 'string' && /^[^,:]+$/.test(space))) throw not('it names no spaces');
    if ((until !== undefined && !wholeNumber(until)) || (copy !== undefined && typeof copy !== 'string')) throw not('it does not read');
    const onShared = one?.shared === true;
    const text = `flowsta-team-past:v1:${clientId}:${nonce}:${team}:${did}:${generation}:${word}:${until ?? '-'}:${copy ?? '-'}:${onShared ? 'shared' : '-'}:${spaces.join(',')}:${ends}`;
    const why = await whyNotSigned(text, did, signed);
    if (why) throw not(why);
    if (!stillGood(asked, ends, steady)) throw not('it is no longer good');
    // Someone else said so in this app's name: the day is not over.
    if (onShared && !shared.includes(team)) throw not('it rests on a word this app did not give');
    // Never on a copy this app did not name: the person would be left without theirs.
    if (word === 'remove' && copy !== undefined && (!Object.prototype.hasOwnProperty.call(copies, team) || copies[team] !== copy)) throw not('it rests on a copy this app did not name');
    const known = word === 'copy' || word === 'copy_and_remove' || word === 'remove';
    const answer: FlowstaTeamLeft = Object.freeze({
      team,
      generation,
      spaces: Object.freeze([...(spaces as string[])]),
      // A word of a later Vault, too: nothing is removed on one that is not known here.
      do: (known ? word : 'wait') as FlowstaTeamLeftDo,
      ...(until !== undefined ? { until: until as number } : {}),
      ...(copy !== undefined ? { copy: copy as string } : {}),
      asked,
      ends,
    });
    leavingAsked.set(answer, { steady, identity });
    left.push(answer);
  }
  return left;
}

/**
 * True while your app is to remove `left.spaces`: the Vault said so, less
 * than five minutes ago. Only for what `getFlowstaTeamsLeft` gave, and not
 * for a copy of it: ask again instead of keeping it.
 */
export function mayRemoveTeamData(left: FlowstaTeamLeft): boolean {
  const from = leavingAsked.get(left);
  return left.do === 'remove' && from !== undefined && stillGood(left.asked, left.ends, from.steady);
}

/**
 * Which of the person's identities your app was given each space for: by the
 * space's name, the keys of the identities. Plain data: begin with `{}`.
 * Keep one for all identities, beside the networks themselves, and load,
 * change and save it with nothing in between. If it can't be read, remove
 * nothing: a space that nobody is noted for counts as needed by nobody.
 */
export type FlowstaTeamSpaceHolders = Record<string, string[]>;

const holdersOf = (holders: FlowstaTeamSpaceHolders, space: string): string[] =>
  Object.prototype.hasOwnProperty.call(holders, space) ? holders[space] : [];

const keyText = (identity: string): string => {
  const key = identityKey(identity);
  if (!key) throw new FlowstaHolochainError('That is not a Flowsta identity.', 'no_identity');
  return toHex(key);
};

/**
 * Notes that your app was given `space` for an identity. Call it each time
 * `getFlowstaTeamSpace` gives one, before anything is kept there:
 * `strikeTeamSpaces` knows of nobody who is not noted.
 *
 * @param identity - default: the one this app is bound to (`getBoundIdentity`).
 */
export function noteTeamSpace(holders: FlowstaTeamSpaceHolders, space: string, identity?: string): void {
  const key = keyText(identity ?? getBoundIdentity() ?? '');
  const now = holdersOf(holders, space);
  if (!now.includes(key)) holders[space] = [...now, key];
}

/**
 * Strikes the identity `left` is about off its spaces, and gives those that
 * no other identity needs: the ones to remove. Nothing is struck off, and
 * none is given, unless `mayRemoveTeamData(left)`. Save `holders` before you
 * remove them. One that could not be removed is given again the next time
 * the Vault names it.
 */
export function strikeTeamSpaces(holders: FlowstaTeamSpaceHolders, left: FlowstaTeamLeft): string[] {
  const from = leavingAsked.get(left);
  if (!from || !mayRemoveTeamData(left)) return [];
  const key = keyText(from.identity);
  return left.spaces.filter((space) => {
    const others = holdersOf(holders, space).filter((one) => one !== key);
    if (others.length > 0) holders[space] = others;
    else delete holders[space];
    return others.length === 0;
  });
}

/**
 * Hands over a copy of what the person added to a team they are no longer
 * in, for their Vault to keep. Only what they added themselves, and all of
 * it: if you can't read all of it just now, hand over nothing and try again
 * later. The Vault writes it, reads it back, and signs that it has it; this call checks that
 * against what you handed over.
 *
 * @throws FlowstaHolochainError with code `no_copy_due` - the Vault asks for
 *   none; `not_kept` - it could not keep it, try again shortly;
 *   `empty_copy` - the copy holds nothing.
 * @throws TypeError - `data` is neither text nor a `Uint8Array`.
 * @throws BackupTooLargeError - the copy is larger than the Vault takes.
 * @throws TeamAnswerNotSignedError and the others, as `getFlowstaTeamsLeft`.
 *   Whatever it is, nothing is to be removed.
 */
export async function handOverFlowstaTeamCopy(options: HandOverFlowstaTeamCopyOptions): Promise<FlowstaTeamCopy> {
  // Anything else, a promise nobody waited for too, would read as no bytes.
  if (typeof options.data !== 'string' && Object.prototype.toString.call(options.data) !== '[object Uint8Array]') {
    throw new TypeError('Hand over the copy as text or as a Uint8Array.');
  }
  if (options.data.length === 0) {
    throw new FlowstaHolochainError('The copy holds nothing. If the person added nothing, hand over one that says so.', 'empty_copy');
  }
  // Its own, so that nothing changes it between here and the answer.
  const bytes = typeof options.data === 'string' ? new TextEncoder().encode(options.data) : new Uint8Array(options.data);
  const [nonce, asked, steady] = [freshNonce(), Date.now(), steadyNow()];
  const { data, clientId } = await askLeaving(
    options,
    'team-copy',
    { team: options.team, nonce, data_base64: toBase64(bytes), ...(options.contentType ? { content_type: options.contentType } : {}) },
    120000,
  ).catch((error) => {
    throw error instanceof FlowstaHolochainError && error.code === 'backup_too_large' ? new BackupTooLargeError(bytes.length, 50 * 1024 * 1024) : error;
  });
  const hash = toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
  const { ends } = data;
  if (!wholeNumber(ends)) throw new TeamAnswerNotSignedError('it does not read');
  // Made from what was handed over here, and not from what the answer says it was.
  const text = `flowsta-team-copy:v1:${clientId}:${nonce}:${options.team}:${data.did}:${hash}:${bytes.length}:${ends}`;
  const why = await whyNotSigned(text, String(data.did), data.signed);
  if (why) throw new TeamAnswerNotSignedError(why);
  if (!stillGood(asked, ends, steady)) throw new TeamAnswerNotSignedError('it is no longer good');
  return { team: options.team, hash, size: bytes.length };
}

/**
 * Tells the person's Vault that your app removed these spaces of a team,
 * after `remove`. Only those that are gone. One that stays because another
 * identity needs it (`strikeTeamSpaces`) is reported for the identity that
 * was told to remove it. The person sees it on the team's page. Gives how
 * many of the spaces your app had been told to remove.
 *
 * @throws NoSuchTeamError - your app was not told to remove anything of this team.
 * @throws the others as `getFlowstaTeamsLeft`.
 */
export async function flowstaTeamRemoved(options: FlowstaTeamRemovedOptions): Promise<number> {
  const more = { team: options.team, spaces: options.spaces, ...(options.count !== undefined ? { count: options.count } : {}) };
  const { data } = await askLeaving(options, 'team-left', more, 30000).catch((error) => {
    throw error instanceof FlowstaHolochainError && error.code === 'no_such_team' ? new NoSuchTeamError(error.description) : error;
  });
  return wholeNumber(data.noted) ? data.noted : 0;
}

/** Where a seal your app asked for stands. */
export interface FlowstaSealAsked {
  /** True once the public record is written. */
  sealed: boolean;
  /** When it was asked for, or the time the public record states (unix ms). */
  at: number;
  /** Once sealed: the seal, to keep or hand to anyone. `checkFlowstaSeal` reads it. */
  seal?: Record<string, unknown>;
}

/** A seal, checked against the public record. */
export interface FlowstaSealChecked {
  /** The registered app the seal was made for. */
  app: string;
  /** The 32 bytes sealed, in hex: compare with your own hash of the thing. */
  hash: string;
  /**
   * The identity the seal names, and the time their public record states
   * (unix ms). Empty when the public record does not bear the seal out, or
   * has not reached this device yet. Only the identity that made the proof
   * is answered about. The time is set by the sealing device, and the
   * network holds it to within minutes of its own.
   */
  sealedBy: { did: string; sealedAt: number }[];
}

export interface SealWithFlowstaOptions {
  /** The 32 bytes to seal: your app's hash of what it wants a date for. Bytes, or 64 hex characters. */
  hash: Uint8Array | string;
  /** Write the public record now, where it would wait for the day's. */
  now?: boolean;
  clientId?: string;
  localAgentPubKey?: string;
  ipcUrl?: string;
}

async function askSealRoute(
  options: { clientId?: string; localAgentPubKey?: string; ipcUrl?: string },
  route: 'seal' | 'seal-check',
  body: Record<string, unknown>,
  waitMs: number,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any> {
  const ipcUrl = await resolveVaultUrl(options.ipcUrl);
  const link = vaultLinkFor(options.clientId, options.localAgentPubKey);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), waitMs);
  let response: Response;
  try {
    response = await vaultFetch(`${ipcUrl}/${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...body,
        ...(link.clientId ? { client_id: link.clientId } : {}),
        ...(link.token ? { link_token: link.token } : {}),
        expected_identity: getBoundIdentity() || undefined,
      }),
      signal: controller.signal,
    });
  } catch {
    throw new VaultNotFoundError();
  } finally {
    clearTimeout(timeout);
  }
  if (!response.ok) {
    const err: { error?: unknown; description?: string } = await response.json().catch(() => ({}));
    if (err.error === 'vault_locked' || err.error === 'vault_never_unlocked') throw new VaultLockedError();
    if (err.error === 'identity_mismatch') {
      throw new IdentityMismatchError(getBoundIdentity() || undefined, undefined, err.description);
    }
    if (err.error === 'user_denied') throw new UserDeniedError('The person did not let this app seal things for them.');
    throwVaultRefusal(err, link);
    throw new FlowstaHolochainError(
      err.description || 'The Vault gave no answer about the seal',
      typeof err.error === 'string' ? err.error : 'seal_failed',
      err.description,
    );
  }
  return response.json();
}

/**
 * Ask the person's Vault to seal 32 bytes of your app's: a hash of whatever
 * you want a public date for (a document, a result, a move in a game).
 *
 * The seal goes on the identity's next public record, written once a day.
 * That record is a single root: it says nothing of what was sealed, how
 * many things, or for which app. With `now` the Vault writes the record at
 * once, a few times a day for each app at most: past that, or soon after
 * your last one, the seal waits for the next record.
 *
 * The Vault asks the person once for your app. Ask again with the same
 * bytes to learn where the seal stands: nothing is sealed twice. A seal is
 * bound to your app's registration, so no other app can have the person
 * seal something that reads as yours.
 *
 * @throws {VaultNotFoundError} when no Vault answers
 * @throws {VaultLockedError} when the Vault is locked
 * @throws {UserDeniedError} when the person says no
 * @throws {FlowstaHolochainError} with code `too_many_waiting`, `not_ready`, `timeout`, or the Vault's own
 */
export async function sealWithFlowsta(options: SealWithFlowstaOptions): Promise<FlowstaSealAsked> {
  const hash =
    typeof options.hash === 'string'
      ? options.hash.toLowerCase()
      : Array.from(options.hash, (b) => b.toString(16).padStart(2, '0')).join('');
  if (!/^[0-9a-f]{64}$/.test(hash)) {
    throw new FlowstaHolochainError('Give the 32 bytes to seal, as bytes or 64 hex characters', 'invalid_request');
  }
  // The person may be asked, and a record written now is a network write.
  const data = await askSealRoute(options, 'seal', { hash, now: options.now === true }, 120000);
  const sealed = data?.state === 'sealed';
  return {
    sealed,
    at: Number(data?.at) || 0,
    ...(sealed && data.seal && typeof data.seal === 'object' ? { seal: data.seal } : {}),
  };
}

/**
 * Check a seal, your own or one another person's copy of your app handed
 * over: the Vault follows the proof to the public record and says which
 * identity sealed it and when. The seal names the app and the bytes it is
 * for: compare `app` and `hash` with what you expected before trusting the
 * date. Nothing is asked of the person.
 *
 * @throws {FlowstaHolochainError} with code `invalid_seal` when it does not hold together
 */
export async function checkFlowstaSeal(options: {
  seal: Record<string, unknown>;
  clientId?: string;
  localAgentPubKey?: string;
  ipcUrl?: string;
}): Promise<FlowstaSealChecked> {
  const data = await askSealRoute(options, 'seal-check', { seal: options.seal }, 40000);
  return {
    app: String(data?.app ?? ''),
    hash: String(data?.hash ?? ''),
    sealedBy: (Array.isArray(data?.sealed_by) ? data.sealed_by : [])
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .filter((one: any) => typeof one?.did === 'string' && Number.isFinite(one?.sealed_at))
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .map((one: any) => ({ did: one.did, sealedAt: one.sealed_at })),
  };
}

/**
 * The link that opens Flowsta Vault on its Teams page: on New team, or,
 * with a team's id, on that team's "Add an app" (for someone who runs the
 * team; anyone else sees the team). The link only says where to open.
 */
export function vaultTeamsLink(team?: string): string {
  return team ? `flowsta://teams/v1?team=${encodeURIComponent(team)}` : 'flowsta://teams/v1';
}

/**
 * Open Flowsta Vault on its Teams page, from a page or a webview. Teams
 * are made in the Vault: call this from "Make a team" in your app, or with
 * a team's id from "Add this app to the team". A program that is not a
 * page opens `vaultTeamsLink(team)` with the system's own opener.
 */
export function openVaultTeams(team?: string): void {
  window.location.href = vaultTeamsLink(team);
}

// `startAutoBackup` is defined later in the file with both the v2.3.0 and
// v2.4.0+ signatures via overloads. See the "Generic source-chain backup
// helpers" section near the end of this file.

// ── Sign It: Document Signing ─────────────────────────────────────

/**
 * @deprecated The Vault never emits `signing_dna_not_installed`; this error is
 * never thrown. Kept so existing `catch` branches still compile. Removed in 4.0.
 */
export class SigningDnaNotInstalledError extends FlowstaHolochainError {
  constructor() {
    super(
      'Signing DNA is not installed in the Vault. Update to the latest Flowsta Vault.',
      'signing_dna_not_installed',
    );
    this.name = 'SigningDnaNotInstalledError';
  }
}

/** The Vault refused to publish: only Flowsta pages and LINKED apps may
 *  publish a signature to the Sign It network. Link the app first
 *  (`linkFlowstaIdentity`), or sign without `publish`. _(3.6.0)_ */
export class PublishForbiddenError extends FlowstaHolochainError {
  constructor(description?: string) {
    super(
      description || 'Only a linked app can publish a signature. Link the app in the Vault first.',
      'tier_forbidden',
      description,
    );
    this.name = 'PublishForbiddenError';
  }
}

/** The signing quota for this period is used up (the person's plan, and the
 *  sponsor pool when the app sponsors). _(3.6.0)_ */
export class QuotaExceededError extends FlowstaHolochainError {
  constructor(description?: string) {
    super(description || 'The signing quota for this period is used up.', 'quota_exceeded', description);
    this.name = 'QuotaExceededError';
  }
}

export interface SignDocumentOptions {
  /** Developer client_id from dev.flowsta.com */
  clientId: string;
  /** App display name (shown in the Vault approval dialog) */
  appName: string;
  /** SHA-256 hex string of the file (64 characters) */
  fileHash: string;
  /** Human-readable label shown in the approval dialog (e.g., "Report.pdf") */
  label?: string;
  /** Why this file is being signed */
  intent?: 'authorship' | 'approval' | 'witness' | 'receipt' | 'agreement';
  /** AI generation disclosure */
  aiGeneration?: 'none' | 'assisted' | 'generated';
  /** Content rights manifest */
  contentRights?: {
    license?: string;
    commercialLicensing?: 'not_available' | 'open_to_licensing';
    aiTraining?: 'allowed' | 'allowed_with_attribution' | 'requires_license' | 'not_allowed';
    contactPreference?: 'no_contact' | 'allow_contact_requests';
  };
  /**
   * Publish the signature to the Sign It network from the person's own
   * device, so anyone can verify the file. Default: `true` when this app is
   * bound to an identity (it linked through `linkFlowstaIdentity`), `false`
   * otherwise. The Vault permits publishing only from Flowsta pages and
   * LINKED apps (`PublishForbiddenError`), and every publish draws on the
   * person's signing quota (`QuotaExceededError`). A signature made without
   * publishing is returned to the app but is not on the network and cannot
   * be verified by anyone else. _(3.6.0; before 3.6.0 the SDK never published.)_
   */
  publish?: boolean;
  /** IPC URL override (default: probe 27777-27779 and pick the Vault holding this app's identity) */
  ipcUrl?: string;
  /**
   * The install key this app linked with. Only needed by an app that keeps
   * more than one: it picks which link token the call presents. Default: the
   * key linked or selected last (`selectVaultLink`). _(3.11.0)_
   */
  localAgentPubKey?: string;
}

export interface SignDocumentResult {
  success: boolean;
  fileHash: string;
  /** Base64 Ed25519 signature */
  signature: string;
  /** Holochain agent public key in uhCAk... format */
  agentPubKey: string;
  /** ISO 8601 timestamp */
  signedAt: string;
  /** Action hash of the published record (hex). `null` when the signature
   *  was not published (`publish: false`, or an app that is not linked). */
  actionHash: string | null;
  /** Whether the signature was published to the Sign It network. _(3.6.0)_ */
  published: boolean;
}

/**
 * Sign a document hash via the Flowsta Vault IPC server.
 *
 * The user sees an approval dialog in the Vault showing the app name,
 * file label, and hash. If approved, the Vault signs the hash with the
 * user's Ed25519 device key and, for a linked app (the default), publishes
 * the record to the Sign It network from the person's own device.
 *
 * @example
 * ```typescript
 * import { signDocument } from '@flowsta/holochain';
 *
 * const result = await signDocument({
 *   clientId: 'flowsta_app_abc123...',
 *   appName: 'ArtStudio',
 *   fileHash: 'a7f3b9c1e2d4...', // SHA-256 hex
 *   label: 'Illustration.png',
 *   intent: 'authorship',
 *   aiGeneration: 'none',
 *   contentRights: {
 *     license: 'cc-by',
 *     aiTraining: 'not_allowed',
 *     contactPreference: 'allow_contact_requests',
 *   },
 * });
 *
 * console.log('Signed:', result.signature);
 * console.log('Action hash:', result.actionHash);
 * ```
 *
 * @throws {VaultNotFoundError} Vault is not running
 * @throws {VaultLockedError} Vault is locked
 * @throws {UserDeniedError} User rejected the signing request
 * @throws {PublishForbiddenError} Publishing asked for by an app that is not linked
 * @throws {QuotaExceededError} The signing quota for this period is used up
 * @throws {IdentityMismatchError} The Vault holds a different identity than this app is bound to
 * @throws {LinkTokenError} The Vault no longer accepts this app's link token: link again
 */
export async function signDocument(
  options: SignDocumentOptions,
): Promise<SignDocumentResult> {
  const ipcUrl = await resolveVaultUrl(options.ipcUrl);

  // Running + unlocked + bound-identity assertion (one insertion point).
  await requireUnlockedVault(ipcUrl);

  const boundIdentity = getBoundIdentity();
  const publish = options.publish ?? boundIdentity !== null;
  const link = vaultLinkFor(options.clientId, options.localAgentPubKey);

  // Request document signature
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 70000); // 70s (60s Vault timeout + buffer)

  try {
    const response = await vaultFetch(`${ipcUrl}/sign-document`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        // The Vault refuses this call under a different identity than the
        // one this app is bound to (3.4.0; backups sent it since 3.0.0).
        expected_identity: boundIdentity || undefined,
        // Publish from the person's device (the Vault's `commit`).
        commit: publish,
        file_hash: options.fileHash,
        label: options.label,
        intent: options.intent,
        ai_generation: options.aiGeneration,
        content_rights: options.contentRights
          ? {
              license: options.contentRights.license,
              commercial_licensing: options.contentRights.commercialLicensing,
              ai_training: options.contentRights.aiTraining,
              contact_preference: options.contentRights.contactPreference,
            }
          : undefined,
        app_name: options.appName,
        client_id: options.clientId,
        link_token: link.token,
      }),
    });

    clearTimeout(timeout);

    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      const error = data.error || 'unknown_error';

      if (error === 'vault_locked') throw new VaultLockedError();
      if (error === 'user_denied') throw new UserDeniedError();
      if (error === 'tier_forbidden') throw new PublishForbiddenError(data.description);
      if (error === 'quota_exceeded') throw new QuotaExceededError(data.description);
      if (error === 'identity_mismatch') throw new IdentityMismatchError(getBoundIdentity() || undefined, undefined, data.description);
      throwVaultRefusal(data, link);

      throw new FlowstaHolochainError(
        data.description || `Document signing failed: ${error}`,
        error,
        data.description,
      );
    }

    const data = await response.json();

    return {
      success: true,
      fileHash: data.file_hash,
      signature: data.signature,
      agentPubKey: data.agent_pub_key,
      signedAt: data.signed_at,
      actionHash: data.action_hash || null,
      published: publish && !!data.action_hash,
    };
  } catch (err) {
    clearTimeout(timeout);
    if (err instanceof FlowstaHolochainError) throw err;
    if ((err as Error).name === 'AbortError') {
      throw new FlowstaHolochainError(
        'Document signing timed out. The user may not have responded.',
        'timeout',
      );
    }
    throw new VaultNotFoundError();
  }
}

export interface AuthenticateWithVaultResult {
  /** Ed25519 signature over the challenge (base64). */
  signature: string;
  /** The signer's Holochain agent key (uhCAk…). */
  agentPubKey: string;
  /** The signer's DID (did:flowsta:…). */
  did: string;
  /** The user's email, when `scopes` included `email` and the user allowed
   *  it in the Vault dialog. The Vault also files the grant with Flowsta.
   *  Absent when not requested, not allowed, or the address is unverified.
   *  Vault 1.3.0+. _(3.2.0)_ */
  email?: string;
  /** `true` alongside `email`. _(3.2.0)_ */
  emailVerified?: boolean;
}

export interface AuthenticateWithVaultOptions {
  ipcUrl?: string;
  /** App name shown in the Vault approval dialog. */
  appName?: string;
  /** Human-readable reason shown in the approval dialog. */
  reason?: string;
  /** Your app's client_id from dev.flowsta.com. Required for `scopes`. _(3.2.0)_ */
  clientId?: string;
  /** Scopes to request in the same dialog. Today `email` is the one that
   *  matters: the dialog shows the address that will be shared and the user
   *  decides. Scopes your app is not registered for are ignored. _(3.2.0)_ */
  scopes?: string[];
  /** The install key your app linked with (`localAgentPubKey` of `linkFlowstaIdentity`).
   *  A Vault (1.6.1+) signs silently for a remembered NON-browser origin only when
   *  this matches the link; without it the dialog shows. Browsers need not send it. _(3.9.0)_ */
  localAgentPubKey?: string;
}

/**
 * Sign a Flowsta auth challenge with the local Vault's device key
 * ("Sign in with your Vault"). Browser-safe: plain `fetch`,
 * no dependencies. The user approves in a Vault dialog (~60s).
 *
 * Third-party apps: pass a random nonce your OWN backend issued (any
 * string that does not start with `flowsta-`; the Vault reserves that
 * prefix for Flowsta pages and answers `reserved_prefix` otherwise), then
 * have your backend verify the returned `signature` over the nonce's
 * UTF-8 bytes with the returned `agentPubKey` and issue its own session.
 * Flowsta's own pages pass the string issued by `POST /auth/vault/challenge`
 * and post the result to `POST /auth/vault/token`.
 *
 * ⚠️ Encoding contract (do not "simplify"): the auth-api verifies the
 * signature over the challenge string's UTF-8 bytes, but Vault's
 * `/authenticate` base64-DECODES its `challenge` field before signing.
 * So we base64-encode the challenge's UTF-8 bytes here; Vault decodes
 * back to those exact bytes and signs them. Sending the raw string would
 * make Vault sign the base64-decode of the string (garbage) and the
 * server verification would fail.
 *
 * Browser reach (verified 2026-08): the call targets `http://127.0.0.1`
 * from an HTTPS page. Firefox and Chromium allow it (Chrome 142+ behind a
 * Local Network Access permission prompt; a denial fails like "no Vault").
 * Safari blocks loopback as mixed content, Brave blocks it silently unless
 * the site is on Brave's allowlist, phones have no Vault - use the relay
 * login for those.
 */
export async function authenticateWithVault(
  challenge: string,
  options: AuthenticateWithVaultOptions = {},
): Promise<AuthenticateWithVaultResult> {
  const ipcUrl = await resolveVaultUrl(options.ipcUrl);

  // Status pre-check (fast) so we surface locked/absent/wrong-identity
  // before the long approval call.
  await requireUnlockedVault(ipcUrl);

  // base64(challenge UTF-8 bytes) — see the encoding contract above.
  const challengeBytes = new TextEncoder().encode(challenge);
  let binary = '';
  for (const b of challengeBytes) binary += String.fromCharCode(b);
  const challengeB64 = btoa(binary);

  // `clientId` here may be a companion web client's (`openWebSignedIn`), so
  // the token of the app that linked from this storage is presented.
  const link = vaultLinkFor(options.clientId, options.localAgentPubKey, true);

  const controller = new AbortController();
  // The Vault can hold the request ~55 s for an unlock, then run its 60 s
  // approval dialog - budget past both.
  const timeout = setTimeout(() => controller.abort(), 125000);

  try {
    const response = await vaultFetch(`${ipcUrl}/authenticate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        expected_identity: getBoundIdentity() || undefined,
        app_name: options.appName || 'Sign in with Flowsta',
        challenge: challengeB64,
        reason: options.reason || 'Sign in',
        app_agent_pub_key: options.localAgentPubKey,
        ...(options.clientId ? { client_id: options.clientId, scopes: options.scopes || [] } : {}),
        link_token: link.token,
      }),
    });
    clearTimeout(timeout);

    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      const error = data.error || 'unknown_error';
      if (error === 'vault_locked') throw new VaultLockedError();
      if (error === 'user_denied') throw new UserDeniedError();
      throwVaultRefusal(data, link);
      throw new FlowstaHolochainError(
        data.description || `Vault authentication failed: ${error}`,
        error,
        data.description,
      );
    }

    const data = await response.json();
    if (!data.signature) {
      throw new FlowstaHolochainError('Vault returned no signature', 'no_signature');
    }
    return {
      signature: data.signature,
      agentPubKey: data.agent_pub_key,
      did: data.did,
      ...(data.email ? { email: data.email as string, emailVerified: data.email_verified === true } : {}),
    };
  } catch (err) {
    clearTimeout(timeout);
    if (err instanceof FlowstaHolochainError) throw err;
    if ((err as Error).name === 'AbortError') {
      throw new FlowstaHolochainError(
        'Vault authentication timed out. The user may not have responded.',
        'timeout',
      );
    }
    throw new VaultNotFoundError();
  }
}

/**
 * Check if the Vault has document signing capability (signing DNA installed).
 *
 * @example
 * ```typescript
 * const status = await getSigningStatus();
 * if (status.available) {
 *   // Show "Sign with Flowsta" button
 * }
 * ```
 */
export async function getSigningStatus(
  ipcUrl?: string,
): Promise<{ available: boolean; vaultRunning: boolean; vaultUnlocked: boolean }> {
  ipcUrl = await resolveVaultUrl(ipcUrl);
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000);
    const response = await vaultFetch(`${ipcUrl}/status`, {
      signal: controller.signal,
    });
    clearTimeout(timeout);

    if (!response.ok) {
      return { available: false, vaultRunning: false, vaultUnlocked: false };
    }

    const status = await response.json();
    return {
      available: status.unlocked === true,
      vaultRunning: true,
      vaultUnlocked: status.unlocked === true,
    };
  } catch {
    return { available: false, vaultRunning: false, vaultUnlocked: false };
  }
}

// ── Relay login ─────────────────────────────────────────────────────
//
// For browsers that cannot reach a local Vault over the 127.0.0.1
// loopback: phones (no Vault on the device), Safari (mixed-content
// blocks the loopback) and Brave (silent localhost block). Firefox and
// Chromium CAN reach it - use authenticateWithVault there. The browser
// and the user's desktop Vault meet at the auth-api:
//
//   1. startRelayLogin() -> the API mints a short user code
//   2. show the code (phone: user types it into their desktop Vault;
//      Safari/Brave desktop: openVaultDeepLink() hands it to Vault via
//      flowsta:// — ALWAYS render the typed-code fallback too, deep-link
//      success is not detectable from the page)
//   3. the user approves in Vault; poll() resolves with the session
//

export type RelayStatus = 'pending' | 'claimed' | 'approved' | 'denied' | 'expired';

export interface RelayPollResult {
  status: RelayStatus;
  /** Present exactly once, when status === 'approved'. */
  token?: string;
  user?: any;
}

export interface RelayLoginSession {
  /** Display code for the user, formatted XXXX-XXXX. */
  userCode: string;
  /** Seconds until the code expires (typically 300). */
  expiresIn: number;
  /**
   * Poll the relay once (call every 2-3 seconds). The token is returned
   * exactly once; treat 'expired' after an 'approved' as already-consumed.
   * Sends credentials so the API can set the SSO cookie on approval.
   */
  poll: () => Promise<RelayPollResult>;
}

/**
 * Start a relay login: mint a user code another device's Vault can claim
 * and approve. `clientLabel` is bound into the signed challenge — pass a
 * short label like 'flowsta' (NOT an OAuth client_id; the API caps this
 * field at 64 chars).
 */
export async function startRelayLogin(
  apiUrl: string,
  options: { clientLabel?: string } = {},
): Promise<RelayLoginSession> {
  const base = apiUrl.replace(/\/$/, '');
  const startResponse = await fetch(`${base}/auth/relay/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ client_id: options.clientLabel || 'flowsta' }),
  });
  if (!startResponse.ok) {
    const data = await startResponse.json().catch(() => ({}));
    throw new FlowstaHolochainError(
      data.message || 'Could not start a relay sign-in',
      data.error || 'relay_start_failed',
    );
  }
  const started = await startResponse.json();
  const relayId: string = started.relay_id;

  return {
    userCode: started.user_code,
    expiresIn: started.expires_in,
    poll: async () => {
      const pollResponse = await fetch(`${base}/auth/relay/poll`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ relay_id: relayId }),
      });
      if (!pollResponse.ok) {
        const data = await pollResponse.json().catch(() => ({}));
        throw new FlowstaHolochainError(
          data.message || 'Relay poll failed',
          data.error || 'relay_poll_failed',
        );
      }
      return (await pollResponse.json()) as RelayPollResult;
    },
  };
}

/**
 * Hand a relay code to a locally-installed Vault via the flowsta://
 * deep link (Safari/Brave desktop path). Fire-and-forget: there is NO
 * way to detect whether the link was handled — always show the typed-code
 * fallback alongside ("Vault didn't open? Enter this code in your Vault").
 */
export function openVaultDeepLink(userCode: string): void {
  const code = encodeURIComponent(userCode);
  window.location.href = `flowsta://relay/v1?code=${code}`;
}

// ── Generic source-chain backup helpers (v2.4.0+) ──────────────────
//
// Replaces the per-app `get_export_data` pattern with a generic
// `dumpFullState`-based capture. Each backed-up record carries both a
// human_readable view (decoded entry, for the user's CAL §4.2.1 export)
// AND a raw_record view (signed Holochain record, for restore).
//

/** Minimal subset of @holochain/client AdminWebsocket needed for backup. */
export interface AdminWebsocketLike {
  dumpFullState(req: { cell_id: unknown }): Promise<{
    source_chain_dump: {
      records: Array<{
        signature: unknown;
        action_address: unknown;
        action: { type: string; author: unknown; timestamp: number; [k: string]: unknown };
        entry: { entry_type?: string; entry?: Uint8Array | string } | undefined;
      }>;
      published_ops_count: number;
    };
  }>;
}

/** A single record in a canonical-shape backup. */
export interface BackupRecord {
  /** Entry type name from the DNA (e.g. "Poll", "Vote"). */
  entryType: string;
  /**
   * Action hash as a base64 string — the hash at BACKUP time. A restore
   * re-authors the entry, so the restored copy has a different hash.
   */
  actionHash: string;
  /** Action timestamp in milliseconds since epoch. */
  createdAtMs: number;
  /** Decoded entry as plain JSON. Populated by the caller-supplied decoder. */
  human_readable: unknown;
  /** Signed Holochain record for restore + verification. */
  raw_record: {
    action: unknown;
    action_address: unknown;
    signature: unknown;
    /** Base64-encoded MessagePack bytes of the entry. Undefined when the action has no entry payload. */
    entry_b64: string | undefined;
  };
  /** Role name of the cell this record was authored in. */
  cellRoleName: string;
}

/** Per-entry-type count summary that Vault can render without decrypting. */
export interface BackupSummary {
  /** Counts keyed by entryType. */
  countsByEntryType: Record<string, number>;
  /** Total record count across all entry types. */
  totalRecords: number;
}

/** Canonical backup payload posted to Vault. */
export interface BackupPayload {
  version: 1;
  _readme: string;
  license: 'Cryptographic Autonomy License v1.0 (CAL-1.0)';
  app: {
    name: string;
    client_id: string;
  };
  agent_pub_key: string;
  exported_at_iso: string;
  _summary: BackupSummary;
  cells: Array<{
    role_name: string;
    _readme: string;
    records: BackupRecord[];
  }>;
}

/** Options for `dumpCellStateForBackup`. */
export interface DumpCellStateOptions {
  adminWebsocket: AdminWebsocketLike;
  /** Cell id as a 2-tuple: [dna_hash, agent_pub_key] (uint8arrays per Holochain client convention). */
  cellId: [Uint8Array, Uint8Array];
  /** Filter source-chain records to those authored by this agent. */
  agentPubKey: Uint8Array;
  /** Human-friendly role name written into the payload. */
  roleName: string;
  /**
   * Decoder called once per kept record. Returns the human_readable view.
   * The dev's match-on-entry-type lives here. Errors are caught and the record's
   * human_readable becomes a `{_warning, error}` blob so backup keeps going.
   */
  decodeRecordForExport: (
    entryType: string,
    entryBytesB64: string,
  ) => Promise<unknown>;
}

/** Result of `dumpCellStateForBackup`. */
export interface DumpCellStateResult {
  records: BackupRecord[];
  summary: BackupSummary;
}

/**
 * Convert a Uint8Array agent_pub_key into the standard `uhCAk...` base64 string.
 * Pure helper — no Holochain imports needed.
 */
function agentPubKeyToString(bytes: Uint8Array): string {
  // Holochain agent key encoding: "uhCAk" prefix + base64-of-bytes (last 3 bytes
  // are the location hash). We just use base64 standard, mirroring the conductor.
  if (typeof Buffer !== 'undefined') {
    return 'uhCAk' + Buffer.from(bytes).toString('base64');
  }
  // Browser fallback
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return 'uhCAk' + btoa(s);
}

function uint8ToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Capture this user's source chain on the given cell as a list of
 * `BackupRecord`s ready to embed in a `BackupPayload.cells[]` entry.
 *
 * The user's authored records are filtered by `agentPubKey`. The decoder is
 * called once per kept record to populate the `human_readable` view; decoder
 * errors are caught (record keeps `_warning: "decode_failed"` instead).
 */
export async function dumpCellStateForBackup(
  options: DumpCellStateOptions,
): Promise<DumpCellStateResult> {
  const dump = await options.adminWebsocket.dumpFullState({
    cell_id: options.cellId,
  });

  const records: BackupRecord[] = [];
  const counts: Record<string, number> = {};

  for (const raw of dump.source_chain_dump.records) {
    // Filter to the caller's own authored records.
    const author = raw.action.author;
    if (!(author instanceof Uint8Array)) continue;
    if (!bytesEqual(author, options.agentPubKey)) continue;

    // Pull entry_type + entry bytes (may be undefined — e.g. some action types
    // have no payload, like Delete or some Update variants).
    const entryEnvelope = raw.entry;
    if (!entryEnvelope) continue;
    const entryType = entryEnvelope.entry_type || raw.action.type;
    let entryB64: string;
    if (typeof entryEnvelope.entry === 'string') {
      entryB64 = entryEnvelope.entry;
    } else if (entryEnvelope.entry instanceof Uint8Array) {
      entryB64 = uint8ToBase64(entryEnvelope.entry);
    } else {
      // No entry payload to decode — skip.
      continue;
    }

    // Run the dev's decoder; tolerate failure.
    let human: unknown;
    try {
      human = await options.decodeRecordForExport(entryType, entryB64);
    } catch (e) {
      human = {
        _warning: 'decode_failed',
        error: e instanceof Error ? e.message : String(e),
      };
    }

    const actionAddress = raw.action_address;
    const actionHashStr =
      actionAddress instanceof Uint8Array ? 'uhCkk' + uint8ToBase64(actionAddress) : String(actionAddress);

    records.push({
      entryType,
      actionHash: actionHashStr,
      createdAtMs: typeof raw.action.timestamp === 'number' ? raw.action.timestamp : 0,
      human_readable: human,
      raw_record: {
        action: raw.action,
        action_address: raw.action_address,
        signature: raw.signature,
        entry_b64: entryB64,
      },
      cellRoleName: options.roleName,
    });
    counts[entryType] = (counts[entryType] ?? 0) + 1;
  }

  return {
    records,
    summary: {
      countsByEntryType: counts,
      totalRecords: records.length,
    },
  };
}

/** Options for `restoreFromVault`. */
export interface RestoreFromVaultOptions {
  clientId: string;
  /**
   * Called once per record from the backup. Implementations typically dispatch
   * by entryType to the appropriate zome function via the app's own Tauri
   * command (e.g. `invoke("restore_record", { entryType, entryB64 })`).
   *
   * IMPORTANT: restoring RE-AUTHORS each entry onto the current agent's
   * fresh source chain — every restored entry gets a NEW action hash.
   * `record.actionHash` is the ORIGINAL hash from the backup and will not
   * match the restored entry. If your app keys data by action hash, build
   * a mapping during restore (old hash → the hash your zome call returns).
   */
  dispatcher: (record: BackupRecord) => Promise<void>;
  /** Optional progress callback (current, total). */
  onProgress?: (current: number, total: number) => void;
  /** Vault IPC URL. Default: probe 27777-27779 and pick the Vault holding this app's identity */
  ipcUrl?: string;
  /** Backup label to restore. Default: 'latest'. */
  label?: string;
  /**
   * The install key this app linked with. Only needed by an app that keeps
   * more than one: it picks which link token the call presents. Default: the
   * key linked or selected last (`selectVaultLink`). _(3.11.0)_
   */
  localAgentPubKey?: string;
}

/** Result of `restoreFromVault`. */
export interface RestoreFromVaultResult {
  totalRecords: number;
  succeeded: number;
  failed: Array<{ record: BackupRecord; error: string }>;
}

// Module-level guard to detect overlapping `restoreFromVault` calls.
const _restoresInProgress: Set<string> = new Set();

/**
 * Restore an app's data from its Vault backup by walking the canonical
 * payload and calling `dispatcher` once per record. The dispatcher decides
 * how to re-create each entry (typically a zome call inside a Tauri command).
 *
 * NOTE: restore RE-AUTHORS entries — every restored entry gets a new action
 * hash (see `RestoreFromVaultOptions.dispatcher`).
 *
 * Per-record dispatcher failures are caught; the function continues through
 * the rest of the records and surfaces failures in the returned result.
 * If EVERY record fails, the dispatcher itself is broken and a
 * `DispatcherFailedError` is thrown instead.
 *
 * v3: `{totalRecords: 0}` now means a CONFIRMED absent backup and nothing
 * else. An unreachable Vault throws `VaultNotFoundError`, a locked Vault
 * `VaultLockedError`, a slot under another identity `IdentityMismatchError`,
 * an unreadable slot `FlowstaHolochainError` - all previously collapsed
 * into a silent zero-record "success".
 */
export async function restoreFromVault(
  options: RestoreFromVaultOptions,
): Promise<RestoreFromVaultResult> {
  if (_restoresInProgress.has(options.clientId)) {
    throw new RestoreInProgressError();
  }
  _restoresInProgress.add(options.clientId);

  try {
    const backup = await retrieveFromVault({
      clientId: options.clientId,
      label: options.label,
      ipcUrl: options.ipcUrl,
      localAgentPubKey: options.localAgentPubKey,
    });
    if (!backup) {
      return { totalRecords: 0, succeeded: 0, failed: [] };
    }

    // Canonical-shape: walk cells[].records[].
    const payload = backup.data as Partial<BackupPayload> | undefined;
    const cells = payload?.cells ?? [];
    const allRecords: BackupRecord[] = [];
    for (const cell of cells) {
      for (const r of cell.records ?? []) allRecords.push(r);
    }

    const failed: RestoreFromVaultResult['failed'] = [];
    let succeeded = 0;
    for (let i = 0; i < allRecords.length; i++) {
      const r = allRecords[i];
      try {
        await options.dispatcher(r);
        succeeded++;
      } catch (e) {
        failed.push({
          record: r,
          error: e instanceof Error ? e.message : String(e),
        });
      }
      options.onProgress?.(i + 1, allRecords.length);
    }

    if (allRecords.length > 0 && succeeded === 0) {
      // Every record failed — the dispatcher itself is broken, not the data.
      throw new DispatcherFailedError(
        failed[0].record,
        new Error(`all ${allRecords.length} records failed; first error: ${failed[0].error}`),
      );
    }

    return { totalRecords: allRecords.length, succeeded, failed };
  } finally {
    _restoresInProgress.delete(options.clientId);
  }
}

/** Options for the new (v2.4.0+) signature of `startAutoBackup`. */
export interface FlowstaAutoBackupConfigV2 {
  clientId: string;
  appName: string;
  adminWebsocket: AdminWebsocketLike;
  /** The app's primary cell. */
  cellId: [Uint8Array, Uint8Array];
  cellRoleName: string;
  /**
   * Further cells to include in the same backup (v2.5.0+). Each becomes its
   * own entry in the payload's `cells[]` — restore already handles multi-cell.
   */
  additionalCells?: Array<{
    cellId: [Uint8Array, Uint8Array];
    roleName: string;
  }>;
  /** Filter source-chain records to this agent. */
  agentPubKey: Uint8Array;
  decodeRecordForExport: (
    entryType: string,
    entryBytesB64: string,
  ) => Promise<unknown>;
  /** Backup after each write (debounced). Default: true. */
  triggerOnWrite?: boolean;
  /** Debounce window for write-triggered backups, in seconds. Default: 30. */
  debounceSeconds?: number;
  /** Heartbeat interval, in minutes. 0 disables. Default: 30. */
  heartbeatMinutes?: number;
  /** Backup label. Default: 'latest' (overwrites). */
  label?: string;
  /** Vault IPC URL. Default: probe 27777-27779 and pick the Vault holding this app's identity. */
  ipcUrl?: string;
  /**
   * The install key this app linked with. Only needed by an app that keeps
   * more than one: it picks which link token the call presents. Default: the
   * key linked or selected last (`selectVaultLink`). _(3.11.0)_
   */
  localAgentPubKey?: string;
  /**
   * Never replace a non-empty Vault backup with an empty payload (v2.6.0+).
   * Default: true. When a write is skipped, `onError` receives an
   * `EmptyBackupSkippedError`. Only disable if your app intentionally
   * writes empty canonical payloads.
   */
  protectNonEmpty?: boolean;
  onSuccess?: (result: FlowstaBackupResult) => void;
  onError?: (error: Error) => void;
}

/** Controller returned by the v2 `startAutoBackup` signature. */
export interface AutoBackupController {
  /** Schedule a write-triggered backup. Debounced internally. */
  triggerBackupSoon(): void;
  /** Stop all backup timers. Idempotent. */
  stop(): void;
}

function isAutoBackupConfigV2(
  config: FlowstaAutoBackupConfig | FlowstaAutoBackupConfigV2,
): config is FlowstaAutoBackupConfigV2 {
  return (config as FlowstaAutoBackupConfigV2).adminWebsocket !== undefined;
}

/**
 * Build a canonical `BackupPayload` from the app's cell(s).
 * Exported so apps can serialise to file (debug) without going through Vault.
 */
export async function buildBackupPayload(
  config: FlowstaAutoBackupConfigV2,
): Promise<BackupPayload> {
  const cellSpecs = [
    { cellId: config.cellId, roleName: config.cellRoleName },
    ...(config.additionalCells ?? []),
  ];

  const dumps = [] as Array<{
    roleName: string;
    records: BackupRecord[];
    summary: BackupSummary;
  }>;
  for (const spec of cellSpecs) {
    const result = await dumpCellStateForBackup({
      adminWebsocket: config.adminWebsocket,
      cellId: spec.cellId,
      agentPubKey: config.agentPubKey,
      roleName: spec.roleName,
      decodeRecordForExport: config.decodeRecordForExport,
    });
    dumps.push({ roleName: spec.roleName, records: result.records, summary: result.summary });
  }

  // Aggregate the per-cell summaries so Vault renders one app-level view.
  const countsByEntryType: Record<string, number> = {};
  let totalRecords = 0;
  for (const d of dumps) {
    totalRecords += d.summary.totalRecords;
    for (const [k, v] of Object.entries(d.summary.countsByEntryType)) {
      countsByEntryType[k] = (countsByEntryType[k] || 0) + v;
    }
  }

  return {
    version: 1,
    _readme: `Your ${config.appName} data. Backed up automatically by Flowsta Vault. Encrypted with your device key at rest; only you can read it. Each record below carries a human-readable view of what you authored AND a signed Holochain record for restore.`,
    license: 'Cryptographic Autonomy License v1.0 (CAL-1.0)',
    app: { name: config.appName, client_id: config.clientId },
    agent_pub_key: agentPubKeyToString(config.agentPubKey),
    exported_at_iso: new Date().toISOString(),
    _summary: { countsByEntryType, totalRecords },
    cells: dumps.map((d) => ({
      role_name: d.roleName,
      _readme:
        "Each record below is one thing you did. `human_readable` is the plain-English view of the entry. `raw_record` is the cryptographically signed Holochain record that lets any compatible app verify and restore it.",
      records: d.records,
    })),
  };
}

/**
 * v2.4.0+ overload — schedules write-triggered + heartbeat auto-backups.
 *
 * Returns an `AutoBackupController` with `triggerBackupSoon()` (call this from
 * zome-write success handlers) and `stop()` (call on sign-out / unmount).
 *
 * The original `getData`-based signature still works for backwards compat.
 */
export function startAutoBackup(
  config: FlowstaAutoBackupConfigV2,
): AutoBackupController;
export function startAutoBackup(config: FlowstaAutoBackupConfig): () => void;
export function startAutoBackup(
  config: FlowstaAutoBackupConfig | FlowstaAutoBackupConfigV2,
): AutoBackupController | (() => void) {
  if (!isAutoBackupConfigV2(config)) {
    return startAutoBackupLegacy(config);
  }

  const v2 = config;
  const debounceMs = (v2.debounceSeconds ?? 30) * 1000;
  const heartbeatMs = (v2.heartbeatMinutes ?? 30) * 60 * 1000;
  const triggerOnWrite = v2.triggerOnWrite ?? true;

  let stopped = false;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let lastBackupAt = 0;
  let writesSinceLastBackup = 0;

  const doBackup = async () => {
    if (stopped) return;
    try {
      const status = await getVaultStatus(v2.ipcUrl);
      if (!status.running) return;
      const payload = await buildBackupPayload(v2);
      // protectNonEmpty is enforced inside backupToVault (v3);
      // EmptyBackupSkippedError reaches onError through the catch below.
      const result = await backupToVault(
        {
          clientId: v2.clientId,
          appName: v2.appName,
          label: v2.label,
          ipcUrl: v2.ipcUrl,
          localAgentPubKey: v2.localAgentPubKey,
          protectNonEmpty: v2.protectNonEmpty,
        },
        payload,
      );
      lastBackupAt = Date.now();
      writesSinceLastBackup = 0;
      v2.onSuccess?.(result);
    } catch (err) {
      v2.onError?.(err instanceof Error ? err : new Error(String(err)));
    }
  };

  const controller: AutoBackupController = {
    triggerBackupSoon() {
      if (stopped) return;
      if (!triggerOnWrite) return;
      writesSinceLastBackup++;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(doBackup, debounceMs);
    },
    stop() {
      stopped = true;
      if (debounceTimer) clearTimeout(debounceTimer);
      if (heartbeatTimer) clearInterval(heartbeatTimer);
    },
  };

  if (heartbeatMs > 0) {
    heartbeatTimer = setInterval(() => {
      if (stopped) return;
      // Heartbeat: only run if there's been a write since the last backup,
      // or if no backup has ever happened in this session.
      if (writesSinceLastBackup === 0 && lastBackupAt > 0) return;
      doBackup();
    }, heartbeatMs);
  }

  // Initial backup on startup.
  doBackup();

  return controller;
}

/** Original (v2.3.0) signature, preserved for backwards compatibility. */
function startAutoBackupLegacy(config: FlowstaAutoBackupConfig): () => void {
  const intervalMs = (config.intervalMinutes ?? 60) * 60 * 1000;
  let timer: ReturnType<typeof setInterval> | null = null;
  let stopped = false;

  const doBackup = async () => {
    if (stopped) return;
    try {
      const status = await getVaultStatus(config.ipcUrl);
      if (!status.running) return;
      const data = await config.getData();
      // protectNonEmpty is enforced inside backupToVault (v3).
      const result = await backupToVault(
        {
          clientId: config.clientId,
          appName: config.appName,
          label: config.label,
          ipcUrl: config.ipcUrl,
          localAgentPubKey: config.localAgentPubKey,
          protectNonEmpty: config.protectNonEmpty,
        },
        data,
      );
      config.onSuccess?.(result);
    } catch (err) {
      config.onError?.(err instanceof Error ? err : new Error(String(err)));
    }
  };

  doBackup();
  if (intervalMs > 0) timer = setInterval(doBackup, intervalMs);

  return () => {
    stopped = true;
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };
}

// ── Desktop-to-web hand-off ─────────────────────────────────────────────────

export interface OpenWebSignedInOptions {
  /** The WEB app's client id (dev portal) - the desktop app's declared companion. */
  clientId: string;
  /** One of the web app's registered redirect URIs (exact match). */
  redirectUri: string;
  /** Scopes to grant the web app (default: openid + display_name). */
  scopes?: string[];
  /** The Flowsta auth API (default https://auth-api.flowsta.com). */
  apiUrl?: string;
  /** Vault loopback URL override (tests). */
  ipcUrl?: string;
  /** Shown in the Vault's dialog if its trust setting asks. */
  appName?: string;
  /** Opens the finished URL in the OS browser; a Tauri app passes its opener. Omitted = the URL is only returned. */
  openUrl?: (url: string) => void | Promise<void>;
  /** The install key your app linked with; lets a remembered app's Vault sign silently (see `AuthenticateWithVaultOptions`). */
  localAgentPubKey?: string;
}

export interface OpenWebSignedInResult {
  /** The web app's callback URL with the code, the state and (in the fragment, never sent to a server) the PKCE verifier. */
  url: string;
  /** True when the API wants the person to see the consent page once (a client not yet authorised, not first-party): `url` is then the consent page. */
  consentRequired: boolean;
}

function base64UrlOf(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function pkcePair(): Promise<{ verifier: string; challenge: string }> {
  const raw = new Uint8Array(32);
  crypto.getRandomValues(raw);
  const verifier = base64UrlOf(raw);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  return { verifier, challenge: base64UrlOf(digest) };
}

/**
 * Open the app's WEB app signed in as the identity this (linked) desktop app
 * already holds - without the browser ever reaching the Vault.
 *
 * The four calls are the API's existing web sign-in, made from the desktop
 * app instead of a page: a challenge for the web client; the Vault signs it
 * over loopback (a linked app may sign for its companion web client - silently
 * when its trust setting allows); the API's session token; then the OAuth
 * authorize step as a Bearer, which hands back the web app's callback URL
 * carrying the code. The PKCE verifier and the state ride in the URL FRAGMENT,
 * which never reaches a server or a Referer; the web app's callback page
 * (`@flowsta/login-button` `handleCallback`) adopts them and runs its normal
 * code exchange. One click, one sign-in, no second Vault dialog, no code to type.
 */
export async function openWebSignedIn(options: OpenWebSignedInOptions): Promise<OpenWebSignedInResult> {
  const api = (options.apiUrl || 'https://auth-api.flowsta.com').replace(/\/$/, '');
  const scopes = options.scopes && options.scopes.length ? options.scopes : ['openid', 'display_name'];
  // 1. A challenge for the WEB client.
  const ch = await fetch(`${api}/auth/vault/challenge`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: options.clientId }),
  });
  if (!ch.ok) throw new FlowstaHolochainError(`Flowsta could not start the sign-in (${ch.status})`, 'challenge_failed');
  const { challenge } = (await ch.json()) as { challenge: string };
  if (!challenge) throw new FlowstaHolochainError('Flowsta sent no challenge', 'challenge_failed');
  // 2. The Vault signs it (the linked app's own loopback call).
  const signed = await authenticateWithVault(challenge, {
    ipcUrl: options.ipcUrl,
    appName: options.appName,
    reason: 'Open the web app signed in',
    localAgentPubKey: options.localAgentPubKey,
    clientId: options.clientId,
    scopes,
  });
  // 3. The API's session, from the signature.
  const tok = await fetch(`${api}/auth/vault/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ challenge, agent_pub_key: signed.agentPubKey, signature: signed.signature, did: signed.did }),
  });
  if (!tok.ok) {
    const data = await tok.json().catch(() => ({}));
    throw new FlowstaHolochainError(data.description || `Flowsta refused the sign-in (${data.error || tok.status})`, data.error || 'token_failed', data.description);
  }
  const { token } = (await tok.json()) as { token?: string };
  if (!token) throw new FlowstaHolochainError('Flowsta sent no session', 'token_failed');
  // 4. The OAuth code for the web client, as the signed-in person.
  const { verifier, challenge: codeChallenge } = await pkcePair();
  const stateBytes = new Uint8Array(24);
  crypto.getRandomValues(stateBytes);
  const state = base64UrlOf(stateBytes);
  const q = new URLSearchParams({
    client_id: options.clientId,
    redirect_uri: options.redirectUri,
    response_type: 'code',
    scope: scopes.join(' '),
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  });
  const auth = await fetch(`${api}/oauth/authorize?${q.toString()}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  });
  if (!auth.ok) {
    const data = await auth.json().catch(() => ({}));
    throw new FlowstaHolochainError(data.error_description || `Flowsta could not authorise the web app (${data.error || auth.status})`, data.error || 'authorize_failed');
  }
  const body = (await auth.json()) as { redirect_url?: string };
  const fragment = `#v=${encodeURIComponent(verifier)}&s=${encodeURIComponent(state)}&a=${encodeURIComponent(signed.agentPubKey)}`;
  let url: string;
  let consentRequired = false;
  if (body.redirect_url) {
    url = body.redirect_url + fragment;
  } else {
    // The API wants the consent page once: send the person there through the
    // normal login page, with the same PKCE pair so the callback still works.
    consentRequired = true;
    const login = new URL('https://login.flowsta.com/login');
    for (const [k, v] of q) login.searchParams.set(k, v);
    url = login.toString() + fragment;
  }
  if (options.openUrl) await options.openUrl(url);
  return { url, consentRequired };
}

// ── Keeping a device listed on the rendezvous ───────────────────────
//
// Where a Holochain app's devices meet is the conductor's business - its
// `network:` config names a bootstrap server and a relay - and it is the
// developer's choice: Holochain's public one, your own kitsune2-bootstrap-srv,
// or Flowsta's for a registered app. The SDK supplies identity only.
//
// What this section fixes is in the conductor's networking (kitsune2 0.4.x,
// Holochain 0.6): each agent's signed note is re-sent every 15 min; a refused
// send is retried unchanged on a backoff that reaches 5 min, and the server
// refuses notes older than 3 min. So a device that is awake and cut off for
// more than 3 min across a re-sign is never listed again until the conductor
// restarts - and a request caught by a sleep never times out. Measured and
// written up 2026-10-19 while building multi-device sync into Flowsta's apps.
//
// `keepRegistered` is the gentler cure, the one Flowsta's apps ship: once a
// minute, read the conductor's own fresh notes over the admin port, PUT the
// ones the server lacks, and hand the conductor listed peers it has not
// heard of - against every server you name.

/** One signed agent note as the admin port and a bootstrap server both carry it. */
export interface RendezvousNote {
  /** The network, as the note names it (32-byte DNA hash core, base64url). */
  space: string;
  /** The agent, as the note names it (32-byte key core, base64url). */
  agent: string;
  /** Microseconds since the epoch. */
  createdAt: number;
  tombstone: boolean;
  /** The string as received: what gets PUT and what `addAgentInfo` takes. */
  raw: string;
}

/** Parse a note from the admin port (`agentInfo`) or a server listing. */
export function parseRendezvousNote(raw: string): RendezvousNote | null {
  try {
    const outer = JSON.parse(raw) as { agentInfo?: unknown };
    if (typeof outer.agentInfo !== 'string') return null;
    const inner = JSON.parse(outer.agentInfo) as Record<string, unknown>;
    const created = inner.createdAt;
    const createdAt = typeof created === 'string' ? Number(created) : typeof created === 'number' ? created : NaN;
    if (typeof inner.agent !== 'string' || typeof inner.space !== 'string' || !Number.isFinite(createdAt)) return null;
    return { space: inner.space, agent: inner.agent, createdAt, tombstone: inner.isTombstone === true, raw };
  } catch {
    return null;
  }
}

/** The 32-byte core of a 39-byte holo hash, encoded the way a note names its agent and space. */
export function rendezvousIdCore(hash: Uint8Array): string {
  return base64UrlOf(hash.length === 39 ? hash.slice(3, 35) : hash);
}

/** A healthy conductor sends a note within a second of signing it; after this long unlisted, it has not. */
const REGISTER_MIN_AGE_US = 45_000_000;
/** The server refuses anything older than 3 min. */
const REGISTER_MAX_AGE_US = 170_000_000;
/** A note lives this long; what we registered longer ago can be forgotten. */
const NOTE_LIFETIME_US = 1_200_000_000;
/**
 * kitsune2-bootstrap-srv keeps at most this many notes per network and evicts
 * one when a new one arrives. In a network with more agents than this, a note
 * missing from the listing says nothing about the conductor: it may simply
 * have been evicted. Registering is still right - once per note, as the
 * conductor itself would - but it is no sign of a stall.
 */
export const RENDEZVOUS_LISTING_CAP = 32;

/**
 * Our own notes the server should have and does not: fresh enough to be
 * accepted, old enough that the conductor has had its chance, and newer
 * than whatever the server lists for that agent.
 */
export function notesToRegister(own: RendezvousNote[], listed: RendezvousNote[], nowUs: number): RendezvousNote[] {
  return own.filter((n) => {
    if (n.tombstone) return false;
    const age = nowUs - n.createdAt;
    if (age < REGISTER_MIN_AGE_US || age > REGISTER_MAX_AGE_US) return false;
    return !listed.some((l) => l.space === n.space && l.agent === n.agent && l.createdAt >= n.createdAt);
  });
}

/** Listed notes of other agents the conductor lacks, or holds an older copy of - newest per agent. */
export function notesToFeed(listed: RendezvousNote[], ownAgents: Set<string>, known: RendezvousNote[]): RendezvousNote[] {
  const newest = new Map<string, RendezvousNote>();
  for (const l of listed) {
    if (ownAgents.has(l.agent)) continue;
    if (known.some((k) => k.space === l.space && k.agent === l.agent && k.createdAt >= l.createdAt)) continue;
    const key = `${l.space}/${l.agent}`;
    const have = newest.get(key);
    if (!have || have.createdAt < l.createdAt) newest.set(key, l);
  }
  return [...newest.values()];
}

/** A bootstrap server the keeper talks to. */
export interface RendezvousServer {
  /** `https://bootstrap.example.com` (no path). */
  url: string;
  /**
   * The conductor config's `base64_auth_material_bootstrap` for a sign-in
   * gated server (Flowsta's); omit for an open one (a community node).
   */
  authMaterialBase64?: string;
}

/** The subset of `@holochain/client`'s `AdminWebsocket` the keeper uses (0.20+ shapes). */
export interface AdminWebsocketForRendezvous {
  listApps(args: { status_filter?: unknown } | null): Promise<
    Array<{ cell_info: Record<string, Array<{ type?: string; value?: { cell_id?: [Uint8Array, Uint8Array] } }>> }>
  >;
  agentInfo(args: { dna_hashes: null }): Promise<string[]>;
  addAgentInfo(args: { agent_infos: string[] }): Promise<unknown>;
}

/** What one round did. */
export interface RendezvousRound {
  /** Our notes we registered ourselves in a network whose listing we could trust. */
  registered: number;
  /** Our notes we registered in a network whose listing was full (the cap): needed or not, no one can tell. */
  registeredBlind: number;
  /** Other devices' notes we handed the conductor. */
  fed: number;
  /** Servers that answered. */
  reached: number;
  /** Our fresh notes a server already had: the conductor is doing its job. */
  conductorRegistered: number;
  /** Our notes we registered on a server the conductor was not configured with (an open fallback): extra reach, never a stall. */
  registeredElsewhere: number;
}

/**
 * Is `url` the server the conductor itself registers with? The one in its
 * config's `network.bootstrap_url`; unknown = the first server in the list.
 * Only that server's listing can show a stalled registration: the conductor
 * never registers on the others.
 */
export function isConductorsRendezvous(url: string, index: number, conductorServer?: string): boolean {
  const norm = (u: string) => u.replace(/\/+$/, '');
  return conductorServer ? norm(url) === norm(conductorServer) : index === 0;
}

export interface KeepRegisteredConfig {
  adminWebsocket: AdminWebsocketForRendezvous;
  servers: RendezvousServer[];
  /**
   * The server the conductor was configured with (its config's
   * `network.bootstrap_url`), when it is not the first in `servers` - say
   * the first was down at launch and the conductor started on a fallback.
   * Registering on the other servers is extra reach; only this one's
   * listing can show the conductor's own registration stalled.
   */
  conductorServer?: string;
  /** Milliseconds between rounds (default 60 000); `0` = no timer, call `runOnce` yourself. */
  intervalMs?: number;
  /** Delay before the first round (default 70 000: the conductor's own first send has had its chance). */
  firstDelayMs?: number;
  /** Where one-line notices go (default: nowhere). */
  log?: (line: string) => void;
  /** For tests: the fetch to use and the clock, in microseconds. */
  fetch?: typeof fetch;
  nowUs?: () => number;
}

export interface KeepRegisteredController {
  /** One round now: list, register, feed. */
  runOnce(): Promise<RendezvousRound>;
  /** Stop the timer. */
  stop(): void;
}

/**
 * Keep this device's agents listed on the rendezvous and hand the conductor
 * the peers it has not heard of, when the conductor's own registration has
 * stalled (see the section comment). Start it once the conductor is up:
 *
 * ```ts
 * const keeper = keepRegistered({
 *   adminWebsocket,
 *   servers: [{ url: 'https://bootstrap.example.com' }],
 *   log: (line) => console.info(line),
 * });
 * // on shutdown: keeper.stop()
 * ```
 *
 * Notices are written only when the picture changes: the first time it had
 * to step in, when the conductor registers again, when no server answers.
 */
export function keepRegistered(config: KeepRegisteredConfig): KeepRegisteredController {
  const doFetch = config.fetch ?? fetch;
  const nowUs = config.nowUs ?? (() => Date.now() * 1000);
  const log = config.log ?? (() => {});
  const tokens = new Map<string, string>();
  /** Notes we have registered, as `space/agent/createdAt`: each note once, as the conductor itself sends it. */
  const registeredNotes = new Map<string, number>();
  let stalledSinceMs: number | null = null;
  const toldElsewhere = new Set<string>();
  let everyServerDark = false;

  const authenticate = async (server: RendezvousServer): Promise<void> => {
    if (!server.authMaterialBase64) return;
    const bin = atob(server.authMaterialBase64.trim());
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    const r = await doFetch(`${server.url.replace(/\/+$/, '')}/authenticate`, { method: 'PUT', body: bytes });
    if (!r.ok) throw new Error(`authenticate: HTTP ${r.status}`);
    const body = await r.text();
    let token: string | undefined;
    try {
      token = (JSON.parse(body) as { authToken?: string }).authToken;
    } catch {
      token = body.trim() || undefined;
    }
    if (!token) throw new Error('authenticate: no token in the answer');
    tokens.set(server.url, token);
  };

  const send = async (server: RendezvousServer, path: string, init: RequestInit): Promise<Response> => {
    const base = server.url.replace(/\/+$/, '');
    if (server.authMaterialBase64 && !tokens.has(server.url)) await authenticate(server);
    const withAuth = (): RequestInit => {
      const token = tokens.get(server.url);
      return token ? { ...init, headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${token}` } } : init;
    };
    let r = await doFetch(`${base}${path}`, withAuth());
    if (r.status === 401 && server.authMaterialBase64) {
      tokens.delete(server.url);
      await authenticate(server);
      r = await doFetch(`${base}${path}`, withAuth());
    }
    return r;
  };

  const list = async (server: RendezvousServer, space: string): Promise<RendezvousNote[]> => {
    const r = await send(server, `/bootstrap/${space}`, { method: 'GET' });
    if (!r.ok) throw new Error(`list: HTTP ${r.status}`);
    const items = (await r.json()) as unknown[];
    return items
      .map((v) => parseRendezvousNote(typeof v === 'string' ? v : JSON.stringify(v)))
      .filter((n): n is RendezvousNote => n !== null);
  };

  const runOnce = async (): Promise<RendezvousRound> => {
    const admin = config.adminWebsocket;
    const apps = await admin.listApps({ status_filter: 'enabled' });
    const ownAgents = new Set<string>();
    const spaces = new Set<string>();
    for (const app of apps) {
      for (const cells of Object.values(app.cell_info)) {
        for (const cell of cells) {
          const id = cell.value?.cell_id;
          if (!id) continue;
          spaces.add(rendezvousIdCore(id[0]));
          ownAgents.add(rendezvousIdCore(id[1]));
        }
      }
    }
    const round: RendezvousRound = { registered: 0, registeredBlind: 0, fed: 0, reached: 0, conductorRegistered: 0, registeredElsewhere: 0 };
    if (spaces.size === 0) return round;
    const notes = (await admin.agentInfo({ dna_hashes: null }))
      .map(parseRendezvousNote)
      .filter((n): n is RendezvousNote => n !== null);
    const own = notes.filter((n) => ownAgents.has(n.agent));
    const known = notes.filter((n) => !ownAgents.has(n.agent));
    const now = nowUs();
    for (const [key, createdAt] of registeredNotes) if (now - createdAt >= NOTE_LIFETIME_US) registeredNotes.delete(key);
    const listings: RendezvousNote[] = [];
    const reached = new Set<string>();
    const registeredOn = new Set<string>();
    const registeredElsewhereOn = new Set<string>();
    for (const space of spaces) {
      const ownHere = own.filter((n) => n.space === space);
      for (const [index, server] of config.servers.entries()) {
        const conductors = isConductorsRendezvous(server.url, index, config.conductorServer);
        let listed: RendezvousNote[];
        try {
          listed = await list(server, space);
        } catch {
          continue;
        }
        const serverName = server.url.replace(/\/+$/, '');
        reached.add(serverName);
        if (conductors) {
          round.conductorRegistered += ownHere.filter(
            (n) => now - n.createdAt <= REGISTER_MAX_AGE_US && listed.some((l) => l.agent === n.agent && l.createdAt >= n.createdAt),
          ).length;
        }
        const full = listed.length >= RENDEZVOUS_LISTING_CAP;
        for (const note of notesToRegister(ownHere, listed, now)) {
          const key = `${note.space}/${note.agent}/${note.createdAt}`;
          if (registeredNotes.has(key)) continue;
          registeredNotes.set(key, note.createdAt);
          try {
            const r = await send(server, `/bootstrap/${note.space}/${note.agent}`, { method: 'PUT', body: note.raw });
            if (r.ok && !conductors) {
              round.registeredElsewhere++;
              registeredElsewhereOn.add(serverName);
            } else if (r.ok && full) {
              round.registeredBlind++;
            } else if (r.ok) {
              round.registered++;
              registeredOn.add(serverName);
            } else {
              log(`[rendezvous] could not register an agent on ${serverName}: HTTP ${r.status}`);
            }
          } catch (e) {
            log(`[rendezvous] could not register an agent on ${serverName}: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
        listings.push(...listed);
      }
    }
    round.reached = reached.size;
    const feed = notesToFeed(listings, ownAgents, known);
    if (feed.length > 0) {
      await admin.addAgentInfo({ agent_infos: feed.map((n) => n.raw) });
      round.fed = feed.length;
    }

    if (round.reached === 0) {
      if (!everyServerDark) {
        log(`[rendezvous] no rendezvous answered (${config.servers.length} tried) - the other devices cannot find this one until one does`);
        everyServerDark = true;
      }
      return round;
    }
    if (everyServerDark) {
      log('[rendezvous] a rendezvous answers again');
      everyServerDark = false;
    }
    if (round.registered > 0) {
      const on = [...registeredOn].sort().join(', ');
      if (stalledSinceMs === null) {
        stalledSinceMs = Date.now();
        log(`[rendezvous] registered ${round.registered} agent note(s) on ${on} ourselves - the conductor's own registration did not reach the server`);
      } else {
        log(`[rendezvous] registered ${round.registered} note(s) ourselves (${Math.round((Date.now() - stalledSinceMs) / 60000)} min since the conductor last managed)`);
      }
    } else if (round.conductorRegistered > 0 && stalledSinceMs !== null) {
      log(`[rendezvous] the conductor is registering again (we covered ${Math.round((Date.now() - stalledSinceMs) / 60000)} min)`);
      stalledSinceMs = null;
    }
    if (round.fed > 0) log(`[rendezvous] handed the conductor ${round.fed} note(s) of other devices it had not heard of`);
    for (const name of registeredElsewhereOn) {
      if (toldElsewhere.has(name)) continue;
      toldElsewhere.add(name);
      log(`[rendezvous] this device is listed on ${name} too, so other devices find it if the conductor's own rendezvous goes dark`);
    }
    return round;
  };

  const intervalMs = config.intervalMs ?? 60_000;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  const tick = async (): Promise<void> => {
    if (stopped) return;
    try {
      await runOnce();
    } catch {
      // The conductor may be restarting; the next round tries again.
    }
    if (!stopped && intervalMs > 0) timer = setTimeout(tick, intervalMs);
  };
  if (intervalMs > 0) timer = setTimeout(tick, config.firstDelayMs ?? 70_000);
  return {
    runOnce,
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}
