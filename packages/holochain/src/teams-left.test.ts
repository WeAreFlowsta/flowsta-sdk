import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPublicKeyAsync, signAsync } from '@noble/ed25519';
import {
  IdentityMismatchError,
  NoSuchTeamError,
  NotInTeamError,
  TeamAnswerNotSignedError,
  backupToVault,
  clearBoundIdentity,
  couldInFlowstaTeam,
  flowstaTeamRemoved,
  getFlowstaTeamSpace,
  getFlowstaTeamsLeft,
  handOverFlowstaTeamCopy,
  mayRemoveTeamData,
  noteTeamSpace,
  strikeTeamSpaces,
  type FlowstaTeamLeft,
  type FlowstaTeamSpaceHolders,
} from './index';
import { toBase64, toHex } from './signed';

const IPC = 'http://127.0.0.1:27777';
const IDENTITY = new Uint8Array(32).fill(1);
const DEVICE = new Uint8Array(32).fill(2);
const OTHER = new Uint8Array(32).fill(3);
type Json = Record<string, any>;

const text = (one: string) => new TextEncoder().encode(one);
const agent = async (seed: Uint8Array, ending = 7) => 'u' + toBase64(Uint8Array.from([0x84, 0x20, 0x24, ...(await getPublicKeyAsync(seed)), ending, ending, ending, ending])).replace(/\+/g, '-').replace(/\//g, '_');
const did = async (seed: Uint8Array) => `did:flowsta:${await agent(seed)}`;

async function certificate(device: Uint8Array, capabilities = 'sign', issuedAt = Date.now() - 1000, approver?: Uint8Array): Promise<Json> {
  const [identity, key] = [toBase64(await getPublicKeyAsync(IDENTITY)), toBase64(await getPublicKeyAsync(device))];
  const statement = text(`flowsta-device-register:v1:${identity}:${key}:install:${capabilities}:${issuedAt}`);
  return {
    identity,
    device_key: key,
    install_id: 'install',
    capabilities,
    issued_at: issuedAt,
    identity_signature: toBase64(await signAsync(statement, IDENTITY)),
    ...(approver ? { approval: { certificate: await certificate(approver, 'approve', issuedAt - 1000), signature: toBase64(await signAsync(statement, approver)) } } : {}),
  };
}

/** As the Vault's device signs: with its own key and its certificate. */
const sign = async (words: string, shown?: Json): Promise<Json> => ({
  signer: await did(IDENTITY),
  at: Date.now(),
  device_key: toHex(await getPublicKeyAsync(DEVICE)),
  certificate: shown ?? (await certificate(DEVICE)),
  signature: toHex(await signAsync(text(words), DEVICE)),
});

async function told(nonce: string, word: string, more: { until?: number; copy?: string; shared?: boolean; lasts?: number; shown?: Json } = {}): Promise<Json> {
  const ends = Date.now() + (more.lasts ?? 300000);
  const words = `flowsta-team-past:v1:app1:${nonce}:team:${await did(IDENTITY)}:2:${word}:${more.until ?? '-'}:${more.copy ?? '-'}:${more.shared ? 'shared' : '-'}:one,two:${ends}`;
  return { team: 'team', generation: 2, spaces: ['one', 'two'], do: word, ends, ...(more.until ? { until: more.until } : {}), ...(more.copy ? { copy: more.copy } : {}), ...(more.shared ? { shared: true } : {}), signed: await sign(words, more.shown) };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

let sent: Json[] = [];
function vault(answer: (path: string, body: Json) => Promise<Response> | Response) {
  sent = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    sent.push({ path: new URL(String(url)).pathname, ...body });
    return answer(new URL(String(url)).pathname, body);
  }));
}

/** What the call makes of an answer that `change` was done to. */
async function heard(word: string, more: Parameters<typeof told>[2] = {}, change: (body: Json) => void | Promise<void> = () => {}, copies: Record<string, string> = {}, shared: string[] = []) {
  vault(async (_, body) => {
    const answer: Json = { did: await did(IDENTITY), past: [await told(body.nonce, word, more)] };
    await change(answer);
    return json(200, answer);
  });
  return getFlowstaTeamsLeft({ identity: await agent(IDENTITY, 9), clientId: 'app1', ipcUrl: IPC, copies, shared });
}

