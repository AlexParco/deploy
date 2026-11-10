import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  parseHostKey,
  fingerprint,
  hostKeyMatches,
  createHostVerifier,
  hostKeyAlgorithms,
  knownHostsLine,
  withKnownHostsFile,
} from '../dist/core/hostkey.js';
import { buildRsyncArgs, connect, pinnedHostKey } from '../dist/core/ssh.js';
import type { SSHConfig } from '../dist/core/ssh.js';
import { loadConfig } from '../dist/core/config.js';

// ─── Dummy keys, generated here: no real host is involved ────────────────────

/** SSH wire `string`: uint32 length + bytes. */
function sshString(data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  return Buffer.concat([length, data]);
}

/** A fresh ed25519 public key as the server would send it, and as a .pub line. */
function dummyEd25519(): { blob: Buffer; line: string } {
  const { publicKey } = generateKeyPairSync('ed25519');
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x as string, 'base64url');
  const blob = Buffer.concat([sshString(Buffer.from('ssh-ed25519')), sshString(raw)]);
  return { blob, line: `ssh-ed25519 ${blob.toString('base64')}` };
}

const A = dummyEd25519();
const B = dummyEd25519();

// ─── parseHostKey ────────────────────────────────────────────────────────────

test('a .pub line parses, comment included', () => {
  const key = parseHostKey(`  ${A.line} root@vps  \n`);
  assert.equal(key.type, 'ssh-ed25519');
  assert.ok(key.blob.equals(A.blob));
  assert.equal(key.base64, A.blob.toString('base64'));
});

test('an empty pin is an error, never "not pinned"', () => {
  // `host_key: ${SERVER_HOST_KEY}` with the secret unset interpolates to "".
  assert.throws(() => parseHostKey(''), /empty/);
  assert.throws(() => parseHostKey('   '), /empty/);
});

test('more than one line is refused', () => {
  assert.throws(() => parseHostKey(`${A.line}\n${B.line}`), /single line/);
});

test('a type without a key is refused', () => {
  assert.throws(() => parseHostKey('ssh-ed25519'), /must look like/);
});

test('an unknown key type is refused', () => {
  assert.throws(() => parseHostKey(`ssh-dss ${A.blob.toString('base64')}`), /unsupported key type/);
});

test('an ssh-keyscan line with its host field is refused, with a hint', () => {
  assert.throws(
    () => parseHostKey(`[192.0.2.10]:2359 ${A.line}`),
    /host name that\s+ssh-keyscan prints/,
  );
});

test('a key mangled in transit is refused', () => {
  const b64 = A.blob.toString('base64');
  assert.throws(() => parseHostKey(`ssh-ed25519 ${b64.slice(0, 20)}!!${b64.slice(20)}`), /base64/);
  assert.throws(() => parseHostKey(`ssh-ed25519 ${b64.slice(0, -4)}`), /malformed/);
});

test('the declared type must match the type inside the key data', () => {
  assert.throws(
    () => parseHostKey(`ecdsa-sha2-nistp256 ${A.blob.toString('base64')}`),
    /of type "ssh-ed25519"/,
  );
});

// ─── Comparison and verifier ─────────────────────────────────────────────────

test('the same key matches', () => {
  assert.equal(hostKeyMatches(A.blob, Buffer.from(A.blob)), true);
});

test('a different key of the same length does not match', () => {
  assert.equal(A.blob.length, B.blob.length);
  assert.equal(hostKeyMatches(A.blob, B.blob), false);
});

test('a different length or a non-buffer does not match (and does not throw)', () => {
  assert.equal(hostKeyMatches(A.blob, A.blob.subarray(1)), false);
  assert.equal(hostKeyMatches(A.blob, Buffer.alloc(0)), false);
  assert.equal(hostKeyMatches(A.blob, A.blob.toString('hex')), false);
  assert.equal(hostKeyMatches(A.blob, undefined), false);
});

