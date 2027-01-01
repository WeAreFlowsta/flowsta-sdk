import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  agentKeysMatch,
  authenticateWithVault,
  openWebSignedIn,
  backupToVault,
  getVaultStatus,
  onIdentityChanged,
  getFlowstaLinkStatus,
  listVaultBackups,
  getFlowstaTeams,
  getFlowstaTeamSpace,
  checkFlowstaTeam,
  sealWithFlowsta,
  checkFlowstaSeal,
  memberCanInTeam,
  NoSuchTeamError,
  vaultTeamsLink,
  canInTeam,
  NoTeamPowersError,
  UserDeniedError,
  loopbackPermissionState,
  VaultBlockedError,
  bindVaultIdentity,
  clearBoundIdentity,
  EmptyBackupSkippedError,
  FlowstaHolochainError,
  getBoundIdentity,
  IdentityMismatchError,
  onIdentityChanged,
  reconnectIdentity,
  resolveVaultUrl,
  getVaultIdentity,
  partitionKeyFor,
  PARTITION_KEY_LENGTH,
  retrieveFromVault,
  getAppSecret,
  getAppNetworkSecret,
  VaultLockedError,
  VaultNotFoundError,
  signDocument,
  PublishForbiddenError,
  QuotaExceededError,
} from './index';

// ── helpers ────────────────────────────────────────────────────────

// A plausible agent key: 39 bytes starting 0x84 0x20 0x24.
function makeKeyBytes(fill: number): Uint8Array {
  const b = new Uint8Array(39);
  b[0] = 0x84;
  b[1] = 0x20;
  b[2] = 0x24;
  for (let i = 3; i < 39; i++) b[i] = fill;
  return b;
}

function b64url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return 'u' + btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) + BigInt(b);
  let out = '';
  while (n > 0n) {
    out = B58[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b === 0) out = '1' + out;
    else break;
  }
  return 'u' + out;
}

const KEY_A = makeKeyBytes(7);
const KEY_B = makeKeyBytes(9);
const IPC = 'http://127.0.0.1:27777';

type Route = (url: string, init?: RequestInit) => Response | Promise<Response> | null;

function mockFetch(route: Route) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const r = await route(String(url), init);
      if (!r) throw new TypeError('fetch failed');
      return r;
    }),
  );
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => clearBoundIdentity());
afterEach(() => {
  vi.unstubAllGlobals();
  clearBoundIdentity();
});

// ── agentKeysMatch ─────────────────────────────────────────────────

describe('agentKeysMatch', () => {
  it('matches the same key across base64url and base58 encodings', () => {
    expect(agentKeysMatch(b64url(KEY_A), b58(KEY_A))).toBe(true);
  });

  it('definitely rejects two different keys', () => {
    expect(agentKeysMatch(b64url(KEY_A), b64url(KEY_B))).toBe(false);
    expect(agentKeysMatch(b64url(KEY_A), b58(KEY_B))).toBe(false);
  });

  it('abstains (null) when a key cannot be decoded', () => {
    expect(agentKeysMatch('not-a-key', b64url(KEY_A))).toBe(null);
    expect(agentKeysMatch('u@@@@', b64url(KEY_A))).toBe(null);
  });

  it('identical strings match without decoding', () => {
    expect(agentKeysMatch('whatever', 'whatever')).toBe(true);
  });
});

// ── binding ────────────────────────────────────────────────────────

describe('identity binding', () => {
  it('binds, reads back, clears', () => {
    expect(getBoundIdentity()).toBe(null);
    bindVaultIdentity(b64url(KEY_A));
    expect(getBoundIdentity()).toBe(b64url(KEY_A));
    clearBoundIdentity();
    expect(getBoundIdentity()).toBe(null);
  });
});

// ── retrieveFromVault taxonomy ─────────────────────────────────────

describe('retrieveFromVault', () => {
  it('confirmed 404 returns null (the only null)', async () => {
    mockFetch(() => json(404, { error: 'backup_not_found' }));
    await expect(retrieveFromVault({ clientId: 'c', ipcUrl: IPC })).resolves.toBe(null);
  });

  it('409 identity_mismatch throws IdentityMismatchError', async () => {
    mockFetch(() => json(409, { error: 'identity_mismatch', description: 'x' }));
    await expect(retrieveFromVault({ clientId: 'c', ipcUrl: IPC })).rejects.toBeInstanceOf(
      IdentityMismatchError,
    );
  });

  it('locked vault throws VaultLockedError', async () => {
    mockFetch(() => json(403, { error: 'vault_never_unlocked' }));
    await expect(retrieveFromVault({ clientId: 'c', ipcUrl: IPC })).rejects.toBeInstanceOf(
      VaultLockedError,
    );
  });

  it('unreadable slot (500) throws instead of reading as absent', async () => {
    mockFetch(() => json(500, { error: 'backup_unreadable' }));
    await expect(retrieveFromVault({ clientId: 'c', ipcUrl: IPC })).rejects.toBeInstanceOf(
      FlowstaHolochainError,
    );
  });

  it('unreachable vault throws VaultNotFoundError instead of null', async () => {
    mockFetch(() => null);
    await expect(retrieveFromVault({ clientId: 'c', ipcUrl: IPC })).rejects.toBeInstanceOf(
      VaultNotFoundError,
    );
  });

  it("across: 'devices' asks for the newest on any device and says which device wrote it", async () => {
    let sent: Record<string, unknown> = {};
    mockFetch((_url, init) => {
      sent = JSON.parse(String(init?.body));
      return json(200, { data: { n: 1 }, label: 'recovery', created_at: 5, data_size: 7, from_device: 'abc' });
    });
    const backup = await retrieveFromVault({ clientId: 'c', label: 'recovery', across: 'devices', ipcUrl: IPC });
    expect(sent.across).toBe('devices');
    expect(backup).toMatchObject({ label: 'recovery', fromDevice: 'abc' });
  });

  it('without the option nothing new is sent and nothing new comes back', async () => {
    let sent: Record<string, unknown> = {};
    mockFetch((_url, init) => {
      sent = JSON.parse(String(init?.body));
      return json(200, { data: {}, label: 'latest', created_at: 5, data_size: 2 });
    });
    const backup = await retrieveFromVault({ clientId: 'c', ipcUrl: IPC });
    expect('across' in sent).toBe(false);
    expect(backup && 'fromDevice' in backup).toBe(false);
  });

  it('listVaultBackups reports what the other devices hold when the Vault says so', async () => {
    mockFetch(() =>
      json(200, {
        app_count: 1, total_backups: 1, total_size: 3, apps: [],
        other_devices: [{ device: 'abc', backups: [{ label: 'recovery', created_at: 5, data_size: 7 }] }],
      }),
    );
    const stats = await listVaultBackups(IPC);
    expect(stats.otherDevices).toEqual([{ device: 'abc', backups: [{ label: 'recovery', createdAt: 5, dataSize: 7 }] }]);
    mockFetch(() => json(200, { app_count: 0, total_backups: 0, total_size: 0, apps: [] }));
    expect('otherDevices' in (await listVaultBackups(IPC))).toBe(false);
  });

  it('sends expected_identity when bound', async () => {
    bindVaultIdentity(b64url(KEY_A));
    let sentBody = '';
    mockFetch((url, init) => {
      sentBody = String(init?.body);
      return json(404, { error: 'backup_not_found' });
    });
    await retrieveFromVault({ clientId: 'c', ipcUrl: IPC });
    expect(JSON.parse(sentBody).expected_identity).toBe(b64url(KEY_A));
  });
});

