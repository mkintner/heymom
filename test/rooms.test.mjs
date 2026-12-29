import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRoomStore, normalizeCode, RoomError } from '../rooms.mjs';

const MIN = 60_000;

function setup(opts = {}) {
  let t = 1_700_000_000_000;
  const clock = { now: () => t, advance: (ms) => (t += ms) };
  const store = createRoomStore({ now: clock.now, ...opts });
  const events = [];
  for (const e of ['join-requested', 'guest-admitted', 'guest-denied', 'participant-left', 'share-changed', 'room-closed']) {
    store.on(e, (p) => events.push([e, p]));
  }
  return { store, clock, events };
}

const err = (code) => (e) => e instanceof RoomError && e.code === code;

function paired(s) {
  const room = s.store.createRoom({ clientKey: 'host-ip' });
  const join = s.store.requestJoin({ code: room.code, clientKey: 'guest-ip' });
  s.store.approveGuest({ credential: room.host.credential, participantId: join.guest.participantId });
  return { room, join, hostCred: room.host.credential, guestCred: join.guest.credential };
}

test('code is a six-digit string from a uniform range, leading zeros preserved', () => {
  const { store } = setup({ limits: { createPerMinute: 1e9, createPerHour: 1e9, globalCreatesPerMinute: 1e9 } });
  let sawLeadingZero = false;
  const seen = new Set();
  for (let i = 0; i < 3000; i++) {
    const { code } = store.createRoom({ clientKey: `c${i}` });
    assert.match(code, /^\d{6}$/);
    assert.ok(!seen.has(code), 'live codes are unique');
    seen.add(code);
    if (code[0] === '0') sawLeadingZero = true;
  }
  assert.ok(sawLeadingZero, 'expected ~10% of codes to start with 0');
});

test('normalizeCode accepts pasted formats and rejects everything else', () => {
  assert.equal(normalizeCode('012345'), '012345');
  assert.equal(normalizeCode(' 012 345 '), '012345');
  assert.equal(normalizeCode('012-345'), '012345');
  assert.equal(normalizeCode('01234'), null);
  assert.equal(normalizeCode('0123456'), null);
  assert.equal(normalizeCode('12a456'), null);
  assert.equal(normalizeCode(12345), null, 'a number loses its leading zero, so it is rejected');
  assert.equal(normalizeCode(null), null);
  assert.equal(normalizeCode({}), null);
});

test('leading-zero code joins when pasted with whitespace', () => {
  const s = setup();
  let room;
  // Draw until we hit a leading-zero code to prove the path end to end.
  for (let i = 0; i < 500; i++) {
    room = s.store.createRoom({ clientKey: `k${i % 9}` });
    if (room.code.startsWith('0')) break;
    s.store.closeRoom(room.host.credential);
    s.clock.advance(7 * MIN); // stay under the create rate limit
  }
  assert.ok(room.code.startsWith('0'));
  const join = s.store.requestJoin({ code: ` ${room.code.slice(0, 3)} ${room.code.slice(3)}\n`, clientKey: 'g' });
  assert.equal(join.roomId, room.roomId);
});

test('host and guest get distinct scoped credentials', () => {
  const s = setup();
  const { room, join, hostCred, guestCred } = paired(s);
  assert.notEqual(hostCred, guestCred);
  assert.ok(hostCred.length >= 43 && guestCred.length >= 43);
  assert.deepEqual(s.store.authenticate(hostCred), {
    roomId: room.roomId,
    participantId: room.host.participantId,
    role: 'host',
    status: 'admitted',
  });
  assert.equal(s.store.authenticate(guestCred).role, 'guest');
  assert.equal(s.store.authenticate(guestCred).participantId, join.guest.participantId);
  assert.equal(s.store.authenticate('x'.repeat(43)), null);
  assert.equal(s.store.authenticate(undefined), null);
  // The guest cannot use host-only operations.
  assert.throws(() => s.store.reissueCode({ credential: guestCred }), err('forbidden'));
  assert.throws(() => s.store.approveGuest({ credential: guestCred, participantId: 'x' }), err('forbidden'));
});

