import { NodeSSH } from 'node-ssh';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { shQuote, shJoin } from './sh.js';
import {
  parseHostKey,
  fingerprint,
  createHostVerifier,
  hostKeyAlgorithms,
  knownHostsLine,
  withKnownHostsFile,
} from './hostkey.js';
import type { PinnedHostKey } from './hostkey.js';
import { log } from '../utils/logger.js';

export interface SSHConfig {
  host: string;
  user: string;
  port: number;
  key?: string;
  /** The server's public host key (`ssh-ed25519 AAAA...`). See hostkey.ts. */
  host_key?: string;
}

let connection: NodeSSH | null = null;
let warnedUnverified = false;

/**
 * The pinned host key, or null when the project does not pin one.
 *
 * Absent means "not pinned", and keeps working as before, loudly. Present but
 * empty or malformed is an error: a project that declared a pin must never
 * silently fall back to trusting whoever answers.
 */
export function pinnedHostKey(config: SSHConfig): PinnedHostKey | null {
  if (config.host_key === undefined) return null;
  return parseHostKey(config.host_key);
}

function warnUnverified(config: SSHConfig): void {
  // Once per process: `setup` reconnects after installing Docker.
  if (warnedUnverified) return;
  warnedUnverified = true;
  log.warn(
    `SERVER IDENTITY NOT VERIFIED: deploy.yml has no server.host_key, so any ` +
    `machine answering at ${config.host}:${config.port} is accepted and receives ` +
    `every command and secret of this deploy. Pin the key: on the server, ` +
    `\`cat /etc/ssh/ssh_host_ed25519_key.pub\`, and set server.host_key to ` +
    `"ssh-ed25519 AAAA..." (see Security in the README).`,
  );
}

export class HostKeyMismatchError extends Error {
  constructor(config: SSHConfig, expected: PinnedHostKey, presented: string) {
    super(
      `HOST KEY MISMATCH for ${config.host}:${config.port}. Aborted before ` +
      `authenticating: no command and no secret was sent.\n` +
      `  expected (server.host_key): ${expected.type} ${fingerprint(expected.blob)}\n` +
      `  presented by the server:    ${presented}\n` +
      `Either the server was reinstalled or its keys rotated (update ` +
      `server.host_key after checking the new key ON the server), or someone ` +
      `is intercepting the connection. Do not just copy the presented key.`,
    );
    this.name = 'HostKeyMismatchError';
  }
}

function findSSHKey(explicit?: string): string {
  if (explicit) {
    const abs = resolve(explicit.replace('~', homedir()));
    if (!existsSync(abs)) throw new Error(`SSH key not found: ${abs}`);
    return abs;
  }

  const candidates = ['id_ed25519', 'id_rsa'];
  for (const name of candidates) {
    const keyPath = resolve(homedir(), '.ssh', name);
    if (existsSync(keyPath)) return keyPath;
  }

  throw new Error(
    'No SSH key found. Point to one in deploy.yml:\n' +
    '  server:\n' +
    '    key: ~/.ssh/my_key'
  );
}

export async function connect(config: SSHConfig): Promise<NodeSSH> {
  if (connection?.isConnected()) return connection;

  const ssh = new NodeSSH();

  // Verification goes into every connection attempt (agent and key file alike):
  // ssh2 calls hostVerifier during key exchange, before user authentication, so
  // a mismatch aborts before any command or secret leaves this machine.
  const pinned = pinnedHostKey(config);
  const verifier = pinned ? createHostVerifier(pinned) : null;
  if (!pinned) warnUnverified(config);

  const hostCheck = pinned && verifier
    ? {
        hostVerifier: verifier.verify,
        algorithms: { serverHostKey: hostKeyAlgorithms(pinned.type) },
      }
    : {};

  /** Turns ssh2's generic "Host denied" into an error that says what happened. */
  const explain = (err: unknown): unknown => {
    const rejected = verifier?.rejected();
    if (pinned && rejected) return new HostKeyMismatchError(config, pinned, rejected);
    // Only the pinned type is negotiated, so a server without a key of that type
    // fails here, also before authenticating.
    if (pinned && /no matching host key format/i.test((err as Error)?.message ?? '')) {
      return new HostKeyMismatchError(config, pinned, `no ${pinned.type} host key offered`);
    }
    return err;
  };

  // El handshake desde un runner de CI a un VPS puede ser LENTO —segundos, no
  // milisegundos, por latencia/pérdida en el camino—, y el openssh lo completa
  // igual. El default anterior de 10s cortaba justo esos casos: el deploy moría
  // con "Timed out while waiting for handshake" en Actions aunque `ssh` a mano
  // desde el mismo runner conectara bien. 30s tolera el handshake lento sin
  // colgar de más un deploy interactivo cuando el server no responde.
  const readyTimeout = 30_000;

  // El agente sólo aporta si EXISTE (dev con ssh-agent, para keys con passphrase).
  // En CI no hay `SSH_AUTH_SOCK`, y probarlo igual —con `agent: undefined`— es un
  // handshake entero sin método de auth que gasta el presupuesto antes de llegar
  // a la key. Si no hay agente, se va derecho a la key.
  if (process.env.SSH_AUTH_SOCK) {
    try {
      await ssh.connect({
        host: config.host,
        username: config.user,
        port: config.port,
        agent: process.env.SSH_AUTH_SOCK,
        readyTimeout,
        ...hostCheck,
      });
      connection = ssh;
      return ssh;
    } catch (err) {
      // A host key mismatch is not an auth problem: retrying with the key file
      // would only hit the same impostor again.
      const explained = explain(err);
      if (explained instanceof HostKeyMismatchError) throw explained;
      // El agente no resolvió (sin la key cargada, o el server la rechazó): se
      // cae a leer el archivo de key directamente, abajo.
    }
  }

  const keyPath = findSSHKey(config.key);
  try {
    await ssh.connect({
      host: config.host,
      username: config.user,
      port: config.port,
      privateKeyPath: keyPath,
      readyTimeout,
      ...hostCheck,
    });
  } catch (err) {
    throw explain(err);
  }

  connection = ssh;
  return ssh;
}