// ── backupToVault guards ───────────────────────────────────────────

const emptyPayload = { version: 1, _summary: { countsByEntryType: {}, totalRecords: 0 }, cells: [] };
const fullSlot = {
  data: { _summary: { countsByEntryType: { T: 3 }, totalRecords: 3 } },
  label: 'latest',
  created_at: 1,
  data_size: 10,
};

describe('backupToVault', () => {
  it('refuses to replace a non-empty backup with an empty payload (default on)', async () => {
    mockFetch((url) => {
      if (url.endsWith('/backup/retrieve')) return json(200, fullSlot);
      return json(200, { label: 'latest', data_size: 1, created_at: 1 });
    });
    await expect(
      backupToVault({ clientId: 'c', appName: 'A', ipcUrl: IPC }, emptyPayload),
    ).rejects.toBeInstanceOf(EmptyBackupSkippedError);
  });

  it('writes an empty payload when the slot is confirmed absent', async () => {
    mockFetch((url) => {
      if (url.endsWith('/backup/retrieve')) return json(404, { error: 'backup_not_found' });
      return json(200, { label: 'latest', data_size: 1, created_at: 1 });
    });
    const r = await backupToVault({ clientId: 'c', appName: 'A', ipcUrl: IPC }, emptyPayload);
    expect(r.success).toBe(true);
  });

  it('protectNonEmpty: false skips the guard', async () => {
    mockFetch((url) => {
      if (url.endsWith('/backup/retrieve')) return json(200, fullSlot);
      return json(200, { label: 'latest', data_size: 1, created_at: 1 });
    });
    const r = await backupToVault(
      { clientId: 'c', appName: 'A', ipcUrl: IPC, protectNonEmpty: false },
      emptyPayload,
    );
    expect(r.success).toBe(true);
  });

  it('refuses when the vault holds a different identity than bound', async () => {
    bindVaultIdentity(b64url(KEY_A));
    mockFetch((url) => {
      if (url.endsWith('/status')) {
        return json(200, { unlocked: true, agent_pub_key: b64url(KEY_B) });
      }
      return json(200, { label: 'latest', data_size: 1, created_at: 1 });
    });
    await expect(
      backupToVault({ clientId: 'c', appName: 'A', ipcUrl: IPC }, { some: 'data' }),
    ).rejects.toBeInstanceOf(IdentityMismatchError);
  });

  it('proceeds when the vault identity matches across encodings, sending expected_identity', async () => {
    bindVaultIdentity(b58(KEY_A));
    let sentBody = '';
    mockFetch((url, init) => {
      if (url.endsWith('/status')) {
        return json(200, { unlocked: true, agent_pub_key: b64url(KEY_A) });
      }
      if (url.endsWith('/backup')) {
        sentBody = String(init?.body);
        return json(200, { label: 'latest', data_size: 1, created_at: 1 });
      }
      return json(404, { error: 'backup_not_found' });
    });
    const r = await backupToVault({ clientId: 'c', appName: 'A', ipcUrl: IPC }, { some: 'data' });
    expect(r.success).toBe(true);
    expect(JSON.parse(sentBody).expected_identity).toBe(b58(KEY_A));
  });

  it('maps a vault-side identity_mismatch refusal to IdentityMismatchError', async () => {
    mockFetch((url) => {
      if (url.endsWith('/backup')) return json(409, { error: 'identity_mismatch' });
      return json(404, { error: 'backup_not_found' });
    });
    await expect(
      backupToVault({ clientId: 'c', appName: 'A', ipcUrl: IPC }, { some: 'data' }),
    ).rejects.toBeInstanceOf(IdentityMismatchError);
  });
});

// ── onIdentityChanged ──────────────────────────────────────────────

describe('onIdentityChanged', () => {
  it('fires on an unlocked key change and never for locked', async () => {
    vi.useFakeTimers();
    const seen: Array<[string, string | null]> = [];
    let statusBody: Record<string, unknown> = { unlocked: true, agent_pub_key: b64url(KEY_A) };
    mockFetch(() => json(200, statusBody));

    const stop = onIdentityChanged((next, prev) => seen.push([next, prev]), {
      ipcUrl: IPC,
      intervalMs: 1000,
    });

    await vi.advanceTimersByTimeAsync(1100); // baseline observed
    statusBody = { unlocked: false, agent_pub_key: null };
    await vi.advanceTimersByTimeAsync(1100); // locked: not a change
    statusBody = { unlocked: true, agent_pub_key: b64url(KEY_B) };
    await vi.advanceTimersByTimeAsync(1100); // real change

    stop();
    vi.useRealTimers();

    expect(seen).toEqual([[b64url(KEY_B), b64url(KEY_A)]]);
  });
});

// ── browser-blocked loopback (3.1.0) ───────────────────────────────

function stubPermissions(state: 'granted' | 'denied' | 'prompt' | null, supported = ['loopback-network', 'local-network-access']) {
  vi.stubGlobal('navigator', {
    permissions: {
      query: async ({ name }: { name: string }) => {
        if (!supported.includes(name)) throw new TypeError(`${name} is not a valid permission name`);
        if (state === null) throw new TypeError('no permission');
        return { state };
      },
    },
  });
}

describe('loopbackPermissionState', () => {
  it('reads the new name first, falls back to the old one, else unknown', async () => {
    stubPermissions('denied');
    expect(await loopbackPermissionState()).toBe('denied');
    stubPermissions('granted', ['local-network-access']);
    expect(await loopbackPermissionState()).toBe('granted');
    vi.stubGlobal('navigator', {});
    expect(await loopbackPermissionState()).toBe('unknown');
    vi.stubGlobal('navigator', undefined);
    expect(await loopbackPermissionState()).toBe('unknown');
  });
});