test('the verifier accepts the pinned key', () => {
  const verifier = createHostVerifier(parseHostKey(A.line));
  assert.equal(verifier.verify(A.blob), true);
  assert.equal(verifier.rejected(), null);
});

test('the verifier rejects any other key and remembers its fingerprint', () => {
  const verifier = createHostVerifier(parseHostKey(A.line));
  assert.equal(verifier.verify(B.blob), false);
  assert.equal(verifier.rejected(), fingerprint(B.blob));
});

test('the verifier fails closed when handed something that is not a key', () => {
  const verifier = createHostVerifier(parseHostKey(A.line));
  assert.equal(verifier.verify('not a buffer'), false);
  assert.equal(verifier.rejected(), '(no key presented)');
});

test('fingerprints use the OpenSSH SHA256 format', () => {
  const expected = createHash('sha256').update(A.blob).digest('base64').replace(/=+$/, '');
  assert.equal(fingerprint(A.blob), `SHA256:${expected}`);
  assert.ok(!fingerprint(A.blob).endsWith('='));
});

test('only the pinned type is negotiated', () => {
  assert.deepEqual(hostKeyAlgorithms('ssh-ed25519'), ['ssh-ed25519']);
  assert.deepEqual(hostKeyAlgorithms('ecdsa-sha2-nistp256'), ['ecdsa-sha2-nistp256']);
  assert.deepEqual(hostKeyAlgorithms('ssh-rsa'), ['rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa']);
});

// ─── known_hosts ─────────────────────────────────────────────────────────────

test('port 22 is written as a plain host', () => {
  const key = parseHostKey(A.line);
  assert.equal(knownHostsLine('192.0.2.10', 22, key), `192.0.2.10 ssh-ed25519 ${key.base64}`);
});

test('any other port is written as [host]:port', () => {
  const key = parseHostKey(A.line);
  assert.equal(knownHostsLine('vps.example.com', 2359, key), `[vps.example.com]:2359 ssh-ed25519 ${key.base64}`);
  assert.equal(knownHostsLine('2001:db8::1', 2222, key), `[2001:db8::1]:2222 ssh-ed25519 ${key.base64}`);
});

test('a host that could inject known_hosts content is refused', () => {
  const key = parseHostKey(A.line);
  assert.throws(() => knownHostsLine('a\n* ssh-ed25519 AAAA', 22, key), /cannot be written/);
  assert.throws(() => knownHostsLine('a b', 22, key), /cannot be written/);
  assert.throws(() => knownHostsLine('a,*', 22, key), /cannot be written/);
  assert.throws(() => knownHostsLine('', 22, key), /cannot be written/);
});

test('an invalid port is refused', () => {
  const key = parseHostKey(A.line);
  assert.throws(() => knownHostsLine('h', 0, key), /port/);
  assert.throws(() => knownHostsLine('h', Number.NaN, key), /port/);
});

test('the temporary known_hosts is 0600, holds the line, and is removed afterwards', () => {
  let seen = '';
  const result = withKnownHostsFile('h ssh-ed25519 AAAA', (path) => {
    seen = path;
    assert.equal(readFileSync(path, 'utf-8'), 'h ssh-ed25519 AAAA\n');
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(statSync(dirname(path)).mode & 0o777, 0o700);
    return 42;
  });
  assert.equal(result, 42);
  assert.ok(seen);
  assert.equal(existsSync(seen), false);
  assert.equal(existsSync(dirname(seen)), false);
});

test('the temporary known_hosts is removed when the command fails', () => {
  let seen = '';
  assert.throws(() => withKnownHostsFile('x', (path) => {
    seen = path;
    throw new Error('rsync exploded');
  }), /rsync exploded/);
  assert.equal(existsSync(dirname(seen)), false);
});

// ─── rsync ───────────────────────────────────────────────────────────────────

const SERVER: SSHConfig = { host: '192.0.2.10', user: 'deploy', port: 2359 };

const sshCommandOf = (args: string[]) => args[args.indexOf('-e') + 1]!;