beforeEach(() => clearBoundIdentity());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('getFlowstaTeamsLeft', () => {
  it('says what to do, and only `remove` lets the app remove', async () => {
    const [left] = await heard('remove');
    expect(left).toMatchObject({ team: 'team', generation: 2, spaces: ['one', 'two'], do: 'remove' });
    expect(mayRemoveTeamData(left)).toBe(true);
    // Not for one that was written down or put together.
    expect(mayRemoveTeamData({ ...left })).toBe(false);
    expect(sent[0]).toMatchObject({ path: '/team-past', client_id: 'app1', copies: {}, shared: [] });
    expect(sent[0].nonce).toMatch(/^[0-9a-f]{64}$/);
    for (const [word, more, is] of [['wait', { until: 9 }, 'wait'], ['wait', {}, 'wait'], ['copy', {}, 'copy'], ['copy_and_remove', {}, 'copy_and_remove'], ['burn', {}, 'wait']] as const) {
      const [one] = await heard(word, more);
      expect([one.do, mayRemoveTeamData(one)]).toEqual([is, false]);
    }
  });

  it('removes on a copy only where the app named that copy', async () => {
    expect(mayRemoveTeamData((await heard('remove', { copy: 'aa' }, undefined, { team: 'aa' }))[0])).toBe(true);
    await expect(heard('remove', { copy: 'bb' }, undefined, { team: 'aa' })).rejects.toBeInstanceOf(TeamAnswerNotSignedError);
    await expect(heard('remove', { copy: 'aa' })).rejects.toBeInstanceOf(TeamAnswerNotSignedError);
  });

  it('takes an answer that rests on the team having it only where the app said so', async () => {
    expect(mayRemoveTeamData((await heard('remove', { shared: true }, undefined, {}, ['team']))[0])).toBe(true);
    await expect(heard('remove', { shared: true })).rejects.toBeInstanceOf(TeamAnswerNotSignedError);
    await expect(heard('remove', { shared: true }, (body) => void delete body.past[0].shared, {}, ['team'])).rejects.toBeInstanceOf(TeamAnswerNotSignedError);
  });

  it('gives a space to remove only once every identity it was given for was told to', async () => {
    const holders: FlowstaTeamSpaceHolders = {};
    noteTeamSpace(holders, 'one', await did(IDENTITY));
    noteTeamSpace(holders, 'one', await agent(IDENTITY, 9));
    noteTeamSpace(holders, 'two', await did(IDENTITY));
    noteTeamSpace(holders, 'one', await did(OTHER));
    expect(holders.one).toHaveLength(2);
    expect(() => noteTeamSpace(holders, 'one', 'someone')).toThrow();
    expect(() => noteTeamSpace(holders, 'one')).toThrow();
    for (const word of ['wait', 'copy', 'copy_and_remove']) expect(strikeTeamSpaces(holders, (await heard(word))[0])).toEqual([]);
    const [left] = await heard('remove');
    // Not on one that was put together.
    expect(strikeTeamSpaces(holders, { ...left } as FlowstaTeamLeft)).toEqual([]);
    expect(strikeTeamSpaces(holders, left)).toEqual(['two']);
    // Asked again: the other identity still needs it.
    expect(strikeTeamSpaces(holders, left)).toEqual(['two']);
    expect(holders).toEqual({ one: [toHex(await getPublicKeyAsync(OTHER))] });
    expect(() => void ((left as { do: string }).do = 'wait')).toThrow();
  });

  it('refuses an answer that was changed, or is not for this call', async () => {
    const changes: Array<(body: Json) => void | Promise<void>> = [
      (body) => void (body.past[0].do = 'remove'),
      (body) => void (body.past[0].team = 'another'),
      (body) => void (body.past[0].generation = 3),
      (body) => void body.past[0].spaces.push('three'),
      (body) => void (body.past[0].spaces = ['one,two']),
      (body) => void (body.past[0].spaces = []),
      (body) => void (body.past[0].ends -= 1),
      (body) => void (body.past[0].until = 5),
      (body) => void (body.past[0].shared = true),
      (body) => void (body.past[0].signed = null),
      (body) => void (body.past[0].signed.certificate = null),
      async (body) => void (body.past[0].signed.signer = await did(OTHER)),
      async (body) => void (body.past[0].signed.device_key = toHex(await getPublicKeyAsync(OTHER))),
      async (body) => void (body.past[0].signed.certificate = await certificate(OTHER)),
      async (body) => void (body.past[0] = await told('0'.repeat(64), 'wait')),
      async (body) => void body.past.push(await told('x', 'remove')),
      (body) => void (body.past[0] = null),
      (body) => void (body.past = 'none'),
      (body) => void (body.did = 'someone'),
    ];
    for (const [number, change] of changes.entries()) {
      await expect(heard('wait', {}, change), `change ${number}`).rejects.toBeInstanceOf(TeamAnswerNotSignedError);
    }
    await expect(heard('wait', {}, async (body) => void (body.did = await did(OTHER)))).rejects.toBeInstanceOf(IdentityMismatchError);
  });

  it('reads the certificate of the device that signed', async () => {
    // One that another device vouched for.
    expect(await heard('remove', { shown: await certificate(DEVICE, 'sign', Date.now() - 1000, OTHER) })).toHaveLength(1);
    const approved = await certificate(DEVICE, 'sign', Date.now() - 1000, OTHER);
    const bad: Json[] = [
      await certificate(DEVICE, 'login'),
      await certificate(DEVICE, 'sign,login'),
      await certificate(DEVICE, 'sign', Date.now() + 3600000),
      { ...(await certificate(DEVICE)), install_id: 'another' },
      { ...(await certificate(DEVICE)), identity: toBase64(await getPublicKeyAsync(OTHER)) },
      { ...approved, approval: { ...approved.approval, signature: toBase64(new Uint8Array(64)) } },
      { ...approved, approval: { ...approved.approval, certificate: await certificate(OTHER, 'sign') } },
    ];
    for (const [number, shown] of bad.entries()) {
      await expect(heard('remove', { shown }), `certificate ${number}`).rejects.toBeInstanceOf(TeamAnswerNotSignedError);
    }
  });

  it('counts for five minutes, whatever the clock does', async () => {
    for (const lasts of [-1000, 3600000]) await expect(heard('remove', { lasts })).rejects.toBeInstanceOf(TeamAnswerNotSignedError);
    const [left] = await heard('remove');
    const [now, steady] = [Date.now(), performance.now()];
    const at = (clock: number, passed: number) => {
      vi.spyOn(Date, 'now').mockReturnValue(now + clock);
      vi.spyOn(performance, 'now').mockReturnValue(steady + passed);
      const may = mayRemoveTeamData(left);
      vi.restoreAllMocks();
      return may;
    };
    expect([at(200000, 200000), at(301000, 10000), at(100000, 301000), at(-60000, 10000)]).toEqual([true, false, false, false]);
  });

  it('asks nothing without an identity, and says when the Vault is older', async () => {
    vault(() => json(200, {}));
    await expect(getFlowstaTeamsLeft({ clientId: 'app1', ipcUrl: IPC })).rejects.toMatchObject({ code: 'no_identity' });
    expect(sent).toHaveLength(0);
    vault(() => new Response('', { status: 404 }));
    await expect(getFlowstaTeamsLeft({ identity: await did(IDENTITY), clientId: 'app1', ipcUrl: IPC })).rejects.toMatchObject({ code: 'not_available' });
  });
});