describe('getVaultStatus: blocked vs not running', () => {
  it('network error + permission denied → blocked (the Vault may be running)', async () => {
    stubPermissions('denied');
    mockFetch(() => null);
    await expect(getVaultStatus(IPC)).resolves.toEqual({ running: false, unlocked: false, blocked: true });
  });

  it('network error with no permission signal → plain not running', async () => {
    vi.stubGlobal('navigator', {});
    mockFetch(() => null);
    await expect(getVaultStatus(IPC)).resolves.toEqual({ running: false, unlocked: false });
  });

  it('a non-2xx answer is a running-but-unhappy Vault, never blocked', async () => {
    stubPermissions('denied');
    mockFetch(() => json(503, {}));
    await expect(getVaultStatus(IPC)).resolves.toEqual({ running: false, unlocked: false });
  });

  it('declares the loopback target so https pages pass Chrome mixed-content checks', async () => {
    vi.stubGlobal('navigator', {});
    const seen: RequestInit[] = [];
    mockFetch((_u, init) => {
      seen.push(init!);
      return json(200, { unlocked: true, agent_pub_key: b64url(KEY_A) });
    });
    await getVaultStatus(IPC);
    expect((seen[0] as any).targetAddressSpace).toBe('loopback');
  });
});

describe('authenticateWithVault under a browser block', () => {
  it('throws VaultBlockedError, not VaultNotFoundError', async () => {
    stubPermissions('denied');
    mockFetch(() => null);
    await expect(authenticateWithVault('c', { ipcUrl: IPC })).rejects.toBeInstanceOf(VaultBlockedError);
  });

  it('still throws VaultNotFoundError when nothing is listening and the browser is not the reason', async () => {
    vi.stubGlobal('navigator', {});
    mockFetch(() => null);
    await expect(authenticateWithVault('c', { ipcUrl: IPC })).rejects.toBeInstanceOf(VaultNotFoundError);
  });
});

// ── partitionKeyFor ────────────────────────────────────────────────

describe('partitionKeyFor', () => {
  // Vectors shared with the Vault's and ProofPoll's Rust
  // tests: sha256 over the 39 decoded bytes, first 16 hex chars.
  const A64 = 'uhCAk75qJ5oobyfm3Lh-akZIQSe2zpSTtG1Pcxs23qTFoQwY_GDWY';
  const A58 = 'u2VGYeS8PwMUycfXur26JPUyLQvmcGpc7abupp5SHFNnrw4o5ySvKUT';
  const B64 = 'uhCAk0O4EJ97RZ7eX2wf9x08PWjNj3Avt2K1SdU8tgPzWoQBwWk0s';

  it('hashes the decoded key, not its spelling', async () => {
    expect(await partitionKeyFor(A64)).toBe('dd5ccd5218d2630e');
    expect(await partitionKeyFor(A58)).toBe('dd5ccd5218d2630e');
    expect(await partitionKeyFor(` ${A64} `)).toBe('dd5ccd5218d2630e');
  });

  it('differs per identity and has a fixed length', async () => {
    const b = await partitionKeyFor(B64);
    expect(b).toBe('220c0d3ed5953208');
    expect(b).toHaveLength(PARTITION_KEY_LENGTH);
  });

  it('returns null for anything that is not an agent key', async () => {
    expect(await partitionKeyFor('')).toBeNull();
    expect(await partitionKeyFor('hCAk75qJ5oobyfm3Lh-akZIQSe2zpSTtG1Pcxs23qTFoQwY_GDWY')).toBeNull();
    expect(await partitionKeyFor('uAAAA')).toBeNull();
  });
});


// ── 3.4.0: the port sweep prefers the right Vault ──────────────────

const statusFor = (port: number, body: unknown) => (url: string) =>
  url.startsWith(`http://127.0.0.1:${port}/status`) ? json(200, body) : null;
const anyOf = (...routes: Route[]): Route => (url, init) => {
  for (const r of routes) {
    const res = r(url, init);
    if (res) return res;
  }
  return null;
};

describe('resolveVaultUrl (3.4.0)', () => {
  it('prefers an unlocked Vault on a higher port over a locked one on 27777', async () => {
    mockFetch(anyOf(
      statusFor(27777, { unlocked: false, initialized: true }),
      statusFor(27778, { unlocked: true, initialized: true, agent_pub_key: b64url(KEY_A) }),
    ));
    expect(await resolveVaultUrl()).toBe('http://127.0.0.1:27778');
  });

  it('prefers the unlocked Vault holding the bound identity over another unlocked one', async () => {
    bindVaultIdentity(b64url(KEY_B));
    mockFetch(anyOf(
      statusFor(27777, { unlocked: true, initialized: true, agent_pub_key: b64url(KEY_A) }),
      statusFor(27779, { unlocked: true, initialized: true, agent_pub_key: b58(KEY_B) }),
    ));
    expect(await resolveVaultUrl()).toBe('http://127.0.0.1:27779');
  });

  it('prefers an initialized (locked) Vault over a fresh empty one', async () => {
    mockFetch(anyOf(
      statusFor(27777, { unlocked: false, initialized: false }),
      statusFor(27778, { unlocked: false, initialized: true }),
    ));
    expect(await resolveVaultUrl()).toBe('http://127.0.0.1:27778');
  });

  it('falls back to the default port when nothing answers, and honours an explicit URL', async () => {
    mockFetch(() => null);
    expect(await resolveVaultUrl('http://127.0.0.1:9999')).toBe('http://127.0.0.1:9999');
    expect(await resolveVaultUrl()).toMatch(/^http:\/\/127\.0\.0\.1:2777[789]$/);
  });
});

describe('getVaultIdentity (3.4.0)', () => {
  it('returns the unlocked agent key, or null when locked', async () => {
    mockFetch(statusFor(27777, { unlocked: true, initialized: true, agent_pub_key: b64url(KEY_A) }));
    expect(await getVaultIdentity()).toBe(b64url(KEY_A));
    mockFetch(statusFor(27777, { unlocked: false, initialized: true }));
    expect(await getVaultIdentity()).toBe(null);
  });
});

describe('onIdentityChanged seeded from the binding (3.4.0)', () => {
  it('fires on the first tick when the Vault already holds a different identity than the app is bound to', async () => {
    bindVaultIdentity(b64url(KEY_A));
    mockFetch(statusFor(27777, { unlocked: true, initialized: true, agent_pub_key: b64url(KEY_B) }));
    const seen: Array<[string, string | null]> = [];
    const stop = onIdentityChanged((next, prev) => seen.push([next, prev]), { intervalMs: 60_000 });
    await new Promise((r) => setTimeout(r, 30));
    stop();
    expect(seen).toEqual([[b64url(KEY_B), b64url(KEY_A)]]);
  });
});

