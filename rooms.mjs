// HeyMom.me room lifecycle, six-digit pairing and participant credentials.
// Owner: Rooms workstream. In-memory, single process, no dependencies.
//
// Security notes
// - Pairing codes come from crypto.randomInt, are single-use and expire.
// - Credentials are 256-bit random tokens. Only their SHA-256 hashes are kept.
// - Errors and events never carry a pairing code or a credential.
// - A room holds one host and one guest at most.

import { randomInt, randomBytes, createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { isIP } from 'node:net';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export const DEFAULTS = Object.freeze({
  codeTtlMs: 10 * MINUTE,
  approvalTtlMs: 2 * MINUTE,
  reconnectGraceMs: 90_000,
  callTtlMs: HOUR,
  roomMaxTtlMs: 4 * HOUR,
  maxRooms: 5000,
  sweepIntervalMs: 15_000,
  limits: Object.freeze({
    joinPerMinute: 10,
    joinPerHour: 30,
    createPerMinute: 10,
    createPerHour: 60,
    globalCreatesPerMinute: 600,
    globalFailedJoinsPerMinute: 600,
  }),
});

const STATUS = {
  invalid_code: 404,
  rate_limited: 429,
  room_full: 409,
  capacity: 503,
  unauthorized: 401,
  forbidden: 403,
  share_busy: 409,
  not_pending: 409,
  room_closed: 410,
  bad_request: 400,
};

const ENV_KEYS = {
  ROOM_CODE_TTL_MS: 'codeTtlMs',
  ROOM_APPROVAL_TTL_MS: 'approvalTtlMs',
  ROOM_RECONNECT_GRACE_MS: 'reconnectGraceMs',
  ROOM_CALL_TTL_MS: 'callTtlMs',
  ROOM_MAX_TTL_MS: 'roomMaxTtlMs',
  ROOM_MAX_ROOMS: 'maxRooms',
  ROOM_SWEEP_INTERVAL_MS: 'sweepIntervalMs',
};
const ENV_LIMIT_KEYS = {
  ROOM_JOIN_PER_MINUTE: 'joinPerMinute',
  ROOM_JOIN_PER_HOUR: 'joinPerHour',
  ROOM_CREATE_PER_MINUTE: 'createPerMinute',
  ROOM_CREATE_PER_HOUR: 'createPerHour',
  ROOM_GLOBAL_CREATES_PER_MINUTE: 'globalCreatesPerMinute',
  ROOM_GLOBAL_FAILED_JOINS_PER_MINUTE: 'globalFailedJoinsPerMinute',
};

/**
 * Reads optional ROOM_* overrides, which let tests prove expiry in seconds.
 * Values must be positive integers. Codes last at most 10 minutes and calls at most an hour.
 */
export function roomOptionsFromEnv(env = process.env) {
  const out = { limits: {} };
  const num = (k) => {
    const v = env[k];
    if (v == null || v === '') return undefined;
    const n = Number(v);
    if (!Number.isInteger(n) || n <= 0) throw new Error(`${k} must be a positive integer`);
    return n;
  };
  for (const [k, f] of Object.entries(ENV_KEYS)) {
    const n = num(k);
    if (n !== undefined) out[f] = n;
  }
  for (const [k, f] of Object.entries(ENV_LIMIT_KEYS)) {
    const n = num(k);
    if (n !== undefined) out.limits[f] = n;
  }
  return out;
}

export class RoomError extends Error {
  constructor(code, message = code, extra = {}) {
    super(message);
    this.name = 'RoomError';
    this.code = code;
    this.status = STATUS[code] ?? 400;
    if (extra.retryAfterMs != null) this.retryAfterMs = extra.retryAfterMs;
  }
  toJSON() {
    const out = { error: this.code };
    if (this.retryAfterMs != null) out.retryAfterMs = this.retryAfterMs;
    return out;
  }
}

/** Strip spaces and dashes. Returns a six-digit string, or null if the input is not one. */
export function normalizeCode(input) {
  if (typeof input !== 'string' && typeof input !== 'number') return null;
  const s = String(input).replace(/[\s\-\u2010-\u2015.]/g, '');
  // Numbers lose leading zeros, so only digit strings that are exactly six long are accepted.
  return /^[0-9]{6}$/.test(s) ? s : null;
}

/**
 * Maps a client address to its rate-limit bucket. An IPv6 address counts by its /64, since one
 * subscriber usually holds a whole /64. IPv4 and IPv4-mapped IPv6 count per address.
 */
export function limiterKey(clientKey) {
  if (typeof clientKey !== 'string' || !clientKey) return 'unknown';
  let k = clientKey.trim();
  const zone = k.indexOf('%');
  if (zone !== -1) k = k.slice(0, zone);
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(k);
  if (mapped) return mapped[1];
  if (isIP(k) !== 6) return clientKey;
  let head = k.toLowerCase();
  let tail = '';
  const dbl = head.indexOf('::');
  if (dbl !== -1) {
    tail = head.slice(dbl + 2);
    head = head.slice(0, dbl);
  }
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  // An embedded dotted IPv4 tail takes two groups and only affects the low 64 bits.
  const tailLen = t.reduce((n, g) => n + (g.includes('.') ? 2 : 1), 0);
  const groups = dbl === -1 ? h : [...h, ...Array(Math.max(0, 8 - h.length - tailLen)).fill('0'), ...t];
  return `v6:${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`;
}

const hash = (token) => createHash('sha256').update(token, 'utf8').digest('base64url');
const newToken = () => randomBytes(32).toString('base64url');
const newId = (prefix) => `${prefix}_${randomBytes(12).toString('base64url')}`;

/** Sliding-window counter keyed by an opaque string. */
class WindowLimiter {
  constructor(now, windows) {
    this.now = now;
    this.windows = windows; // [{ ms, max }]
    this.hits = new Map(); // key -> number[] timestamps
    this.longest = Math.max(...windows.map((w) => w.ms));
  }
  /** Returns 0 when allowed, otherwise the number of ms until a slot frees up. */
  check(key) {
    const t = this.now();
    const arr = this._prune(key, t);
    let wait = 0;
    for (const { ms, max } of this.windows) {
      const inWin = arr.filter((x) => x > t - ms);
      if (inWin.length >= max) wait = Math.max(wait, inWin[inWin.length - max] + ms - t);
    }
    return wait;
  }
  hit(key) {
    const t = this.now();
    const arr = this._prune(key, t);
    arr.push(t);
    this.hits.set(key, arr);
  }
  _prune(key, t) {
    const arr = (this.hits.get(key) ?? []).filter((x) => x > t - this.longest);
    if (arr.length) this.hits.set(key, arr);
    else this.hits.delete(key);
    return arr;
  }
  sweep() {
    const t = this.now();
    for (const key of [...this.hits.keys()]) this._prune(key, t);
  }
}

export function createRoomStore(options = {}) {
  const now = options.now ?? Date.now;
  const cfg = { ...DEFAULTS, ...options, limits: { ...DEFAULTS.limits, ...(options.limits ?? {}) } };
  // Deployments may shorten pairing and calls but cannot extend these limits.
  cfg.codeTtlMs = Math.min(cfg.codeTtlMs, DEFAULTS.codeTtlMs);
  for (const key of ['callTtlMs', 'roomMaxTtlMs']) {
    if (!Number.isSafeInteger(cfg[key]) || cfg[key] <= 0) throw new Error(`${key} must be a positive integer`);
  }
  cfg.callTtlMs = Math.min(cfg.callTtlMs, DEFAULTS.callTtlMs);
  const L = cfg.limits;

  const emitter = new EventEmitter();
  const rooms = new Map(); // roomId -> room
  const codes = new Map(); // code -> { roomId, expiresAt }
  const creds = new Map(); // sha256(credential) -> { roomId, participantId, credHash }

  const joinLimiter = new WindowLimiter(now, [
    { ms: MINUTE, max: L.joinPerMinute },
    { ms: HOUR, max: L.joinPerHour },
  ]);
  const createLimiter = new WindowLimiter(now, [
    { ms: MINUTE, max: L.createPerMinute },
    { ms: HOUR, max: L.createPerHour },
  ]);
  const globalFailLimiter = new WindowLimiter(now, [{ ms: MINUTE, max: L.globalFailedJoinsPerMinute }]);
  const globalCreateLimiter = new WindowLimiter(now, [{ ms: MINUTE, max: L.globalCreatesPerMinute }]);

  let timer = null;

  const emit = (event, payload) => {
    try {
      emitter.emit(event, payload);
    } catch {
      /* listener errors must not corrupt room state */
    }
  };

  function issueCredential(room, participant) {
    const token = newToken();
    const h = hash(token);
    participant.credHash = h;
    creds.set(h, { roomId: room.roomId, participantId: participant.participantId, credHash: h });
    return token;
  }

  function revoke(participant) {
    if (participant?.credHash) creds.delete(participant.credHash);
    if (participant) participant.credHash = null;
  }

  function clearCode(room) {
    if (room.code && codes.get(room.code)?.roomId === room.roomId) codes.delete(room.code);
    room.code = null;
    room.codeExpiresAt = null;
  }

  function issueCode(room) {
    clearCode(room);
    let code;
    // There are 1e6 codes. Retry on collision with a live code.
    for (let i = 0; i < 64; i++) {
      const c = String(randomInt(0, 1_000_000)).padStart(6, '0');
      if (!codes.has(c)) {
        code = c;
        break;
      }
    }
    if (!code) throw new RoomError('rate_limited', 'code space exhausted', { retryAfterMs: MINUTE });
    room.code = code;
    room.codeExpiresAt = now() + cfg.codeTtlMs;
    room.waitingUntil = room.codeExpiresAt;
    codes.set(code, { roomId: room.roomId, expiresAt: room.codeExpiresAt });
    return code;
  }

  function resolve(credential) {
    if (typeof credential !== 'string' || credential.length < 16 || credential.length > 128) return null;
    const ref = creds.get(hash(credential));
    if (!ref) return null;
    const room = rooms.get(ref.roomId);
    if (!room || room.state === 'closed') return null;
    // Expiry is enforced on every lookup as well as by the sweep.
    expireRoom(room, now());
    if (room.state === 'closed') return null;
    const participant = room.participants.get(ref.participantId);
    if (!participant || participant.credHash !== ref.credHash) return null;
    return { room, participant };
  }

  function requireAuth(credential, { role, admitted = true } = {}) {
    const r = resolve(credential);
    if (!r) throw new RoomError('unauthorized');
    if (role && r.participant.role !== role) throw new RoomError('forbidden');
    if (admitted && r.participant.status !== 'admitted') throw new RoomError('forbidden');
    return r;
  }

  function guestOf(room) {
    for (const p of room.participants.values()) if (p.role === 'guest') return p;
    return null;
  }

  function removeGuest(room, reason) {
    const guest = guestOf(room);
    if (!guest) return;
    revoke(guest);
    room.participants.delete(guest.participantId);
    if (room.sharer === guest.participantId) setSharer(room, null);
    room.state = 'waiting';
    // The consumed code is gone. The host has one code lifetime to reissue, or the room closes.
    room.waitingUntil = now() + cfg.codeTtlMs;
    if (reason === 'denied' || reason === 'approval_timeout') {
      emit('guest-denied', { roomId: room.roomId, participantId: guest.participantId, reason });
    } else {
      emit('participant-left', { roomId: room.roomId, participantId: guest.participantId, role: 'guest', reason });
    }
  }

  /** Closes the room if any deadline has passed. Returns true if it closed. */
  function expireRoom(room, t) {
    if (room.state === 'closed') return true;
    if (t - room.createdAt >= cfg.roomMaxTtlMs || (room.state === 'active' && t >= room.callEndsAt)) {
      return closeRoom(room, 'max_lifetime'), true;
    }
    if (room.code && t >= room.codeExpiresAt) clearCode(room);
    if (room.state === 'waiting' && t >= room.waitingUntil) return closeRoom(room, 'code_expired'), true;
    for (const p of room.participants.values()) {
      if (p.status === 'admitted' && t - p.lastSeenAt >= cfg.reconnectGraceMs) {
        return closeRoom(room, 'disconnect_timeout'), true;
      }
    }
    const guest = guestOf(room);
    if (guest?.status === 'pending' && t - guest.pendingSince >= cfg.approvalTtlMs) {
      removeGuest(room, 'approval_timeout');
    }
    return false;
  }

  function setSharer(room, participantId) {
    if (room.sharer === participantId) return;
    room.sharer = participantId;
    emit('share-changed', { roomId: room.roomId, sharer: participantId });
  }

  function closeRoom(room, reason) {
    if (room.state === 'closed') return;
    clearCode(room);
    for (const p of room.participants.values()) revoke(p);
    room.participants.clear();
    room.sharer = null;
    room.state = 'closed';
    rooms.delete(room.roomId);
    emit('room-closed', { roomId: room.roomId, reason });
  }

  function view(room, participant) {
    const out = {
      roomId: room.roomId,
      state: room.state,
      you: { participantId: participant.participantId, role: participant.role, status: participant.status },
      participants: [...room.participants.values()].map((p) => ({
        participantId: p.participantId,
        role: p.role,
        status: p.status,
      })),
      sharer: room.sharer,
    };
    if (room.state === 'active') {
      out.callEndsAt = room.callEndsAt;
      out.serverNow = now();
    }
    if (participant.role === 'host') {
      out.codeExpiresAt = room.codeExpiresAt;
      if (room.state === 'waiting') out.waitingUntil = room.waitingUntil;
    }
    return out;
  }

  function rateCheck(limiter, key) {
    const wait = limiter.check(key);
    if (wait > 0) throw new RoomError('rate_limited', 'rate limited', { retryAfterMs: Math.ceil(wait) });
  }

  function clientKeyOf(clientKey) {
    return limiterKey(clientKey);
  }

  const api = {
    on: (e, fn) => (emitter.on(e, fn), api),
    off: (e, fn) => (emitter.off(e, fn), api),

    createRoom({ clientKey } = {}) {
      const key = clientKeyOf(clientKey);
      rateCheck(createLimiter, key);
      rateCheck(globalCreateLimiter, '*');
      if (rooms.size >= cfg.maxRooms) throw new RoomError('capacity', 'capacity', { retryAfterMs: MINUTE });
      createLimiter.hit(key);
      globalCreateLimiter.hit('*');
      const t = now();
      const room = {
        roomId: newId('rm'),
        state: 'waiting',
        createdAt: t,
        waitingUntil: t + cfg.codeTtlMs,
        code: null,
        codeExpiresAt: null,
        participants: new Map(),
        sharer: null,
      };
      const host = { participantId: newId('p'), role: 'host', status: 'admitted', credHash: null, lastSeenAt: t };
      room.participants.set(host.participantId, host);
      rooms.set(room.roomId, room);
      const code = issueCode(room);
      const credential = issueCredential(room, host);
      return {
        roomId: room.roomId,
        code,
        codeExpiresAt: room.codeExpiresAt,
        host: { participantId: host.participantId, credential },
      };
    },

    requestJoin({ code, clientKey } = {}) {
      const key = clientKeyOf(clientKey);
      // Wrong, expired, used and closed codes all get the same answer, so this API cannot be used to test which codes are live.
      const fail = () => {
        globalFailLimiter.hit('*');
        joinLimiter.hit(key);
        throw new RoomError('invalid_code');
      };
      rateCheck(joinLimiter, key);
      rateCheck(globalFailLimiter, '*');

      const t = now();
      const c = normalizeCode(code);
      if (!c) fail();
      // No same-client retry path: a consumed code fails for everyone, including another browser behind the same NAT.
      // A client whose join response was lost must get a new code from the host.
      const entry = codes.get(c);
      if (!entry) fail();
      const room = rooms.get(entry.roomId);
      if (!room || room.state === 'closed') {
        codes.delete(c);
        fail();
      }
      if (t >= entry.expiresAt) {
        clearCode(room);
        fail();
      }
      if (expireRoom(room, t)) fail();
      if (guestOf(room)) fail();

      // Atomic claim. This code runs synchronously, so the first caller here wins and the code dies.
      clearCode(room);
      const guest = {
        participantId: newId('p'),
        role: 'guest',
        status: 'pending',
        credHash: null,
        pendingSince: t,
        lastSeenAt: t,
      };
      room.participants.set(guest.participantId, guest);
      room.state = 'pending';
      const credential = issueCredential(room, guest);
      emit('join-requested', { roomId: room.roomId, participantId: guest.participantId });
      return {
        roomId: room.roomId,
        guest: { participantId: guest.participantId, credential },
        status: 'pending',
      };
    },

    approveGuest({ credential, participantId } = {}) {
      const { room, participant: host } = requireAuth(credential, { role: 'host' });
      const guest = guestOf(room);
      if (!guest || guest.participantId !== participantId || guest.status !== 'pending') {
        throw new RoomError('not_pending');
      }
      guest.status = 'admitted';
      delete guest.pendingSince;
      const admittedAt = now();
      guest.lastSeenAt = admittedAt;
      host.lastSeenAt = admittedAt;
      // Set once. Waiting for approval uses none of the call hour, and reconnects never renew it.
      room.callEndsAt = Math.min(admittedAt + cfg.callTtlMs, room.createdAt + cfg.roomMaxTtlMs);
      room.state = 'active';
      emit('guest-admitted', { roomId: room.roomId, participantId: guest.participantId });
      return view(room, host);
    },

    denyGuest({ credential, participantId } = {}) {
      const { room, participant: host } = requireAuth(credential, { role: 'host' });
      const guest = guestOf(room);
      if (!guest || guest.participantId !== participantId || guest.status !== 'pending') {
        throw new RoomError('not_pending');
      }
      removeGuest(room, 'denied');
      return view(room, host);
    },

    reissueCode({ credential } = {}) {
      const { room } = requireAuth(credential, { role: 'host' });
      if (guestOf(room)) throw new RoomError('room_full');
      const code = issueCode(room);
      return { code, codeExpiresAt: room.codeExpiresAt };
    },

    authenticate(credential) {
      const r = resolve(credential);
      if (!r) return null;
      return {
        roomId: r.room.roomId,
        participantId: r.participant.participantId,
        role: r.participant.role,
        status: r.participant.status,
      };
    },

    touch(credential) {
      const r = resolve(credential);
      if (!r) return false;
      r.participant.lastSeenAt = now();
      return true;
    },

    getRoomView(credential) {
      const { room, participant } = requireAuth(credential, { admitted: false });
      return view(room, participant);
    },

    claimShare(credential) {
      const { room, participant } = requireAuth(credential);
      if (room.state !== 'active') throw new RoomError('forbidden');
      if (room.sharer && room.sharer !== participant.participantId) throw new RoomError('share_busy');
      setSharer(room, participant.participantId);
      return { sharer: room.sharer };
    },

    releaseShare(credential) {
      const { room, participant } = requireAuth(credential);
      if (room.sharer === participant.participantId) setSharer(room, null);
      return { sharer: room.sharer };
    },

    /** Either person ending the call destroys the room and both credentials. Idempotent. */
    leave(credential) {
      const r = resolve(credential);
      if (!r) return false;
      const { room, participant } = r;
      if (participant.role === 'guest' && participant.status === 'pending') {
        // A pending guest who gives up does not end the host's room.
        removeGuest(room, 'withdrawn');
        return true;
      }
      emit('participant-left', {
        roomId: room.roomId,
        participantId: participant.participantId,
        role: participant.role,
        reason: 'left',
      });
      closeRoom(room, participant.role === 'host' ? 'host_left' : 'guest_left');
      return true;
    },

    closeRoom(credential) {
      const { room } = requireAuth(credential, { role: 'host' });
      closeRoom(room, 'host_closed');
      return true;
    },

    sweep() {
      const t = now();
      for (const [c, entry] of codes) {
        if (t >= entry.expiresAt) {
          const room = rooms.get(entry.roomId);
          if (room && room.code === c) clearCode(room);
          else codes.delete(c);
        }
      }
      for (const room of [...rooms.values()]) expireRoom(room, t);
      joinLimiter.sweep();
      createLimiter.sweep();
      globalFailLimiter.sweep();
      globalCreateLimiter.sweep();
    },

    start() {
      if (timer) return api;
      timer = setInterval(() => api.sweep(), cfg.sweepIntervalMs);
      timer.unref?.();
      return api;
    },

    stop() {
      if (timer) clearInterval(timer);
      timer = null;
      return api;
    },

    /** Counts only. Safe to log or expose on health checks. */
    stats() {
      return {
        rooms: rooms.size,
        liveCodes: codes.size,
        credentials: creds.size,
        pendingRetries: 0, // retry path removed; kept at 0 so existing stats assertions still hold
        limiterKeys:
          joinLimiter.hits.size + createLimiter.hits.size + globalFailLimiter.hits.size + globalCreateLimiter.hits.size,
        timers: timer ? 1 : 0,
      };
    },
  };

  return api;
}
