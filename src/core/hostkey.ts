import { createHash, timingSafeEqual } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Server identity pinning.
 *
 * Public-key client authentication proves who WE are to the server; it says
 * nothing about who the server is. An impostor at the server's address simply
 * accepts our key, and from then on receives every command and every secret the
 * deploy sends. The only thing that authenticates the server is its host key,
 * so `server.host_key` pins it and the connection is refused if the key the
 * server presents is a different one.
 */

/** Host key types an OpenSSH server offers and ssh2 can verify. */
const HOST_KEY_TYPES = [
  'ssh-ed25519',
  'ecdsa-sha2-nistp256',
  'ecdsa-sha2-nistp384',
  'ecdsa-sha2-nistp521',
  'ssh-rsa',
] as const;

export type HostKeyType = typeof HOST_KEY_TYPES[number];

export interface PinnedHostKey {
  type: HostKeyType;
  /** The key blob in SSH wire format: what the server sends during key exchange. */
  blob: Buffer;
  /** The same blob in base64, as it appears in known_hosts and in `*.pub`. */
  base64: string;
}

function isHostKeyType(value: string): value is HostKeyType {
  return (HOST_KEY_TYPES as readonly string[]).includes(value);
}

/**
 * Splits a key blob into its SSH `string`s (uint32 length + bytes), or null if
 * the blob is not exactly a sequence of them (truncated, trailing bytes).
 */
function sshStrings(blob: Buffer): Buffer[] | null {
  const parts: Buffer[] = [];
  let offset = 0;
  while (offset < blob.length) {
    if (offset + 4 > blob.length) return null;
    const length = blob.readUInt32BE(offset);
    offset += 4;
    if (offset + length > blob.length) return null;
    parts.push(blob.subarray(offset, offset + length));
    offset += length;
  }
  return parts;
}

/** Fields of a well-formed public key blob: type + key material. */
const BLOB_FIELDS: Record<HostKeyType, number> = {
  'ssh-ed25519': 2,          // type, 32-byte key
  'ecdsa-sha2-nistp256': 3,  // type, curve, point
  'ecdsa-sha2-nistp384': 3,
  'ecdsa-sha2-nistp521': 3,
  'ssh-rsa': 3,              // type, e, n
};

/**
 * Parses a public host key line: `<type> <base64> [comment]`.
 *
 * That is the format of `/etc/ssh/ssh_host_ed25519_key.pub` on the server and of
 * each `ssh-keyscan` line minus its leading host field. The host field is not
 * accepted on purpose: the host comes from `server.host`, and a pinned value
 * that also carries a host would be two sources for the same fact.
 *
 * Fails with an explicit error rather than returning something partial: a pin
 * that does not parse must never degrade into "not pinned".
 */
export function parseHostKey(line: string): PinnedHostKey {
  const trimmed = line.trim();
  if (trimmed === '') {
    throw new Error(
      'server.host_key is empty. Set it to the server\'s public host key, e.g. ' +
      '"ssh-ed25519 AAAA...", or remove the field.',
    );
  }
  if (/[\r\n]/.test(trimmed)) {
    throw new Error('server.host_key must be a single key on a single line.');
  }

  const [type, base64] = trimmed.split(/\s+/);
  if (!type || !base64) {
    throw new Error(
      'server.host_key must look like "<type> <base64-key>", e.g. "ssh-ed25519 AAAA...".',
    );
  }
  if (!isHostKeyType(type)) {
    throw new Error(
      `server.host_key has an unsupported key type "${type}". Expected one of: ` +
      `${HOST_KEY_TYPES.join(', ')}. (Do not include the host name that ` +
      `ssh-keyscan prints at the start of the line.)`,
    );
  }

  // Buffer.from(…, 'base64') silently skips characters it does not understand,
  // so a key mangled while copying would still "decode". Round-tripping catches it.
  const blob = Buffer.from(base64, 'base64');
  if (blob.length === 0 || blob.toString('base64') !== base64) {
    throw new Error('server.host_key: the key is not valid base64 (was it truncated when copied?).');
  }

  // A truncated key could still be valid base64; it would then never match and
  // every deploy would fail with a misleading "mismatch". Check its structure.
  const fields = sshStrings(blob);
  const embedded = fields?.[0]?.toString('latin1');
  if (fields && embedded !== undefined && embedded !== type && isHostKeyType(embedded)) {
    throw new Error(
      `server.host_key: the key data is of type "${embedded}", but the line says ` +
      `"${type}". The line was probably assembled from two different keys.`,
    );
  }
  if (
    !fields ||
    embedded !== type ||
    fields.length !== BLOB_FIELDS[type] ||
    (type === 'ssh-ed25519' && fields[1]!.length !== 32)
  ) {
    throw new Error('server.host_key: the key data is malformed (was it truncated when copied?).');
  }

  return { type, blob, base64 };
}