test('rooms are isolated: credentials only resolve to their own room', () => {
  const s = setup();
  const a = paired(s);
  const b = paired(s);
  assert.notEqual(a.room.roomId, b.room.roomId);
  assert.equal(s.store.authenticate(a.guestCred).roomId, a.room.roomId);
  assert.equal(s.store.authenticate(b.guestCred).roomId, b.room.roomId);
  // Host A cannot approve or deny the participant of room B.
  const c = s.store.createRoom({ clientKey: 'h3' });
  const cj = s.store.requestJoin({ code: c.code, clientKey: 'g3' });
  assert.throws(() => s.store.approveGuest({ credential: a.hostCred, participantId: cj.guest.participantId }), err('not_pending'));
  assert.equal(s.store.authenticate(cj.guest.credential).status, 'pending');
});

test('code is single-use', () => {
  const s = setup();
  const room = s.store.createRoom({ clientKey: 'h' });
  s.store.requestJoin({ code: room.code, clientKey: 'g1' });
  assert.throws(() => s.store.requestJoin({ code: room.code, clientKey: 'g2' }), err('invalid_code'));
});

test('concurrent duplicate joins: exactly one wins', async () => {
  const s = setup();
  const room = s.store.createRoom({ clientKey: 'h' });
  const attempts = await Promise.allSettled(
    Array.from({ length: 8 }, (_, i) => Promise.resolve().then(() => s.store.requestJoin({ code: room.code, clientKey: `g${i}` }))),
  );
  const ok = attempts.filter((a) => a.status === 'fulfilled');
  assert.equal(ok.length, 1);
  for (const a of attempts.filter((a) => a.status === 'rejected')) assert.equal(a.reason.code, 'invalid_code');
  assert.equal(s.events.filter(([e]) => e === 'join-requested').length, 1);
});

test('reissue invalidates the previous code', () => {
  const s = setup();
  const room = s.store.createRoom({ clientKey: 'h' });
  const re = s.store.reissueCode({ credential: room.host.credential });
  if (re.code !== room.code) {
    assert.throws(() => s.store.requestJoin({ code: room.code, clientKey: 'g' }), err('invalid_code'));
  }
  assert.equal(s.store.stats().liveCodes, 1);
});

test('host approval gate: pending guest cannot share or see the code expiry', () => {
  const s = setup();
  const room = s.store.createRoom({ clientKey: 'h' });
  const j = s.store.requestJoin({ code: room.code, clientKey: 'g' });
  const gv = s.store.getRoomView(j.guest.credential);
  assert.equal(gv.state, 'pending');
  assert.equal(gv.you.status, 'pending');
  assert.equal('codeExpiresAt' in gv, false);
  assert.throws(() => s.store.claimShare(j.guest.credential), err('forbidden'));
  const hv = s.store.approveGuest({ credential: room.host.credential, participantId: j.guest.participantId });
  assert.equal(hv.state, 'active');
  assert.equal(s.store.authenticate(j.guest.credential).status, 'admitted');
  assert.throws(
    () => s.store.approveGuest({ credential: room.host.credential, participantId: j.guest.participantId }),
    err('not_pending'),
  );
});

test('two-person cap: no third participant, no reissue while a guest is present', () => {
  const s = setup();
  const { hostCred } = paired(s);
  assert.throws(() => s.store.reissueCode({ credential: hostCred }), err('room_full'));
  const pend = s.store.createRoom({ clientKey: 'h2' });
  s.store.requestJoin({ code: pend.code, clientKey: 'g' });
  assert.throws(() => s.store.reissueCode({ credential: pend.host.credential }), err('room_full'));
  assert.equal(s.store.getRoomView(hostCred).participants.length, 2);
});