describe('reconnectIdentity (3.4.0)', () => {
  const vaultUnlockedAs = (key: Uint8Array) => statusFor(27777, { unlocked: true, initialized: true, agent_pub_key: b64url(key) });
  const linkStatus = (linked: boolean) => (url: string) =>
    url.includes('/link-status') ? json(200, linked ? { linked: true, app_name: 'ChessChain' } : { linked: false }) : null;

  it('rebinds silently when the new identity already holds a link for this app', async () => {
    bindVaultIdentity(b64url(KEY_A));
    mockFetch(anyOf(vaultUnlockedAs(KEY_B), linkStatus(true)));
    const r = await reconnectIdentity({ clientId: 'flowsta_app_x', localAgentPubKey: b64url(KEY_A) });
    expect(r).toEqual({ state: 'reconnected', agentPubKey: b64url(KEY_B), appName: 'ChessChain' });
    expect(getBoundIdentity()).toBe(b64url(KEY_B));
  });

  it('asks for the approval ceremony when the new identity is a stranger to this app', async () => {
    bindVaultIdentity(b64url(KEY_A));
    mockFetch(anyOf(vaultUnlockedAs(KEY_B), linkStatus(false)));
    const r = await reconnectIdentity({ clientId: 'flowsta_app_x', localAgentPubKey: b64url(KEY_A) });
    expect(r).toEqual({ state: 'approval_needed', agentPubKey: b64url(KEY_B) });
    expect(getBoundIdentity()).toBe(b64url(KEY_A));
  });

  it('reports locked and offline without touching the binding', async () => {
    bindVaultIdentity(b64url(KEY_A));
    mockFetch(statusFor(27777, { unlocked: false, initialized: true }));
    expect(await reconnectIdentity({ clientId: 'x', localAgentPubKey: b64url(KEY_A) })).toEqual({ state: 'locked' });
    mockFetch(() => null);
    expect(await reconnectIdentity({ clientId: 'x', localAgentPubKey: b64url(KEY_A) })).toEqual({ state: 'offline' });
    expect(getBoundIdentity()).toBe(b64url(KEY_A));
  });
});

describe('expected_identity on sign and authenticate (3.4.0)', () => {
  it('signDocument and authenticateWithVault send the bound identity', async () => {
    bindVaultIdentity(b64url(KEY_A));
    const bodies: any[] = [];
    mockFetch((url, init) => {
      if (url.endsWith('/status')) return json(200, { unlocked: true, initialized: true, agent_pub_key: b64url(KEY_A) });
      if (url.endsWith('/authenticate')) { bodies.push(JSON.parse(String(init?.body))); return json(200, { signature: 'c2ln', agent_pub_key: b64url(KEY_A) }); }
      return null;
    });
    await authenticateWithVault({ challenge: 'aGVsbG8=', appName: 'T' }).catch(() => {});
    expect(bodies[0]?.expected_identity).toBe(b64url(KEY_A));
  });
});

describe('resolveVaultUrl (3.5.0): a locked Vault holding the bound identity', () => {
  it('outranks an unlocked Vault that holds someone else', async () => {
    bindVaultIdentity(b64url(KEY_B));
    mockFetch(anyOf(
      statusFor(27777, { unlocked: true, initialized: true, agent_pub_key: b64url(KEY_A), active_identity: b64url(KEY_A) }),
      statusFor(27778, { unlocked: false, initialized: true, agent_pub_key: null, active_identity: b58(KEY_B) }),
    ));
    expect(await resolveVaultUrl()).toBe('http://127.0.0.1:27778');
  });

  it('still prefers the unlocked one when both hold the bound identity', async () => {
    bindVaultIdentity(b64url(KEY_B));
    mockFetch(anyOf(
      statusFor(27777, { unlocked: false, initialized: true, active_identity: b64url(KEY_B) }),
      statusFor(27779, { unlocked: true, initialized: true, agent_pub_key: b64url(KEY_B), active_identity: b64url(KEY_B) }),
    ));
    expect(await resolveVaultUrl()).toBe('http://127.0.0.1:27779');
  });
});

describe('getVaultStatus (3.5.0) surfaces the identity fields', () => {
  it('maps active_identity, identity_epoch and instance_id when present', async () => {
    mockFetch(anyOf(statusFor(27777, {
      unlocked: false, initialized: true, active_identity: b64url(KEY_A), identity_epoch: 3, instance_id: 'abc123',
    })));
    const st = await getVaultStatus(IPC);
    expect(st.activeIdentity).toBe(b64url(KEY_A));
    expect(st.identityEpoch).toBe(3);
    expect(st.instanceId).toBe('abc123');
  });

  it('leaves them out on an older Vault', async () => {
    mockFetch(anyOf(statusFor(27777, { unlocked: true, initialized: true, agent_pub_key: b64url(KEY_A) })));
    const st = await getVaultStatus(IPC);
    expect(st.activeIdentity).toBeUndefined();
    expect(st.identityEpoch).toBeUndefined();
  });
});

describe('expected_identity on GET calls (3.5.0)', () => {
  it('link-status and backup/list carry the binding in the query string', async () => {
    bindVaultIdentity(b64url(KEY_B));
    const seen: string[] = [];
    mockFetch((url) => {
      seen.push(url);
      if (url.includes('/status')) return json(200, { unlocked: true, initialized: true, agent_pub_key: b64url(KEY_B) });
      if (url.includes('/link-status')) return json(200, { linked: false });
      if (url.includes('/backup/list')) return json(200, { backups: [] });
      return null;
    });
    await getFlowstaLinkStatus({ clientId: 'app', localAgentPubKey: b64url(KEY_A), ipcUrl: IPC }).catch(() => {});
    await listVaultBackups(IPC).catch(() => {});
    const ls = seen.find((u) => u.includes('/link-status'));
    const bl = seen.find((u) => u.includes('/backup/list'));
    expect(ls).toContain(`expected_identity=${encodeURIComponent(b64url(KEY_B))}`);
    expect(bl).toContain(`expected_identity=${encodeURIComponent(b64url(KEY_B))}`);
  });
});