test('with a pin, rsync requires the host in the temporary known_hosts only', () => {
  const ssh = sshCommandOf(buildRsyncArgs(SERVER, '/l', '/r', [], null, '/tmp/kh dir/known_hosts'));
  assert.match(ssh, /-o StrictHostKeyChecking=yes/);
  assert.match(ssh, /-o UserKnownHostsFile='\/tmp\/kh dir\/known_hosts'/);
  assert.match(ssh, /-o GlobalKnownHostsFile=\/dev\/null/);
  assert.ok(!ssh.includes('accept-new'));
});

test('without a pin, rsync keeps the previous accept-new behavior', () => {
  const ssh = sshCommandOf(buildRsyncArgs(SERVER, '/l', '/r', [], null));
  assert.match(ssh, /StrictHostKeyChecking=accept-new/);
  assert.ok(!ssh.includes('UserKnownHostsFile'));
});

// ─── connect fails closed before touching the network ────────────────────────

test('pinnedHostKey: absent is null, empty throws', () => {
  assert.equal(pinnedHostKey(SERVER), null);
  assert.throws(() => pinnedHostKey({ ...SERVER, host_key: '' }), /empty/);
  assert.equal(pinnedHostKey({ ...SERVER, host_key: A.line })?.type, 'ssh-ed25519');
});

test('connect refuses a malformed pin instead of connecting unverified', async () => {
  // Rejects before any socket is opened (192.0.2.0/24 is TEST-NET anyway).
  await assert.rejects(connect({ ...SERVER, host_key: 'ssh-ed25519' }), /must look like/);
});

// ─── deploy.yml ──────────────────────────────────────────────────────────────

function project(hostKeyLine: string | null, secrets: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-hostkey-'));
  writeFileSync(join(dir, 'deploy.yml'), `
project: myapp
server:
  host: \${SERVER_HOST}
  port: \${SERVER_PORT}
${hostKeyLine === null ? '' : `  host_key: ${hostKeyLine}\n`}services:
  web:
    port: 3000
    domain: example.com
proxy:
  email: me@example.com
`);
  mkdirSync(join(dir, '.deploy'));
  writeFileSync(join(dir, '.deploy', 'secrets'), secrets);
  return dir;
}

test('host_key is interpolated like the other server fields', () => {
  const dir = project('${SERVER_HOST_KEY}', `SERVER_HOST=192.0.2.10\nSERVER_PORT=2359\nSERVER_HOST_KEY=${A.line} root@vps\n`);
  const config = loadConfig(dir);
  assert.equal(config.server.host_key, `${A.line} root@vps`);
  assert.ok(pinnedHostKey(config.server)!.blob.equals(A.blob));
});

test('host_key may be written literally', () => {
  const dir = project(A.line, 'SERVER_HOST=h\nSERVER_PORT=22\n');
  assert.equal(loadConfig(dir).server.host_key, A.line);
});

test('without host_key the config still loads (compatibility)', () => {
  const dir = project(null, 'SERVER_HOST=h\nSERVER_PORT=22\n');
  assert.equal(loadConfig(dir).server.host_key, undefined);
});

test('a declared host_key whose secret is empty stops at load time', () => {
  const dir = project('${SERVER_HOST_KEY}', 'SERVER_HOST=h\nSERVER_PORT=22\nSERVER_HOST_KEY=\n');
  assert.throws(() => loadConfig(dir), /server\.host_key: .*empty/);
});

test('a malformed host_key stops at load time', () => {
  const dir = project('${SERVER_HOST_KEY}', 'SERVER_HOST=h\nSERVER_PORT=22\nSERVER_HOST_KEY=ssh-ed25519 nope\n');
  assert.throws(() => loadConfig(dir), /server\.host_key/);
});

test('a host that cannot go into known_hosts stops at load time when pinned', () => {
  const dir = project(A.line, 'SERVER_HOST=bad host\nSERVER_PORT=22\n');
  assert.throws(() => loadConfig(dir), /cannot be written to known_hosts/);
});
