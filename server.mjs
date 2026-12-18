import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { readFile, realpath } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRoomStore, roomOptionsFromEnv, RoomError } from './rooms.mjs';

const bodyLimit = 64 * 1024;
const queueLimit = 128;
const mime = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.avif': 'image/avif', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
};

class HttpError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

function json(response, status, data) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Robots-Tag': 'noindex',
  }).end(JSON.stringify(data));
}

async function readBody(request) {
  const bytes = Number(request.headers['content-length'] ?? 0);
  if (bytes > bodyLimit) throw new HttpError(413, 'payload_too_large');
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > bodyLimit) {
      request.resume();
      throw new HttpError(413, 'payload_too_large');
    }
    chunks.push(chunk);
  }
  if (!size) return {};
  if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
    throw new HttpError(415, 'unsupported_media_type');
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks));
  } catch {
    throw new HttpError(400, 'bad_request');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'bad_request');
  }
  return body;
}

function validateSignal({ type, data }, role) {
  switch (type) {
    case 'offer':
    case 'answer':
      return data?.type === type && typeof data.sdp === 'string';
    case 'candidate':
      return typeof data?.candidate === 'string'
        && (data.sdpMid == null || typeof data.sdpMid === 'string')
        && (data.sdpMLineIndex == null || Number.isSafeInteger(data.sdpMLineIndex))
        && (data.usernameFragment == null || typeof data.usernameFragment === 'string');
    case 'restart':
      return role === 'guest' && data === null;
    default:
      return false;
  }
}

function counter(value) {
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number)) throw new HttpError(400, 'bad_request');
  return number;
}

function waitForChange(queue, participantId, response, timeout) {
  // A retry can reach us before the disconnected request's socket closes.
  // Complete the older request so each participant holds at most one timer.
  queue.waiters.get(participantId)?.();
  return new Promise(resolve => {
    const timer = setTimeout(finish, timeout);
    function finish() {
      clearTimeout(timer);
      response.off('close', finish);
      queue.waiters.delete(participantId);
      resolve();
    }
    queue.waiters.set(participantId, finish);
    response.once('close', finish);
  });
}

function parseUrls(value, allowed) {
  const urls = (value ?? '').split(',').map(url => url.trim()).filter(Boolean);
  if (urls.some(url => !allowed.test(url))) throw new Error('Invalid ICE server URL configuration');
  return urls;
}

function rateLimitKey(address) {
  if (isIP(address) !== 6) return address;
  const [left, right] = new URL(`http://[${address.split('%')[0]}]`).hostname.slice(1, -1).split('::');
  const prefix = left ? left.split(':') : [];
  if (right !== undefined) {
    const suffix = right ? right.split(':') : [];
    prefix.push(...Array(8 - prefix.length - suffix.length).fill('0'), ...suffix);
  }
  return `${prefix.slice(0, 4).join(':')}::/64`;
}

function iceConfig(env) {
  const stun = parseUrls(env.STUN_URLS, /^stuns?:[^\s]+$/);
  const turn = parseUrls(env.TURN_URLS, /^turns?:[^\s]+$/);
  const secret = env.TURN_SECRET;
  const ttl = Number(env.TURN_TTL_SECONDS ?? 600);
  if (Boolean(turn.length) !== Boolean(secret) || !Number.isInteger(ttl) || ttl < 60 || ttl > 3600) {
    throw new Error('Invalid TURN configuration');
  }
  return participantId => {
    const iceServers = stun.length ? [{ urls: stun }] : [];
    if (!turn.length) return { iceServers, expiresAt: null };
    const expiry = Math.floor(Date.now() / 1000) + ttl;
    const username = `${expiry}:${participantId}`;
    const credential = createHmac('sha1', secret).update(username).digest('base64');
    iceServers.push({ urls: turn, username, credential });
    return { iceServers, expiresAt: expiry * 1000 };
  };
}

async function serveStatic(request, response, pathname, root) {
  let path;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    throw new HttpError(400, 'bad_request');
  }
  if (path === '/') path = '/index.html';
  const type = mime[extname(path).toLowerCase()];
  const filename = resolve(root, '.' + path);
  if (!type || !filename.startsWith(root + sep) || path.split('/').some(part => part.startsWith('.'))) {
    throw new HttpError(404, 'not_found');
  }
  let bytes;
  try {
    const canonicalRoot = await realpath(root);
    const canonicalFile = await realpath(filename);
    if (!canonicalFile.startsWith(canonicalRoot + sep)) throw new HttpError(404, 'not_found');
    bytes = await readFile(canonicalFile);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EISDIR'].includes(error.code)) throw new HttpError(404, 'not_found');
    throw error;
  }
  response.writeHead(200, { 'Content-Type': type, 'Content-Length': bytes.length });
  response.end(request.method === 'HEAD' ? undefined : bytes);
}