export async function exec(
  ssh: NodeSSH,
  command: string,
  opts?: { cwd?: string; stream?: boolean; stdin?: string },
): Promise<string> {
  if (opts?.stream) {
    const result = await ssh.execCommand(command, {
      cwd: opts.cwd,
      onStdout: (chunk) => process.stdout.write(chunk),
      onStderr: (chunk) => process.stderr.write(chunk),
    });
    return result.stdout;
  }

  // stdin travels over the SSH channel, not through argv: this is how secrets
  // reach the server without showing up in `ps` or in the sudo log.
  const result = await ssh.execCommand(command, { cwd: opts?.cwd, stdin: opts?.stdin });

  if (result.code !== 0 && result.code !== null) {
    throw new Error(`Command failed (exit ${result.code}): ${command}\n${result.stderr}`);
  }

  return result.stdout.trim();
}

export async function disconnect(): Promise<void> {
  if (connection?.isConnected()) {
    connection.dispose();
    connection = null;
  }
}

/**
 * Builds the argument list for rsync.
 *
 * Separate from running it so the arguments can be asserted on: this is the one
 * place where a path or an exclude could be mistaken for a flag.
 *
 * The arguments go to execFileSync without a shell, so they reach the process
 * verbatim — an exclude or a path containing spaces or quotes cannot turn into
 * another command. Only sshCommand needs quoting, because rsync hands that one
 * to a shell of its own.
 *
 * With a pinned host key, `knownHostsPath` is a file holding only that key and
 * ssh must find the server in it (StrictHostKeyChecking=yes). The global
 * known_hosts is disabled too, so the pinned key is the only one accepted.
 * Options given with -o win over ~/.ssh/config, so a `StrictHostKeyChecking no`
 * there cannot undo this. Without a pin it stays at accept-new, as before.
 */
export function buildRsyncArgs(
  config: SSHConfig,
  localDir: string,
  remoteDir: string,
  excludes: string[],
  keyPath: string | null,
  knownHostsPath: string | null = null,
): string[] {
  const hostKeyOptions = knownHostsPath
    ? [
        '-o StrictHostKeyChecking=yes',
        `-o UserKnownHostsFile=${shQuote(knownHostsPath)}`,
        '-o GlobalKnownHostsFile=/dev/null',
      ]
    : ['-o StrictHostKeyChecking=accept-new'];

  const sshCommand = shJoin([
    'ssh',
    keyPath ? `-i ${shQuote(keyPath)}` : '',
    `-p ${config.port}`,
    ...hostKeyOptions,
  ]);

  return [
    '-az',
    '--delete',
    ...excludes.map(exclude => `--exclude=${exclude}`),
    '-e', sshCommand,
    `${localDir}/`,
    `${config.user}@${config.host}:${remoteDir}/`,
  ];
}

export async function rsync(
  config: SSHConfig,
  localDir: string,
  remoteDir: string,
  excludes: string[] = [],
): Promise<void> {
  const { execFileSync } = await import('node:child_process');

  const keyPath = config.key ? findSSHKey(config.key) : null;
  const pinned = pinnedHostKey(config);
  // Built outside the try below, so a host that cannot be pinned reports its own
  // error instead of a bare "rsync failed".
  const pinnedLine = pinned ? knownHostsLine(config.host, config.port, pinned) : null;

  const run = (knownHostsPath: string | null) => {
    const args = buildRsyncArgs(config, localDir, remoteDir, excludes, keyPath, knownHostsPath);
    execFileSync('rsync', args, { stdio: 'pipe', timeout: 300_000 });
  };

  try {
    if (pinnedLine) {
      withKnownHostsFile(pinnedLine, run);
    } else {
      warnUnverified(config);
      run(null);
    }
  } catch (err) {
    // execSync/execFileSync throw an error with a useless message ("Command
    // failed"); rsync's actual reason is in stderr.
    const stderr = (err as { stderr?: Buffer }).stderr?.toString().trim();
    throw new Error(`rsync failed${stderr ? `:\n${stderr}` : ''}`);
  }
}