test('share is not allowed before a guest is admitted', () => {
  const s = setup();
  const room = s.store.createRoom({ clientKey: 'h' });
  assert.throws(() => s.store.claimShare(room.host.credential), err('forbidden'));
});

test('join attempts are rate limited per client and recover after the window', () => {
  const s = setup();
  for (let i = 0; i < 10; i++) {
    assert.throws(() => s.store.requestJoin({ code: '999999', clientKey: 'attacker' }), err('invalid_code'));
  }
  let caught;
  assert.throws(() => s.store.requestJoin({ code: '999999', clientKey: 'attacker' }), (e) => (caught = e).code === 'rate_limited');
  assert.equal(caught.status, 429);
  assert.ok(caught.retryAfterMs > 0 && caught.retryAfterMs <= MIN);
  // A different client is unaffected.
  const room = s.store.createRoom({ clientKey: 'h' });
  assert.equal(s.store.requestJoin({ code: room.code, clientKey: 'mom' }).roomId, room.roomId);
  s.clock.advance(MIN);
  assert.throws(() => s.store.requestJoin({ code: '999999', clientKey: 'attacker' }), err('invalid_code'));
});

test('hourly join limit caps slow guessing', () => {
  const s = setup();
  let limited = 0;
  for (let i = 0; i < 60; i++) {
    try {
      s.store.requestJoin({ code: '999999', clientKey: 'slow' });
    } catch (e) {
      if (e.code === 'rate_limited') limited++;
    }
    s.clock.advance(61_000);
  }
  assert.ok(limited >= 25, `expected hourly cap to bite, limited=${limited}`);
});

test('global failed-join ceiling stops distributed guessing', () => {
  const s = setup({ limits: { globalFailedJoinsPerMinute: 50 } });
  let limited = false;
  for (let i = 0; i < 60; i++) {
    try {
      s.store.requestJoin({ code: '999999', clientKey: `bot${i}` });
    } catch (e) {
      if (e.code === 'rate_limited') limited = true;
    }
  }
  assert.ok(limited);
});

test('room creation is rate limited per client', () => {
  const s = setup();
  for (let i = 0; i < 10; i++) s.store.createRoom({ clientKey: 'spam' });
  assert.throws(() => s.store.createRoom({ clientKey: 'spam' }), err('rate_limited'));
  s.store.createRoom({ clientKey: 'other' });
});

test('errors, events and stats never leak codes or credentials', () => {
  const s = setup();
  const room = s.store.createRoom({ clientKey: 'h' });
  const j = s.store.requestJoin({ code: room.code, clientKey: 'g' });
  s.store.approveGuest({ credential: room.host.credential, participantId: j.guest.participantId });
  s.store.claimShare(j.guest.credential);
  s.store.leave(room.host.credential);
  const secrets = [room.code, room.host.credential, j.guest.credential];
  const blob = JSON.stringify([s.events, s.store.stats()]);
  for (const x of secrets) assert.ok(!blob.includes(x));
  try {
    s.store.requestJoin({ code: room.code, clientKey: 'g' });
  } catch (e) {
    const out = JSON.stringify(e) + e.message + e.stack;
    for (const x of secrets) assert.ok(!out.includes(x));
    assert.deepEqual(e.toJSON(), { error: 'invalid_code' });
  }
});

test('a throwing listener does not break state transitions', () => {
  const s = setup();
  s.store.on('join-requested', () => {
    throw new Error('boom');
  });
  const room = s.store.createRoom({ clientKey: 'h' });
  const j = s.store.requestJoin({ code: room.code, clientKey: 'g' });
  assert.equal(s.store.authenticate(j.guest.credential).status, 'pending');
});

test('start/stop sweeper uses one unref timer and stop clears it', () => {
  const store = createRoomStore();
  store.start();
  store.start();
  assert.equal(store.stats().timers, 1);
  store.stop();
  assert.equal(store.stats().timers, 0);
});