describe('handOverFlowstaTeamCopy', () => {
  const data = 'what I added';
  const hashOf = async (words: string) => toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', text(words))));
  const keeps = (hash: string, size: number) =>
    vault(async (_, body) => {
      const ends = Date.now() + 300000;
      return json(200, { did: await did(IDENTITY), team: 'team', hash, size, ends, signed: await sign(`flowsta-team-copy:v1:app1:${body.nonce}:team:${await did(IDENTITY)}:${hash}:${size}:${ends}`) });
    });
  const give = async () => handOverFlowstaTeamCopy({ team: 'team', data, contentType: 'text/plain', identity: await did(IDENTITY), clientId: 'app1', ipcUrl: IPC });

  it('counts only when the Vault signs that it kept what was handed over', async () => {
    const hash = await hashOf(data);
    keeps(hash, 12);
    expect(await give()).toEqual({ team: 'team', hash, size: 12 });
    expect(sent[0]).toMatchObject({ path: '/team-copy', team: 'team', data_base64: btoa(data), content_type: 'text/plain' });
    keeps(await hashOf('something else'), 12);
    await expect(give()).rejects.toBeInstanceOf(TeamAnswerNotSignedError);
    keeps(hash, 11);
    await expect(give()).rejects.toBeInstanceOf(TeamAnswerNotSignedError);
  });

  it('takes text or bytes, and never none', async () => {
    keeps(await hashOf(''), 0);
    const options = { team: 'team', identity: await did(IDENTITY), clientId: 'app1', ipcUrl: IPC };
    for (const wrong of [Promise.resolve(data), { polls: [1] }, undefined, null, new Blob([data]), [1, 2]]) {
      await expect(handOverFlowstaTeamCopy({ ...options, data: wrong as unknown as string })).rejects.toBeInstanceOf(TypeError);
    }
    for (const none of ['', new Uint8Array(0)]) await expect(handOverFlowstaTeamCopy({ ...options, data: none })).rejects.toMatchObject({ code: 'empty_copy' });
    expect(sent).toHaveLength(0);
  });

  it('says why when none was kept', async () => {
    for (const [status, code] of [[404, 'no_copy_due'], [413, 'backup_too_large'], [503, 'not_kept']] as const) {
      vault(() => json(status, { error: code }));
      await expect(give()).rejects.toMatchObject({ code });
    }
  });
});