/** OpenSSH-style fingerprint (`SHA256:…`), for error messages and logs. */
export function fingerprint(blob: Buffer): string {
  return 'SHA256:' + createHash('sha256').update(blob).digest('base64').replace(/=+$/, '');
}

/**
 * Compares the presented key with the pinned one in constant time.
 *
 * timingSafeEqual requires equal lengths, so the length check comes first; the
 * length of a public key is not a secret, only the comparison of its bytes is
 * made constant-time.
 */
export function hostKeyMatches(pinned: Buffer, presented: unknown): boolean {
  if (!Buffer.isBuffer(presented)) return false;
  if (presented.length !== pinned.length) return false;
  return timingSafeEqual(presented, pinned);
}

export interface HostVerifier {
  /** Passed to ssh2 as `hostVerifier`. Returns false (reject) on any mismatch. */
  verify: (key: unknown) => boolean;
  /** Fingerprint of the last rejected key, or null if nothing was rejected. */
  rejected: () => string | null;
}

/**
 * Builds the ssh2 `hostVerifier` for a pinned key.
 *
 * ssh2 calls it during key exchange, before user authentication and therefore
 * before any command or secret can be sent; returning false aborts the
 * handshake. It remembers what it rejected so the caller can explain the
 * failure instead of surfacing ssh2's generic "Host denied".
 */
export function createHostVerifier(pinned: PinnedHostKey): HostVerifier {
  let rejectedFingerprint: string | null = null;

  return {
    verify(key: unknown): boolean {
      if (hostKeyMatches(pinned.blob, key)) return true;
      rejectedFingerprint = Buffer.isBuffer(key) ? fingerprint(key) : '(no key presented)';
      return false;
    },
    rejected: () => rejectedFingerprint,
  };
}

/**
 * The algorithms ssh2 should negotiate for a pinned key.
 *
 * A server usually has several host keys (ed25519, ecdsa, rsa). If the client
 * negotiated a type other than the pinned one, the server would present a
 * different — legitimate — key and the deploy would fail for no reason. Asking
 * only for the pinned type makes the server present exactly the pinned key.
 * An RSA key signs with rsa-sha2-* (ssh-rsa is the key type, SHA-1 the legacy
 * signature).
 */
export function hostKeyAlgorithms(type: HostKeyType): string[] {
  return type === 'ssh-rsa' ? ['rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa'] : [type];
}

/**
 * Hosts that can be written into known_hosts as-is: names, IPv4, IPv6.
 *
 * `server.host` is interpolated from secrets and may contain anything,
 * including a newline that would add a line of its own to the file. Anything
 * outside this set is refused instead of written.
 */
const SAFE_HOST = /^[A-Za-z0-9._:-]+$/;

/**
 * One known_hosts line for the pinned key.
 *
 * OpenSSH looks a host up as `host` on port 22 and as `[host]:port` on any
 * other port; a line in the wrong form simply does not match and the
 * connection is refused.
 */
export function knownHostsLine(host: string, port: number, key: PinnedHostKey): string {
  if (!SAFE_HOST.test(host)) {
    throw new Error(`server.host "${host}" cannot be written to known_hosts (unexpected characters).`);
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`server.port ${port} is not a valid TCP port.`);
  }

  const name = port === 22 ? host : `[${host}]:${port}`;
  return `${name} ${key.type} ${key.base64}`;
}

/**
 * Runs `fn` with a temporary known_hosts file holding `line`.
 *
 * The directory comes from mkdtemp (0700) and the file is created 0600; both
 * are removed afterwards, also when `fn` throws. The file only holds a public
 * key, but nothing else on the machine should be able to swap it while ssh
 * reads it.
 *
 * `fn` must be synchronous (execFileSync): the file is gone as soon as it returns.
 */
export function withKnownHostsFile<T>(line: string, fn: (path: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-known-hosts-'));
  try {
    const path = join(dir, 'known_hosts');
    writeFileSync(path, line + '\n', { mode: 0o600, flag: 'wx' });
    return fn(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