test('wrong, expired and used codes are indistinguishable (A9)', () => {
  const s = setup();
  const used = s.store.createRoom({ clientKey: 'h1' });
  s.store.requestJoin({ code: used.code, clientKey: 'g1' });
  const expiring = s.store.createRoom({ clientKey: 'h2' });
  const wrong = expiring.code === '000000' ? '000001' : '000000';
  s.clock.advance(10 * MIN); // the code TTL is enforced at redeem time; no sweep runs here
  const seen = [];
  for (const code of [used.code, expiring.code, wrong, 'abc']) {
    try {
      s.store.requestJoin({ code, clientKey: 'probe' });
    } catch (e) {
      seen.push([e.code, e.status, e.message, JSON.stringify(e)]);
    }
  }
  assert.equal(seen.length, 4);
  for (const x of seen) assert.deepEqual(x, seen[0]);
  assert.equal(seen[0][0], 'invalid_code');
});

test('code TTL cannot be configured above 10 minutes', () => {
  const s = setup({ codeTtlMs: 60 * MIN });
  const room = s.store.createRoom({ clientKey: 'h' });
  assert.equal(room.codeExpiresAt - s.clock.now(), 10 * MIN);
});

test('unjoined room is destroyed at code expiry with its host credential (L1)', () => {
  const s = setup();
  const room = s.store.createRoom({ clientKey: 'h' });
  for (let i = 0; i < 10; i++) {
    s.clock.advance(MIN);
    s.store.touch(room.host.credential);
  }
  assert.equal(s.store.authenticate(room.host.credential), null, 'lazy expiry without a sweep');
  assert.ok(s.events.some(([e, p]) => e === 'room-closed' && p.reason === 'code_expired'));
  s.store.sweep();
  assert.equal(s.store.stats().rooms, 0);
});

test('host can reissue before expiry; reissue extends the waiting window and kills the old code', () => {
  const s = setup();
  const room = s.store.createRoom({ clientKey: 'h' });
  for (let i = 0; i < 9; i++) {
    s.clock.advance(MIN);
    s.store.touch(room.host.credential);
  }
  const re = s.store.reissueCode({ credential: room.host.credential });
  for (let i = 0; i < 5; i++) {
    s.clock.advance(MIN);
    s.store.touch(room.host.credential);
  }
  if (re.code !== room.code) assert.throws(() => s.store.requestJoin({ code: room.code, clientKey: 'g' }), err('invalid_code'));
  assert.equal(s.store.requestJoin({ code: re.code, clientKey: 'g' }).roomId, room.roomId);
});

test('deny kills the guest credential; room waits one code lifetime for a reissue (L5)', () => {
  const s = setup();
  const room = s.store.createRoom({ clientKey: 'h' });
  const j = s.store.requestJoin({ code: room.code, clientKey: 'g' });
  const v = s.store.denyGuest({ credential: room.host.credential, participantId: j.guest.participantId });
  assert.equal(v.state, 'waiting');
  assert.equal(typeof v.waitingUntil, 'number');
  assert.equal(s.store.authenticate(j.guest.credential), null);
  assert.ok(s.events.some(([e, p]) => e === 'guest-denied' && p.reason === 'denied'));
  assert.throws(() => s.store.requestJoin({ code: room.code, clientKey: 'g2' }), err('invalid_code'));
  // The denied guest retrying the same code gets nothing.
  assert.throws(() => s.store.requestJoin({ code: room.code, clientKey: 'g' }), err('invalid_code'));
});

test('pending approval times out and the guest credential dies', () => {
  const s = setup();
  const room = s.store.createRoom({ clientKey: 'h' });
  const j = s.store.requestJoin({ code: room.code, clientKey: 'g' });
  s.clock.advance(MIN);
  s.store.touch(room.host.credential);
  s.clock.advance(MIN);
  s.store.touch(room.host.credential);
  assert.equal(s.store.authenticate(j.guest.credential), null);
  assert.ok(s.events.some(([e, p]) => e === 'guest-denied' && p.reason === 'approval_timeout'));
  assert.equal(s.store.authenticate(room.host.credential).status, 'admitted');
});

