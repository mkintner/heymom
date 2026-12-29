// Local coturn for relay-path tests. Test-only static credentials; never used outside this machine.
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const TURN_NAME = 'heymom-media-test-turn';
export const TURN_PORT = Number(process.env.HEYMOM_TEST_TURN_PORT || 3478);
// Shared secret for coturn's REST credential mode, matching the app's TURN_SECRET. Local only.
export const TURN_SECRET = process.env.HEYMOM_TEST_TURN_SECRET || 'heymom-media-test-local-only';
const IMAGE = process.env.HEYMOM_TEST_TURN_IMAGE || 'coturn/coturn:4.6.3';

const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// Server env that makes /api/ice hand out credentials for this relay.
export function serverTurnEnv(transports = ['udp']) {
  return {
    TURN_URLS: transports.map((t) => `turn:127.0.0.1:${TURN_PORT}?transport=${t}`).join(','),
    TURN_SECRET,
    TURN_TTL_SECONDS: '600',
  };
}

export function turnRunning() {
  try { return docker('inspect', '-f', '{{.State.Status}}', TURN_NAME) === 'running'; } catch { return false; }
}

export function turnUp() {
  if (turnRunning()) return;
  try { docker('rm', '-f', TURN_NAME); } catch {}
  // Both test peers allocate on this one server, so relayed media stays inside the container;
  // only the TURN listening port needs publishing. Loopback/private peers are allowed because
  // the relay addresses are the container's own.
  docker('run', '-d', '--rm', '--name', TURN_NAME,
    '-p', `${TURN_PORT}:3478/udp`, '-p', `${TURN_PORT}:3478/tcp`,
    IMAGE,
    '-n', '--log-file=stdout', '--use-auth-secret', `--static-auth-secret=${TURN_SECRET}`,
    '--realm=heymom.test', '--no-tls', '--no-dtls', '--allow-loopback-peers',
    '--min-port=49160', '--max-port=49200', '--no-cli', '--fingerprint');
}

export function turnDown() { try { docker('rm', '-f', TURN_NAME); } catch {} }
export function turnPause() { docker('pause', TURN_NAME); }
export function turnUnpause() { docker('unpause', TURN_NAME); }
export function turnRestart() { docker('restart', '-t', '0', TURN_NAME); }
export function turnLogs(lines = 50) { try { return docker('logs', '--tail', String(lines), TURN_NAME); } catch (e) { return String(e); } }

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cmd = process.argv[2];
  if (cmd === 'up') { turnUp(); console.log(`coturn up on 127.0.0.1:${TURN_PORT}`); }
  else if (cmd === 'down') { turnDown(); console.log('coturn removed'); }
  else console.log('usage: node turn.mjs up|down');
}
