/**
 * Checks what a person's Vault signed for an app: made by their identity,
 * or by one of their devices, which then shows its certificate.
 *
 * The same checks as the `flowsta-certificates` crate. Whether a device was
 * taken off the identity since is not looked up here.
 */
import { verifyAsync } from '@noble/ed25519';

const REGISTER_PREFIX = 'flowsta-device-register:v1:';
/** The most devices that vouch for one another in one certificate. */
const MAX_CHAIN = 8;
/** How far the clocks of two devices may be apart. */
const CLOCK_ALLOWANCE_MS = 5 * 60 * 1000;

type Fields = Record<string, unknown>;

const fields = (value: unknown): Fields | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Fields) : null;

const sameBytes = (one: Uint8Array, other: Uint8Array): boolean =>
  one.length === other.length && one.every((byte, at) => byte === other[at]);

export const toHex = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

export const toBase64 = (bytes: Uint8Array): string => {
  let text = '';
  // In parts: a call takes only so many arguments.
  for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(text);
};

const fromHex = (text: unknown, length: number): Uint8Array | null =>
  typeof text === 'string' && text.length === length * 2 && /^[0-9a-f]*$/.test(text)
    ? Uint8Array.from(text.match(/../g) ?? [], (pair) => parseInt(pair, 16))
    : null;

const fromBase64 = (text: unknown, length: number): Uint8Array | null => {
  if (typeof text !== 'string') return null;
  try {
    const bytes = Uint8Array.from(atob(text), (one) => one.charCodeAt(0));
    // One spelling for the same bytes: it is part of what is signed.
    return bytes.length === length && toBase64(bytes) === text ? bytes : null;
  } catch {
    return null;
  }
};

/**
 * The key of an identity, written `did:flowsta:uhCAk...` or `uhCAk...`. The
 * last four of its 39 bytes say where it is in a network and are not
 * compared: two lines of Holochain write them in two ways.
 */
export function identityKey(identity: unknown): Uint8Array | null {
  if (typeof identity !== 'string') return null;
  const text = identity.replace(/^did:flowsta:/, '');
  if (!/^u[A-Za-z0-9_-]{52}$/.test(text)) return null;
  const raw = fromBase64(text.slice(1).replace(/-/g, '+').replace(/_/g, '/'), 39);
  return raw && raw[0] === 0x84 && raw[1] === 0x20 && raw[2] === 0x24 ? raw.slice(3, 35) : null;
}

export const sameIdentity = (one: unknown, other: unknown): boolean => {
  const [first, second] = [identityKey(one), identityKey(other)];
  return first !== null && second !== null && sameBytes(first, second);
};

async function signedBy(key: Uint8Array, signature: Uint8Array | null, text: string): Promise<boolean> {
  if (!signature) return false;
  return verifyAsync(signature, new TextEncoder().encode(text), key, { zip215: false }).catch(() => false);
}

interface Certificate {
  identity: Uint8Array;
  device: Uint8Array;
  capabilities: string[];
  issuedAt: number;
  statement: string;
  signature: Uint8Array | null;
  approval: unknown;
}

function certificateOf(value: unknown): Certificate | null {
  const one = fields(value);
  if (!one) return null;
  const [identity, device] = [fromBase64(one.identity, 32), fromBase64(one.device_key, 32)];
  const { install_id: id, capabilities: can, issued_at: issuedAt } = one;
  if (!identity || !device || typeof id !== 'string' || typeof can !== 'string') return null;
  if (typeof issuedAt !== 'number' || !Number.isSafeInteger(issuedAt) || issuedAt <= 0) return null;
  const capabilities = can.split(',');
  const sorted = capabilities.every((name, at) => /^[a-z]+$/.test(name) && (at === 0 || capabilities[at - 1] < name));
  if (!id || new TextEncoder().encode(id).length > 64 || id.includes(':') || can.length > 64 || !sorted) return null;
  return {
    identity,
    device,
    capabilities,
    issuedAt,
    statement: `${REGISTER_PREFIX}${one.identity}:${one.device_key}:${id}:${can}:${issuedAt}`,
    signature: fromBase64(one.identity_signature, 64),
    approval: one.approval ?? null,
  };
}

async function certificateHolds(certificate: Certificate, depth = 1): Promise<boolean> {
  if (depth > MAX_CHAIN) return false;
  if (!(await signedBy(certificate.identity, certificate.signature, certificate.statement))) return false;
  if (certificate.approval === null) return true;
  const approval = fields(certificate.approval);
  const approver = certificateOf(approval?.certificate);
  return (
    !!approval &&
    !!approver &&
    sameBytes(approver.identity, certificate.identity) &&
    !sameBytes(approver.device, certificate.device) &&
    approver.capabilities.includes('approve') &&
    approver.issuedAt <= certificate.issuedAt + CLOCK_ALLOWANCE_MS &&
    (await signedBy(approver.device, fromBase64(approval.signature, 64), certificate.statement)) &&
    (await certificateHolds(approver, depth + 1))
  );
}

/**
 * Why `text` is not signed by `did`, or `null` when it is. `signed` is the
 * signature as a Vault writes it.
 */
export async function whyNotSigned(text: string, did: string, signed: unknown): Promise<string | null> {
  const one = fields(signed);
  const identity = identityKey(did);
  if (!one || !identity) return 'it is not signed';
  if (one.signer !== did) return 'someone else signed it';
  const at = one.at;
  if (typeof at !== 'number' || !Number.isSafeInteger(at)) return 'its signature has no time';
  const given = one.device_key ?? null;
  const signer = given === null ? identity : fromHex(given, 32);
  if (!signer) return 'its device key does not read';
  if (!(await signedBy(signer, fromHex(one.signature, 64), text))) return 'the signature does not match';
  if (sameBytes(signer, identity)) return null;
  const certificate = certificateOf(one.certificate);
  if (!certificate) return 'the device that signed shows no certificate';
  if (!sameBytes(certificate.identity, identity)) return 'the certificate is for another identity';
  if (!sameBytes(certificate.device, signer)) return 'the certificate is for another device';
  if (!certificate.capabilities.includes('sign')) return 'the device is not allowed to do this';
  if (at + CLOCK_ALLOWANCE_MS < certificate.issuedAt) return "dated before the device's certificate was issued";
  return (await certificateHolds(certificate)) ? null : 'the certificate does not hold';
}