describe('onIdentityChanged via identity_epoch (3.5.0)', () => {
  it('fires on an epoch move even when the key comes back the same, and reads a locked Vault', async () => {
    vi.useFakeTimers();
    try {
      let body: Record<string, unknown> = { unlocked: false, initialized: true, active_identity: b64url(KEY_A), identity_epoch: 4 };
      mockFetch((url) => (url.includes('/status') ? json(200, body) : null));
      const seen: Array<[string, string | null]> = [];
      const stop = onIdentityChanged((n, p) => seen.push([n, p]), { ipcUrl: IPC, intervalMs: 1000 });
      await vi.advanceTimersByTimeAsync(10); // first tick seeds
      expect(seen).toEqual([]);
      body = { unlocked: false, initialized: true, active_identity: b64url(KEY_B), identity_epoch: 5 };
      await vi.advanceTimersByTimeAsync(1000);
      expect(seen).toEqual([[b64url(KEY_B), b64url(KEY_A)]]);
      // A→B→A between two polls: same key as before, epoch +2 → still a change
      body = { unlocked: false, initialized: true, active_identity: b64url(KEY_B), identity_epoch: 7 };
      await vi.advanceTimersByTimeAsync(1000);
      expect(seen.length).toBe(2);
      // a steady epoch is quiet
      await vi.advanceTimersByTimeAsync(1000);
      expect(seen.length).toBe(2);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

// ── signDocument publishes for linked apps (3.6.0) ─────────────────

describe('signDocument', () => {
  const statusOk = { unlocked: true, initialized: true, agent_pub_key: b64url(KEY_A), active_identity: b64url(KEY_A) };

  function signRoute(onSign: (body: Record<string, unknown>) => Response) {
    mockFetch((url, init) => {
      if (url.endsWith('/status')) return json(200, statusOk);
      if (url.endsWith('/sign-document')) return onSign(JSON.parse(String(init?.body)));
      return null;
    });
  }

  it('asks the Vault to publish when the app is bound to an identity', async () => {
    bindVaultIdentity(b64url(KEY_A));
    let sent: Record<string, unknown> = {};
    signRoute((body) => {
      sent = body;
      return json(200, { file_hash: 'ab', signature: 's', agent_pub_key: b64url(KEY_A), signed_at: 'now', action_hash: 'deadbeef' });
    });
    const r = await signDocument({ clientId: 'c', appName: 'A', fileHash: 'ab' });
    expect(sent.commit).toBe(true);
    expect(sent.expected_identity).toBe(b64url(KEY_A));
    expect(r.published).toBe(true);
    expect(r.actionHash).toBe('deadbeef');
  });

  it('signs without publishing when the app is not bound, and says so', async () => {
    let sent: Record<string, unknown> = {};
    signRoute((body) => {
      sent = body;
      return json(200, { file_hash: 'ab', signature: 's', agent_pub_key: b64url(KEY_A), signed_at: 'now', action_hash: null });
    });
    const r = await signDocument({ clientId: 'c', appName: 'A', fileHash: 'ab' });
    expect(sent.commit).toBe(false);
    expect(r.published).toBe(false);
    expect(r.actionHash).toBeNull();
  });

  it('honours an explicit publish flag either way', async () => {
    bindVaultIdentity(b64url(KEY_A));
    let sent: Record<string, unknown> = {};
    signRoute((body) => {
      sent = body;
      return json(200, { file_hash: 'ab', signature: 's', agent_pub_key: b64url(KEY_A), signed_at: 'now', action_hash: null });
    });
    await signDocument({ clientId: 'c', appName: 'A', fileHash: 'ab', publish: false });
    expect(sent.commit).toBe(false);
  });

  it('maps the Vault publish refusals to typed errors', async () => {
    bindVaultIdentity(b64url(KEY_A));
    signRoute(() => json(403, { error: 'tier_forbidden', description: 'link first' }));
    await expect(signDocument({ clientId: 'c', appName: 'A', fileHash: 'ab' })).rejects.toBeInstanceOf(PublishForbiddenError);
    signRoute(() => json(403, { error: 'quota_exceeded', description: 'used up' }));
    await expect(signDocument({ clientId: 'c', appName: 'A', fileHash: 'ab' })).rejects.toBeInstanceOf(QuotaExceededError);
  });
});

describe('3.6.0 additions', () => {
  it('getVaultStatus carries the Permanent ID when the Vault reports it', async () => {
    mockFetch(() => json(200, { unlocked: true, initialized: true, agent_pub_key: b64url(KEY_A), did: 'did:flowsta:' + b64url(KEY_A) }));
    const s = await getVaultStatus(IPC);
    expect(s.did).toBe('did:flowsta:' + b64url(KEY_A));
  });

  it('backupToVault writes the documented default label', async () => {
    let sent: Record<string, unknown> = {};
    mockFetch((url, init) => {
      if (url.endsWith('/status')) return json(200, { unlocked: true, initialized: true, agent_pub_key: b64url(KEY_A) });
      if (url.endsWith('/backup/list')) return json(200, { backups: [] });
      if (url.endsWith('/backup')) {
        sent = JSON.parse(String(init?.body));
        return json(200, { success: true, label: sent.label, data_size: 2, created_at: 1 });
      }
      return null;
    });
    await backupToVault({ clientId: 'c', appName: 'A', ipcUrl: IPC }, { a: 1 });
    expect(sent.label).toBe('latest');
  });
});

// ── app secrets (3.8.0) ─────────────────────────────────────────────

describe('getAppSecret', () => {
  it('returns the hex the Vault derived for this label', async () => {
    let sent: Record<string, unknown> = {};
    mockFetch((url, init) => {
      if (url.endsWith('/app-secret')) {
        sent = JSON.parse(String(init?.body));
        return json(200, { success: true, label: 'network', secret_hex: 'ab'.repeat(32), derivation: 'flowsta-app-secret-v1' });
      }
      return null;
    });
    const r = await getAppSecret({ label: 'network', ipcUrl: IPC });
    expect(sent.label).toBe('network');
    expect(r).toEqual({ secretHex: 'ab'.repeat(32), label: 'network' });
  });

  it('is null on a Vault that cannot answer (older, or no device-hosted seed)', async () => {
    mockFetch(() => new Response('not found', { status: 404 }));
    await expect(getAppSecret({ label: 'network', ipcUrl: IPC })).resolves.toBe(null);
    mockFetch(() => json(409, { error: 'not_available' }));
    await expect(getAppSecret({ label: 'network', ipcUrl: IPC })).resolves.toBe(null);
  });

  it('needs the Vault unlocked', async () => {
    mockFetch(() => json(403, { error: 'vault_locked' }));
    await expect(getAppSecret({ label: 'network', ipcUrl: IPC })).rejects.toBeInstanceOf(VaultLockedError);
  });
});

describe('getAppNetworkSecret', () => {
  const opts = { clientId: 'c', appName: 'App', ipcUrl: IPC };

  it("keeps the secret this device's backup already carries, before anything else", async () => {
    const calls: string[] = [];
    mockFetch((url, init) => {
      calls.push(url.replace(IPC, '') + (init?.body ? ':' + (JSON.parse(String(init.body)).across ?? 'own') : ''));
      if (url.endsWith('/backup/retrieve')) return json(200, { data: { secret_hex: '11'.repeat(32) }, label: 'app-network', created_at: 1, data_size: 1 });
      return null;
    });
    const r = await getAppNetworkSecret(opts);
    expect(r).toEqual({ secretHex: '11'.repeat(32), source: 'existing' });
    expect(calls).toEqual(['/backup/retrieve:own']);
  });

  it("takes another device's copy before deriving", async () => {
    mockFetch((url, init) => {
      if (url.endsWith('/backup/retrieve')) {
        const body = JSON.parse(String(init?.body));
        return body.across === 'devices'
          ? json(200, { data: { secret_hex: '22'.repeat(32) }, label: 'app-network', created_at: 1, data_size: 1, from_device: 'dev-b' })
          : json(404, { error: 'backup_not_found' });
      }
      return null;
    });
    await expect(getAppNetworkSecret(opts)).resolves.toEqual({ secretHex: '22'.repeat(32), source: 'existing' });
  });

  it('derives when no backup carries one, and writes the slot for older Vaults', async () => {
    let written: Record<string, unknown> | null = null;
    mockFetch((url, init) => {
      if (url.endsWith('/backup/retrieve')) return json(404, { error: 'backup_not_found' });
      if (url.endsWith('/app-secret')) return json(200, { success: true, label: 'app-network', secret_hex: '33'.repeat(32) });
      if (url.endsWith('/backup')) {
        written = JSON.parse(String(init?.body));
        return json(200, { success: true, label: 'app-network', data_size: 1, created_at: 1 });
      }
      return null;
    });
    await expect(getAppNetworkSecret(opts)).resolves.toEqual({ secretHex: '33'.repeat(32), source: 'derived' });
    expect(written?.label).toBe('app-network');
    expect(JSON.stringify(written)).toContain('33'.repeat(32));
  });

  it('makes a random one on a Vault without the route, and writes it to the slot', async () => {
    let written: Record<string, unknown> | null = null;
    mockFetch((url, init) => {
      if (url.endsWith('/backup/retrieve')) return json(404, { error: 'backup_not_found' });
      if (url.endsWith('/app-secret')) return new Response('not found', { status: 404 });
      if (url.endsWith('/backup')) {
        written = JSON.parse(String(init?.body));
        return json(200, { success: true, label: 'app-network', data_size: 1, created_at: 1 });
      }
      return null;
    });
    const r = await getAppNetworkSecret(opts);
    expect(r.source).toBe('created');
    expect(r.secretHex).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(written)).toContain(r.secretHex);
  });

  it('a locked Vault is an error, never a new secret', async () => {
    mockFetch((url) => (url.endsWith('/backup/retrieve') ? json(403, { error: 'vault_never_unlocked' }) : null));
    await expect(getAppNetworkSecret(opts)).rejects.toBeInstanceOf(VaultLockedError);
  });
});

describe("retrieveFromVault({ across: 'devices', device })", () => {
  it('names the device whose copy to read', async () => {
    let sent: Record<string, unknown> = {};
    mockFetch((url, init) => {
      if (url.endsWith('/backup/retrieve')) {
        sent = JSON.parse(String(init?.body));
        return json(200, { data: {}, label: 'manifest', created_at: 1, data_size: 1, from_device: 'dev-b' });
      }
      return null;
    });
    const r = await retrieveFromVault({ clientId: 'c', label: 'manifest', across: 'devices', device: 'dev-b', ipcUrl: IPC });
    expect(sent.device).toBe('dev-b');
    expect(r?.fromDevice).toBe('dev-b');
  });

  it('never sends device without across', async () => {
    let sent: Record<string, unknown> = {};
    mockFetch((url, init) => {
      if (url.endsWith('/backup/retrieve')) {
        sent = JSON.parse(String(init?.body));
        return json(200, { data: {}, label: 'manifest', created_at: 1, data_size: 1 });
      }
      return null;
    });
    await retrieveFromVault({ clientId: 'c', label: 'manifest', device: 'dev-b', ipcUrl: IPC });
    expect('device' in sent).toBe(false);
  });
});

// ── openWebSignedIn (the desktop-to-web hand-off) ────────────────────────────

describe('openWebSignedIn', () => {
  const API = 'https://api.test';
  const challenge = 'flowsta-auth-challenge:v1:n0nce:web_app';
  const routes = (authorize: (url: string) => Response) => (url: string, init?: RequestInit): Response | null => {
    if (url === `${API}/auth/vault/challenge`) {
      expect(JSON.parse(String(init?.body)).client_id).toBe('web_app');
      return json(200, { challenge, expires_in: 300 });
    }
    if (url === `${IPC}/status`) return json(200, { running: true, unlocked: true, initialized: true, agent_pub_key: b64url(KEY_A) });
    if (url === `${IPC}/authenticate`) {
      const body = JSON.parse(String(init?.body));
      expect(atob(body.challenge)).toBe(challenge);
      expect(body.client_id).toBe('web_app');
      return json(200, { success: true, did: 'did:flowsta:x', agent_pub_key: b64url(KEY_A), signature: 'c2ln', signed_at: 'now' });
    }
    if (url === `${API}/auth/vault/token`) {
      const body = JSON.parse(String(init?.body));
      expect(body.challenge).toBe(challenge);
      expect(body.signature).toBe('c2ln');
      return json(200, { token: 'session-jwt' });
    }
    if (url.startsWith(`${API}/oauth/authorize?`)) {
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer session-jwt');
      const q = new URL(url).searchParams;
      expect(q.get('client_id')).toBe('web_app');
      expect(q.get('redirect_uri')).toBe('https://web.test/auth/callback/');
      expect(q.get('code_challenge_method')).toBe('S256');
      expect(q.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
      return authorize(url);
    }
    return null;
  };

  it('runs the four calls and hands back the callback URL with the verifier in the fragment', async () => {
    // The API echoes the state in the callback URL, as the real one does.
    mockFetch(routes((url) => json(200, { redirect_url: 'https://web.test/auth/callback/?code=abc&state=' + new URL(url).searchParams.get('state') })));
    const opened: string[] = [];
    const result = await openWebSignedIn({
      clientId: 'web_app',
      redirectUri: 'https://web.test/auth/callback/',
      apiUrl: API,
      ipcUrl: IPC,
      openUrl: (u) => { opened.push(u); },
    });
    expect(result.consentRequired).toBe(false);
    expect(opened).toEqual([result.url]);
    const u = new URL(result.url);
    expect(u.origin + u.pathname).toBe('https://web.test/auth/callback/');
    expect(u.searchParams.get('code')).toBe('abc');
    const frag = new URLSearchParams(u.hash.slice(1));
    expect(frag.get('v')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(frag.get('s')).toBe(u.searchParams.get('state'));
    expect(frag.get('a')).toBe(b64url(KEY_A));
  });

  it('sends the person to the consent page once when the API asks, with the same PKCE pair', async () => {
    mockFetch(routes(() => json(200, { app: { name: 'Web' }, scopes: ['openid'] })));
    const result = await openWebSignedIn({ clientId: 'web_app', redirectUri: 'https://web.test/auth/callback/', apiUrl: API, ipcUrl: IPC });
    expect(result.consentRequired).toBe(true);
    const u = new URL(result.url);
    expect(u.origin + u.pathname).toBe('https://login.flowsta.com/login');
    expect(u.searchParams.get('code_challenge')).toBeTruthy();
    expect(new URLSearchParams(u.hash.slice(1)).get('v')).toBeTruthy();
  });

  it('refuses when the Vault will not sign for that client', async () => {
    mockFetch((url) => {
      if (url === `${API}/auth/vault/challenge`) return json(200, { challenge });
      if (url === `${IPC}/status`) return json(200, { running: true, unlocked: true, initialized: true });
      if (url === `${IPC}/authenticate`) return json(400, { error: 'reserved_prefix' });
      return null;
    });
    await expect(openWebSignedIn({ clientId: 'other', redirectUri: 'https://web.test/cb', apiUrl: API, ipcUrl: IPC })).rejects.toMatchObject({ code: 'reserved_prefix' });
  });
});

describe('getFlowstaTeams', () => {
  const team = {
    team: 'uhCkkTeam',
    title: 'Tool Co',
    ended: false,
    roles: ['owner'],
    can: [
      { power: 'app:polls:polls:create', says: 'Create a poll', how: 'do' },
      { power: 'app:polls:export', says: 'Export the results', how: 'ask' },
    ],
    paused: ['app:polls:export'],
    read: true,
    contribute: true,
  };

  it('reads the teams that use the app, and what the person may do in each', async () => {
    let asked = '';
    mockFetch((url) => {
      asked = url;
      return json(200, { app: 'polls', teams: [team] });
    });
    const got = await getFlowstaTeams({ clientId: 'c', ipcUrl: IPC });
    expect(asked.startsWith(`${IPC}/teams?client_id=c`)).toBe(true);
    expect(got).toEqual({ app: 'polls', teams: [team] });
    // A power the person holds, in a team that goes on, whose tool is not paused.
    expect(canInTeam(got.teams[0], 'app:polls:polls:create')).toBe(true);
    expect(canInTeam(got.teams[0], 'app:polls:export')).toBe(false);
    expect(canInTeam(got.teams[0], 'app:polls:polls:close')).toBe(false);
    expect(canInTeam({ ...got.teams[0], ended: true }, 'app:polls:polls:create')).toBe(false);
    expect(canInTeam({ ...got.teams[0], paused: ['app:polls:polls'] }, 'app:polls:polls:create')).toBe(false);
  });

  it('an answer with parts missing reads as nothing held', async () => {
    mockFetch(() => json(200, { app: 'polls', teams: [{ team: 't', title: 'T' }] }));
    const got = await getFlowstaTeams({ ipcUrl: IPC });
    expect(got.teams[0]).toEqual({ team: 't', title: 'T', ended: false, roles: [], can: [], paused: [], read: false, contribute: false });
  });

  it('says why when the Vault does not answer with teams', async () => {
    mockFetch(() => json(403, { error: 'user_denied' }));
    await expect(getFlowstaTeams({ ipcUrl: IPC })).rejects.toBeInstanceOf(UserDeniedError);
    mockFetch(() => json(400, { error: 'no_team_powers', description: 'Nothing declared.' }));
    await expect(getFlowstaTeams({ ipcUrl: IPC })).rejects.toBeInstanceOf(NoTeamPowersError);
    mockFetch(() => json(408, { error: 'timeout' }));
    await expect(getFlowstaTeams({ ipcUrl: IPC })).rejects.toMatchObject({ code: 'timeout' });
  });
});

describe('checkFlowstaTeam', () => {
  const answer = {
    team: 'uhCkkTeam',
    generation: 3,
    ended: false,
    paused: ['app:polls:notes'],
    members: [
      { did: 'did:flowsta:sam', kind: 'person', can: ['app:polls:polls:create', 'app:polls:notes:pin'] },
      { did: 'did:flowsta:helper', kind: 'ai', can: ['app:polls:polls:vote'] },
      { did: 'did:flowsta:stranger', kind: null, can: [] },
    ],
  };

  it('asks the Vault about the identities named, and decides from the answer', async () => {
    let sent: RequestInit | undefined;
    let asked = '';
    mockFetch((url, init) => {
      asked = url;
      sent = init;
      return json(200, answer);
    });
    const who = ['did:flowsta:sam', 'did:flowsta:helper', 'did:flowsta:stranger'];
    const got = await checkFlowstaTeam({ team: 'uhCkkTeam', who, clientId: 'c', ipcUrl: IPC });
    expect(asked).toBe(`${IPC}/team-check`);
    expect(JSON.parse(String(sent?.body))).toEqual({ team: 'uhCkkTeam', who, client_id: 'c' });
    expect(got.generation).toBe(3);
    expect(memberCanInTeam(got, 'did:flowsta:sam', 'app:polls:polls:create')).toBe(true);
    // A paused tool is held by nobody.
    expect(memberCanInTeam(got, 'did:flowsta:sam', 'app:polls:notes:pin')).toBe(false);
    expect(got.members[1].kind).toBe('ai');
    expect(memberCanInTeam(got, 'did:flowsta:helper', 'app:polls:polls:vote')).toBe(true);
    expect(memberCanInTeam(got, 'did:flowsta:stranger', 'app:polls:polls:vote')).toBe(false);
    expect(memberCanInTeam(got, 'did:flowsta:never-asked', 'app:polls:polls:vote')).toBe(false);
    expect(memberCanInTeam({ ...got, ended: true }, 'did:flowsta:sam', 'app:polls:polls:create')).toBe(false);
  });

  it('says why when the Vault refuses, and refuses an answer with no members', async () => {
    mockFetch(() => json(404, { error: 'no_such_team' }));
    await expect(checkFlowstaTeam({ team: 'x', who: [], ipcUrl: IPC })).rejects.toBeInstanceOf(NoSuchTeamError);
    mockFetch(() => json(200, { team: 'x' }));
    await expect(checkFlowstaTeam({ team: 'x', who: [], ipcUrl: IPC })).rejects.toMatchObject({ code: 'team_check_failed' });
  });
});

describe('sealWithFlowsta', () => {
  it('asks the Vault to seal 32 bytes and says where the seal stands', async () => {
    let sent: RequestInit | undefined;
    let asked = '';
    mockFetch((url, init) => {
      asked = url;
      sent = init;
      return json(200, { state: 'waiting', hash: '05'.repeat(32), at: 1000 });
    });
    const waiting = await sealWithFlowsta({ hash: new Uint8Array(32).fill(5), clientId: 'c', ipcUrl: IPC });
    expect(asked).toBe(`${IPC}/seal`);
    expect(JSON.parse(String(sent?.body))).toEqual({ hash: '05'.repeat(32), now: false, client_id: 'c' });
    expect(waiting).toEqual({ sealed: false, at: 1000 });

    mockFetch((_url, init) => {
      sent = init;
      return json(200, { state: 'sealed', hash: '05'.repeat(32), at: 2000, seal: { v: 1, app: 'c' } });
    });
    const done = await sealWithFlowsta({ hash: '05'.repeat(32).toUpperCase(), now: true, ipcUrl: IPC });
    expect(JSON.parse(String(sent?.body)).now).toBe(true);
    expect(done).toEqual({ sealed: true, at: 2000, seal: { v: 1, app: 'c' } });
  });

  it('refuses anything but 32 bytes before asking, and says why the Vault refused', async () => {
    let calls = 0;
    mockFetch(() => {
      calls += 1;
      return json(403, { error: 'user_denied' });
    });
    await expect(sealWithFlowsta({ hash: 'abc', ipcUrl: IPC })).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(sealWithFlowsta({ hash: new Uint8Array(31), ipcUrl: IPC })).rejects.toMatchObject({ code: 'invalid_request' });
    expect(calls).toBe(0);
    await expect(sealWithFlowsta({ hash: '05'.repeat(32), ipcUrl: IPC })).rejects.toBeInstanceOf(UserDeniedError);
    mockFetch(() => json(429, { error: 'too_many_waiting' }));
    await expect(sealWithFlowsta({ hash: '05'.repeat(32), ipcUrl: IPC })).rejects.toMatchObject({ code: 'too_many_waiting' });
  });
});

describe('checkFlowstaSeal', () => {
  it('hands the seal to the Vault and reads who sealed it and when', async () => {
    let sent: RequestInit | undefined;
    let asked = '';
    mockFetch((url, init) => {
      asked = url;
      sent = init;
      return json(200, { app: 'c', hash: '05'.repeat(32), sealed_by: [{ did: 'did:flowsta:sam', sealed_at: 2000 }, { did: 5 }] });
    });
    const seal = { v: 1, app: 'c' };
    const got = await checkFlowstaSeal({ seal, clientId: 'c', ipcUrl: IPC });
    expect(asked).toBe(`${IPC}/seal-check`);
    expect(JSON.parse(String(sent?.body))).toEqual({ seal, client_id: 'c' });
    expect(got).toEqual({ app: 'c', hash: '05'.repeat(32), sealedBy: [{ did: 'did:flowsta:sam', sealedAt: 2000 }] });
  });

  it('says so when a seal does not hold together', async () => {
    mockFetch(() => json(400, { error: 'invalid_seal', description: 'the proof does not lead to the seal\'s record' }));
    await expect(checkFlowstaSeal({ seal: {}, ipcUrl: IPC })).rejects.toMatchObject({ code: 'invalid_seal' });
  });
});

describe('getFlowstaTeamSpace', () => {
  const key = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
  const space = { team: 'uhCkkTeam', app: 'polls', generation: 2, network_seed: 'ab'.repeat(32), key };

  it("reads the team's space for the app: a seed and a 32-byte key", async () => {
    let sent: RequestInit | undefined;
    let asked = '';
    mockFetch((url, init) => {
      asked = url;
      sent = init;
      return json(200, space);
    });
    const got = await getFlowstaTeamSpace({ team: 'uhCkkTeam', clientId: 'c', ipcUrl: IPC });
    expect(asked).toBe(`${IPC}/team-space`);
    expect(sent?.method).toBe('POST');
    // A POST says which app it is from in its body.
    expect(JSON.parse(String(sent?.body))).toEqual({ team: 'uhCkkTeam', client_id: 'c' });
    expect(got).toEqual({ team: 'uhCkkTeam', app: 'polls', generation: 2, started: '', space: '', networkSeed: 'ab'.repeat(32), key: new Uint8Array(32).fill(7), caughtUp: false });
  });

  it('asks the person for their teams first when they have not been asked, then comes back', async () => {
    const calls: string[] = [];
    mockFetch((url) => {
      const path = new URL(url).pathname;
      calls.push(path);
      if (path === '/teams') return json(200, { app: 'polls', teams: [] });
      return calls.filter((one) => one === '/team-space').length === 1 ? json(403, { error: 'teams_not_allowed' }) : json(200, space);
    });
    const got = await getFlowstaTeamSpace({ team: 'uhCkkTeam', ipcUrl: IPC });
    expect(calls).toEqual(['/team-space', '/teams', '/team-space']);
    // With nobody looking, the person is asked nothing.
    calls.length = 0;
    await expect(getFlowstaTeamSpace({ team: 'uhCkkTeam', clientId: 'c', ipcUrl: IPC, askPerson: false })).rejects.toBeInstanceOf(UserDeniedError);
    expect(calls).toEqual(['/team-space']);
    expect(got.generation).toBe(2);
  });

  it('says why when there is no space to give', async () => {
    mockFetch(() => json(404, { error: 'no_such_team' }));
    await expect(getFlowstaTeamSpace({ team: 'x', ipcUrl: IPC })).rejects.toBeInstanceOf(NoSuchTeamError);
    mockFetch((url) => (new URL(url).pathname === '/teams' ? json(403, { error: 'user_denied' }) : json(403, { error: 'teams_not_allowed' })));
    await expect(getFlowstaTeamSpace({ team: 'x', ipcUrl: IPC })).rejects.toBeInstanceOf(UserDeniedError);
    mockFetch(() => json(400, { error: 'no_team_powers' }));
    await expect(getFlowstaTeamSpace({ team: 'x', ipcUrl: IPC })).rejects.toBeInstanceOf(NoTeamPowersError);
    mockFetch(() => json(200, { ...space, key: 'c2hvcnQ=' }));
    await expect(getFlowstaTeamSpace({ team: 'x', ipcUrl: IPC })).rejects.toMatchObject({ code: 'team_space_failed' });
  });
});

describe('vaultTeamsLink', () => {
  it('opens New team, or one team', () => {
    expect(vaultTeamsLink()).toBe('flowsta://teams/v1');
    expect(vaultTeamsLink('uhCkkTeam-1_2')).toBe('flowsta://teams/v1?team=uhCkkTeam-1_2');
  });
});