test('pending guest withdrawing does not end the host room', () => {
  const s = setup();
  const room = s.store.createRoom({ clientKey: 'h' });
  const j = s.store.requestJoin({ code: room.code, clientKey: 'g' });
  assert.equal(s.store.leave(j.guest.credential), true);
  assert.equal(s.store.authenticate(j.guest.credential), null);
  assert.equal(s.store.getRoomView(room.host.credential).state, 'waiting');
});

test('repeated submit of a consumed code fails and never touches the pending guest (A3/A6)', () => {
  const s = setup();
  const room = s.store.createRoom({ clientKey: 'h' });
  const mom = s.store.requestJoin({ code: room.code, clientKey: 'shared-nat' });
  // Double click or a second browser behind the same NAT address.
  assert.throws(() => s.store.requestJoin({ code: room.code, clientKey: 'shared-nat' }), err('invalid_code'));
  assert.throws(() => s.store.requestJoin({ code: ` ${room.code} `, clientKey: 'shared-nat' }), err('invalid_code'));
  assert.throws(() => s.store.requestJoin({ code: room.code, clientKey: 'other' }), err('invalid_code'));
  assert.equal(s.store.authenticate(mom.guest.credential).status, 'pending', 'first guest is still valid');
  assert.equal(s.store.authenticate(mom.guest.credential).participantId, mom.guest.participantId);
  assert.equal(s.store.getRoomView(room.host.credential).participants.length, 2);
  assert.equal(s.events.filter(([e]) => e === 'join-requested').length, 1);
  // After admission, a resubmit still cannot displace the guest.
  s.store.approveGuest({ credential: room.host.credential, participantId: mom.guest.participantId });
  assert.throws(() => s.store.requestJoin({ code: room.code, clientKey: 'shared-nat' }), err('invalid_code'));
  assert.equal(s.store.authenticate(mom.guest.credential).status, 'admitted');
});

test('concurrent joins from one shared NAT address: one winner, winner keeps its credential', async () => {
  // Limits are raised explicitly so all attempts reach the claim. Production limits are unchanged.
  const s = setup({ limits: { joinPerMinute: 1000, joinPerHour: 1000 } });
  const room = s.store.createRoom({ clientKey: 'h' });
  const attempts = await Promise.allSettled(
    Array.from({ length: 25 }, () => Promise.resolve().then(() => s.store.requestJoin({ code: room.code, clientKey: 'nat' }))),
  );
  const ok = attempts.filter((a) => a.status === 'fulfilled');
  assert.equal(ok.length, 1);
  for (const a of attempts.filter((a) => a.status === 'rejected')) assert.equal(a.reason.code, 'invalid_code');
  assert.equal(s.store.authenticate(ok[0].value.guest.credential).status, 'pending');
});

test('production default limits are unchanged', async () => {
  const { DEFAULTS } = await import('../rooms.mjs');
  assert.equal(DEFAULTS.limits.joinPerMinute, 10);
  assert.equal(DEFAULTS.limits.joinPerHour, 30);
});
test('either person ending destroys the room and both credentials (L2)', () => {
  for (const who of ['host', 'guest']) {
    const s = setup();
    const { hostCred, guestCred, room } = paired(s);
    s.store.claimShare(guestCred);
    assert.equal(s.store.leave(who === 'host' ? hostCred : guestCred), true);
    assert.equal(s.store.leave(who === 'host' ? hostCred : guestCred), false, 'idempotent');
    assert.equal(s.store.authenticate(hostCred), null);
    assert.equal(s.store.authenticate(guestCred), null);
    assert.throws(() => s.store.getRoomView(guestCred), err('unauthorized'));
    assert.ok(s.events.some(([e, p]) => e === 'participant-left' && p.role === who));
    assert.ok(s.events.some(([e, p]) => e === 'room-closed' && p.roomId === room.roomId && p.reason === `${who}_left`));
    s.store.sweep();
    const st = s.store.stats();
    assert.equal(st.rooms + st.liveCodes + st.credentials + st.pendingRetries, 0);
  }
});