export function createHeyMomServer({
  env = process.env,
  rooms = createRoomStore(roomOptionsFromEnv(env)),
  staticRoot = fileURLToPath(new URL('./public', import.meta.url)),
} = {}) {
  const makeIce = iceConfig(env);
  const proxyIp = env.TRUSTED_PROXY_IP?.trim();
  if (proxyIp && !isIP(proxyIp)) throw new Error('Invalid TRUSTED_PROXY_IP configuration');
  const socketIp = address => address?.replace(/^::ffff:(?=\d)/i, '');
  const trustedProxy = socketIp(proxyIp);
  const origin = env.PUBLIC_ORIGIN && new URL(env.PUBLIC_ORIGIN).origin;
  const queues = new Map();
  const watchMs = Math.min(2500, Number(env.ROOM_RECONNECT_GRACE_MS ?? 90000) / 2);
  function queueFor(roomId) {
    if (!queues.has(roomId)) queues.set(roomId, {
      cursor: 0, dropped: new Map(), rates: new Map(), signals: [],
      revision: 0, waiters: new Map(),
    });
    return queues.get(roomId);
  }
  // The revision also catches changes between successive requests, even
  // before the first offer or candidate advances the signaling cursor.
  function roomChanged({ roomId }) {
    const queue = queues.get(roomId);
    if (!queue) return;
    queue.revision++;
    for (const wake of queue.waiters.values()) wake();
  }
  for (const event of ['join-requested', 'guest-admitted', 'guest-denied', 'share-changed', 'participant-left']) {
    rooms.on(event, roomChanged);
  }
  rooms.on('room-closed', ({ roomId }) => {
    roomChanged({ roomId });
    queues.delete(roomId);
  });
  rooms.on('participant-left', ({ roomId, participantId }) => {
    const queue = queues.get(roomId);
    if (!queue) return;
    queue.signals = queue.signals.filter(signal => signal.from !== participantId && signal.to !== participantId);
    queue.dropped.delete(participantId);
    queue.rates.delete(participantId);
  });

  const server = createServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), display-capture=(self)');
    try {
      const url = new URL(request.url, 'http://localhost');
      const path = url.pathname;
      const method = request.method;
      if (path === '/healthz' && method === 'GET') {
        return json(response, 200, { status: 'ok', version: env.RELEASE_VERSION || '0.8.0' });
      }
      if (!path.startsWith('/api/')) {
        if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'method_not_allowed');
        return await serveStatic(request, response, path, resolve(staticRoot));
      }

      const source = request.headers.origin;
      const sameOrigin = origin ? source === origin
        : source === `http://${request.headers.host}` || source === `https://${request.headers.host}`;
      if ((source && !sameOrigin) || request.headers['sec-fetch-site'] === 'cross-site') {
        throw new HttpError(403, 'forbidden');
      }
      if (method !== 'GET' && method !== 'POST') throw new HttpError(405, 'method_not_allowed');

      // Read the body before authenticating. Membership may change while it arrives.
      const body = method === 'POST' ? await readBody(request) : {};
      if (method === 'POST' && (path === '/api/rooms' || path === '/api/rooms/join')) {
        const forwarded = request.headers['cf-connecting-ip'];
        const peerIp = socketIp(request.socket.remoteAddress);
        const clientIp = env.TRUST_CF_CONNECTING_IP === '1' && trustedProxy && peerIp === trustedProxy
          && typeof forwarded === 'string' && isIP(forwarded) ? socketIp(forwarded) : peerIp;
        const clientKey = rateLimitKey(clientIp);
        if (path.endsWith('/join') && typeof body.code !== 'string') throw new HttpError(400, 'bad_request');
        const result = path === '/api/rooms' ? rooms.createRoom({ clientKey })
          : rooms.requestJoin({ code: body.code, clientKey });
        return json(response, 200, result);
      }

      const credential = /^Bearer ([A-Za-z0-9_-]+)$/i.exec(request.headers.authorization ?? '')?.[1];
      const member = credential ? rooms.authenticate(credential) : null;
      if (!member) throw new HttpError(401, 'unauthorized');
      rooms.touch(credential);
      const view = rooms.getRoomView(credential);
      const peer = view.participants.find(participant =>
        participant.participantId !== member.participantId && participant.status === 'admitted');
      const active = member.status === 'admitted' && view.state === 'active' && peer;
      let result;
      switch (`${method} ${path}`) {
        case 'GET /api/room':
          result = view;
          break;
        case 'POST /api/room/approve':
        case 'POST /api/room/deny':
          if (typeof body.participantId !== 'string') throw new HttpError(400, 'bad_request');
          result = path.endsWith('/approve')
            ? rooms.approveGuest({ credential, participantId: body.participantId })
            : rooms.denyGuest({ credential, participantId: body.participantId });
          break;
        case 'POST /api/room/reissue':
          result = rooms.reissueCode({ credential });
          roomChanged(member);
          break;
        case 'POST /api/room/leave':
          rooms.leave(credential);
          result = { ok: true };
          break;
        case 'POST /api/room/share/claim':
          if (!active) throw new HttpError(403, 'forbidden');
          result = rooms.claimShare(credential);
          break;
        case 'POST /api/room/share/release':
          rooms.releaseShare(credential);
          result = { sharer: rooms.getRoomView(credential).sharer };
          break;
        case 'GET /api/ice':
          if (!active) throw new HttpError(403, 'forbidden');
          result = makeIce(member.participantId);
          break;
        case 'POST /api/signals': {
          if (!active) throw new HttpError(403, 'forbidden');
          if (!validateSignal(body, member.role)) throw new HttpError(400, 'invalid_signal');
          const queue = queueFor(member.roomId);
          const now = Date.now();
          let rate = queue.rates.get(member.participantId);
          if (!rate || rate.until <= now) {
            rate = { count: 0, until: now + 10_000 };
            queue.rates.set(member.participantId, rate);
          }
          if (rate.count >= 160) {
            const error = new HttpError(429, 'rate_limited');
            error.retryAfterMs = rate.until - now;
            throw error;
          }
          rate.count++;
          queue.signals.push({
            id: ++queue.cursor, type: body.type, data: body.data,
            from: member.participantId, to: peer.participantId,
          });
          if (queue.signals.length > queueLimit) {
            const oldest = queue.signals.shift();
            queue.dropped.set(oldest.to, oldest.id);
          }
          queue.waiters.get(peer.participantId)?.();
          result = { ok: true };
          break;
        }
        case 'GET /api/signals': {
          const params = url.searchParams;
          const after = counter(params.get('after') ?? '0');
          const watch = params.get('watch') === '1';
          const rev = watch && params.has('rev') ? counter(params.get('rev')) : null;
          const queue = queueFor(member.roomId);
          let room = view;
          if (rev === queue.revision && after === queue.cursor) {
            const timeout = active ? Math.min(watchMs, view.callEndsAt - view.serverNow) : watchMs;
            await waitForChange(queue, member.participantId, response, timeout);
            if (response.destroyed) return;
            // getRoomView authenticates again, enforcing expiry and revocation
            // before we can return a single signal from the updated queue.
            room = rooms.getRoomView(credential);
          }
          const cursor = queue.cursor;
          const reset = after > cursor || after < (queue.dropped.get(member.participantId) ?? 0);
          const signals = room.state === 'active' && room.you.status === 'admitted' && !reset
            ? queue.signals.filter(signal => signal.to === member.participantId && signal.id > after)
              .map(({ to, ...signal }) => signal)
            : [];
          result = { room, cursor, signals, reset };
          if (watch) result.revision = queue.revision;
          break;
        }
        default:
          throw new HttpError(404, 'not_found');
      }
      return json(response, 200, result);
    } catch (error) {
      if (response.destroyed) return;
      if (error instanceof RoomError || error instanceof HttpError) {
        const result = error instanceof RoomError ? error.toJSON() : { error: error.code };
        if (Number.isFinite(error.retryAfterMs)) {
          result.retryAfterMs = error.retryAfterMs;
          response.setHeader('Retry-After', Math.ceil(error.retryAfterMs / 1000));
        }
        return json(response, error.status, result);
      }
      return json(response, 500, { error: 'internal_error' });
    }
  });
  rooms.start();
  server.on('close', () => rooms.stop());
  return server;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  createHeyMomServer().listen(Number(process.env.PORT ?? 8080), process.env.HOST || '0.0.0.0');
}