describe('what goes with a team', () => {
  it('says what was removed, with its count', async () => {
    vault((_, body) => (body.team === 'team' ? json(200, { noted: 2 }) : json(404, { error: 'no_such_team' })));
    const options = { spaces: ['one', 'two'], identity: await did(IDENTITY), clientId: 'app1', ipcUrl: IPC };
    expect(await flowstaTeamRemoved({ ...options, team: 'team', count: 41 })).toBe(2);
    expect(sent[0]).toMatchObject({ path: '/team-left', team: 'team', spaces: ['one', 'two'], count: 41 });
    await expect(flowstaTeamRemoved({ ...options, team: 'another' })).rejects.toBeInstanceOf(NoSuchTeamError);
  });

  it('says whether someone could make it then', async () => {
    const record = { who: 'a', power: 'app:polls:vote', at: 'p1', made: 5, generation: 1, notBefore: ['p0'], person: true };
    const ask = (records = [record, { who: 'b', at: 'p1', made: 5, generation: 1 }, record]) => couldInFlowstaTeam({ team: 'team', records, clientId: 'app1', ipcUrl: IPC });
    vault(() => json(200, { team: 'team', point: 'p2', answers: ['yes', 'no', 'a word of a later Vault'] }));
    expect(await ask()).toEqual({ point: 'p2', could: ['yes', 'no', 'not_known'] });
    const { notBefore, ...rest } = record;
    expect(sent[0].records[0]).toEqual({ ...rest, not_before: notBefore });
    expect(sent[0].records[1]).toEqual({ who: 'b', at: 'p1', made: 5, generation: 1, not_before: [], person: false });
    // Fewer answers than records: none of them is taken.
    await expect(ask([record])).rejects.toMatchObject({ code: 'team_could_failed' });
    vault(() => new Response('', { status: 404 }));
    await expect(ask()).rejects.toMatchObject({ code: 'not_available' });
  });

  it('a space carries its name, and a save the team it is of', async () => {
    vault(() => json(200, { team: 'team', app: 'polls', generation: 2, space: 'one', network_seed: 'ab'.repeat(32), key: toBase64(DEVICE) }));
    expect((await getFlowstaTeamSpace({ team: 'team', clientId: 'app1', ipcUrl: IPC })).space).toBe('one');
    vault((path) => (path === '/backup' ? json(409, { error: 'not_in_team' }) : json(200, {})));
    await expect(backupToVault({ clientId: 'app1', appName: 'Polls', team: 'team', ipcUrl: IPC }, { polls: [1] })).rejects.toBeInstanceOf(NotInTeamError);
    expect(sent.find((one) => one.path === '/backup')?.team).toBe('team');
  });
});