test('reconnect grace: credentials survive a short drop, room dies after the grace (L3)', () => {
  const s = setup();
  const { hostCred, guestCred } = paired(s);
  s.clock.advance(80_000); // guest dropped, host keeps polling
  s.store.touch(hostCred);
  assert.equal(s.store.authenticate(guestCred).status, 'admitted', 'reconnect within grace');
  s.store.touch(guestCred);
  s.clock.advance(60_000);
  s.store.touch(hostCred);
  s.clock.advance(31_000);
  s.store.touch(hostCred);
  s.store.sweep();
  assert.equal(s.store.authenticate(guestCred), null);
  assert.equal(s.store.authenticate(hostCred), null);
  assert.ok(s.events.some(([e, p]) => e === 'room-closed' && p.reason === 'disconnect_timeout'));
});

test('one hour starts at admission and never renews on polling or reconnect (L4)', () => {
  const s = setup({ callTtlMs: 4 * 60 * MIN });
  const { code, host } = s.store.createRoom({ clientKey: 'host' });
  assert.equal(s.store.getRoomView(host.credential).callEndsAt, undefined);
  s.clock.advance(MIN);
  s.store.touch(host.credential);
  const { guest } = s.store.requestJoin({ code, clientKey: 'guest' });
  assert.equal(s.store.getRoomView(guest.credential).callEndsAt, undefined);
  s.clock.advance(MIN);
  const admission = s.store.approveGuest({ credential: host.credential, participantId: guest.participantId });
  const deadline = s.clock.now() + 60 * MIN;
  assert.equal(admission.callEndsAt, deadline);
  assert.equal(admission.serverNow, s.clock.now());
  for (let i = 0; i < 59; i++) {
    s.clock.advance(MIN);
    assert.equal(s.store.touch(host.credential), true);
    assert.equal(s.store.touch(guest.credential), true);
  }
  s.clock.advance(MIN - 1);
  for (const { credential } of [host, guest]) {
    const view = s.store.getRoomView(credential);
    assert.equal(view.callEndsAt, deadline);
    assert.equal(view.callEndsAt - view.serverNow, 1);
  }
  s.store.claimShare(guest.credential);
  s.clock.advance(1);
  assert.equal(s.store.touch(guest.credential), false);
  assert.equal(s.store.authenticate(host.credential), null);
  assert.throws(() => s.store.getRoomView(guest.credential), err('unauthorized'));
  s.store.sweep();
  assert.deepEqual(s.events.filter(([event]) => event === 'room-closed').map(([, p]) => p.reason), ['max_lifetime']);
  assert.deepEqual(s.store.stats(), { rooms: 0, liveCodes: 0, credentials: 0, pendingRetries: 0, limiterKeys: 0, timers: 0 });
});

test('shorter deployment and room limits are enforced by the sweep even during a call', () => {
  assert.throws(() => createRoomStore({ callTtlMs: NaN }));
  assert.throws(() => createRoomStore({ roomMaxTtlMs: NaN }));
  for (const options of [{ callTtlMs: 5000 }, { roomMaxTtlMs: 5000 }]) {
    const s = setup(options);
    const { hostCred, guestCred } = paired(s);
    assert.equal(s.store.getRoomView(hostCred).callEndsAt, s.clock.now() + 5000);
    s.clock.advance(5000);
    s.store.sweep();
    assert.equal(s.store.stats().rooms, 0);
    assert.equal(s.store.authenticate(hostCred), null);
    assert.equal(s.store.authenticate(guestCred), null);
  }
});

test('share lock is exclusive and server-authoritative', () => {
  const s = setup();
  const { hostCred, guestCred, room } = paired(s);
  const guestId = s.store.authenticate(guestCred).participantId;
  assert.equal(s.store.claimShare(hostCred).sharer, room.host.participantId);
  assert.equal(s.store.claimShare(hostCred).sharer, room.host.participantId, 're-claim is idempotent');
  assert.throws(() => s.store.claimShare(guestCred), err('share_busy'));
  s.store.releaseShare(guestCred); // A non-owner release is a no-op.
  assert.equal(s.store.getRoomView(guestCred).sharer, room.host.participantId);
  s.store.releaseShare(hostCred);
  assert.equal(s.store.claimShare(guestCred).sharer, guestId);
  const changes = s.events.filter(([e]) => e === 'share-changed').map(([, p]) => p.sharer);
  assert.deepEqual(changes, [room.host.participantId, null, guestId]);
});

test('live room cap and global creation limit', () => {
  const s = setup({ maxRooms: 3 });
  for (let i = 0; i < 3; i++) s.store.createRoom({ clientKey: `c${i}` });
  assert.throws(() => s.store.createRoom({ clientKey: 'c9' }), err('capacity'));
  const g = setup({ limits: { globalCreatesPerMinute: 5 } });
  for (let i = 0; i < 5; i++) g.store.createRoom({ clientKey: `c${i}` });
  assert.throws(() => g.store.createRoom({ clientKey: 'fresh' }), err('rate_limited'));
});

test('roomOptionsFromEnv reads overrides and rejects junk', async () => {
  const { roomOptionsFromEnv } = await import('../rooms.mjs');
  assert.deepEqual(roomOptionsFromEnv({}), { limits: {} });
  assert.deepEqual(roomOptionsFromEnv({ ROOM_CODE_TTL_MS: '5000', ROOM_CALL_TTL_MS: '7000', ROOM_JOIN_PER_MINUTE: '3' }), {
    codeTtlMs: 5000,
    callTtlMs: 7000,
    limits: { joinPerMinute: 3 },
  });
  assert.throws(() => roomOptionsFromEnv({ ROOM_CALL_TTL_MS: '0' }));
  assert.throws(() => roomOptionsFromEnv({ ROOM_MAX_ROOMS: '-1' }));
  assert.throws(() => roomOptionsFromEnv({ ROOM_MAX_ROOMS: 'lots' }));
});

test('limiterKey groups IPv6 by /64 and leaves IPv4 alone', async () => {
  const { limiterKey } = await import('../rooms.mjs');
  assert.equal(limiterKey('2001:db8:1:2::1'), limiterKey('2001:0db8:0001:0002:ffff:1:2:3'));
  assert.notEqual(limiterKey('2001:db8:1:2::1'), limiterKey('2001:db8:1:3::1'));
  assert.equal(limiterKey('::1'), 'v6:0:0:0:0::/64');
  assert.equal(limiterKey('fe80::1%en0'), limiterKey('fe80::2'));
  assert.equal(limiterKey('::ffff:203.0.113.7'), '203.0.113.7');
  assert.equal(limiterKey('203.0.113.7'), '203.0.113.7');
  assert.notEqual(limiterKey('203.0.113.7'), limiterKey('203.0.113.8'));
  assert.equal(limiterKey(''), 'unknown');
  assert.equal(limiterKey(undefined), 'unknown');
});

test('guesses spread across one IPv6 /64 share one join limit', () => {
  const s = setup();
  let limited = false;
  for (let i = 1; i <= 20 && !limited; i++) {
    try {
      s.store.requestJoin({ code: '000001', clientKey: `2001:db8:1:2::${i.toString(16)}` });
    } catch (e) {
      limited = e.code === 'rate_limited';
    }
  }
  assert.ok(limited);
});
