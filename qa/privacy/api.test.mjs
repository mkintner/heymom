// Independent black-box gate for room admission, isolation, lifecycle and leakage.
// Drives the real HTTP server over loopback. Requirement IDs refer to qa/privacy/GATE.md.
// Run: node --test qa/privacy/api.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHeyMomServer } from '../../server.mjs';
import { createRoomStore } from '../../rooms.mjs';

const MIN = 60_000;

async function boot({ options = {}, env = {} } = {}) {
  const clock = { t: 1_800_000_000_000 };
  const rooms = createRoomStore({ now: () => clock.t, ...options });
  const server = createHeyMomServer({ rooms, env: { TRUST_CF_CONNECTING_IP: '1', TRUSTED_PROXY_IP: '127.0.0.1', ...env } });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${server.address().port}`;
  let n = 0;
  const freshIp = () => {
    n += 1;
    return `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`;
  };
  const call = async (method, path, { token, body, ip, headers = {}, raw } = {}) => {
    const h = { 'cf-connecting-ip': ip ?? freshIp(), ...headers };
    if (token) h.authorization = `Bearer ${token}`;
    if (body !== undefined || raw !== undefined) h['content-type'] ??= 'application/json';
    const response = await fetch(base + path, { method, headers: h, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
    const text = await response.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* static or empty */ }
    return { status: response.status, body: parsed, text, headers: response.headers };
  };
  const close = async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  };
  // Convenience: a room with a pending guest, or an active call.
  const pair = async ({ approve = true } = {}) => {
    const created = (await call('POST', '/api/rooms')).body;
    const joined = (await call('POST', '/api/rooms/join', { body: { code: created.code } })).body;
    const host = created.host;
    const guest = joined.guest;
    if (approve) {
      const r = await call('POST', '/api/room/approve', { token: host.credential, body: { participantId: guest.participantId } });
      assert.equal(r.status, 200);
    }
    return { code: created.code, roomId: created.roomId, host, guest };
  };
  return { clock, rooms, call, close, pair, base };
}

const offer = { type: 'offer', data: { type: 'offer', sdp: 'v=0\r\n' } };

test('A1 codes are six-digit strings, unique among live rooms, leading zeros survive the API', async () => {
  const s = await boot({ options: { limits: { globalCreatesPerMinute: 10_000 } } });
  try {
    const seen = new Set();
    let leadingZero = null;
    for (let i = 0; i < 400; i++) {
      const r = await s.call('POST', '/api/rooms');
      assert.equal(r.status, 200);
      assert.equal(typeof r.body.code, 'string');
      assert.match(r.body.code, /^[0-9]{6}$/);
      assert.ok(!seen.has(r.body.code), 'live code collision');
      seen.add(r.body.code);
      if (r.body.code.startsWith('0')) leadingZero ??= r.body.code;
    }
    assert.ok(leadingZero, 'expected a leading-zero code in 400 draws');
    const j = await s.call('POST', '/api/rooms/join', { body: { code: `${leadingZero.slice(0, 3)} ${leadingZero.slice(3)}` } });
    assert.equal(j.status, 200);
    // A number is refused, so a client can never silently drop a leading zero.
    const asNumber = await s.call('POST', '/api/rooms/join', { body: { code: 123456 } });
    assert.equal(asNumber.status, 400);
  } finally { await s.close(); }
});

test('A8 host and guest credentials are distinct, long, and nothing else works as a credential', async () => {
  const s = await boot();
  try {
    const { host, guest, roomId, code } = await s.pair();
    assert.notEqual(host.credential, guest.credential);
    for (const c of [host.credential, guest.credential]) assert.ok(c.length >= 22, 'at least 128 bits of base64url');
    for (const bogus of [roomId, host.participantId, guest.participantId, code, 'x'.repeat(43)]) {
      assert.equal((await s.call('GET', '/api/room', { token: bogus })).status, 401);
    }
    assert.equal((await s.call('GET', '/api/room')).status, 401);
    // Credentials are not accepted from the URL.
    assert.equal((await s.call('GET', `/api/room?credential=${host.credential}&token=${host.credential}&access_token=${host.credential}`)).status, 401);
    const view = (await s.call('GET', '/api/room', { token: guest.credential })).body;
    assert.ok(!JSON.stringify(view).includes(host.credential));
    assert.ok(!JSON.stringify(view).includes(code));
    assert.equal(view.codeExpiresAt, undefined);
  } finally { await s.close(); }
});

test('A4 before host acceptance nobody gets signaling, ICE or the share slot, and a guest cannot admit itself', async () => {
  const s = await boot({ env: { TURN_URLS: 'turn:turn.example:3478', TURN_SECRET: 'qa-static-secret-value' } });
  try {
    const { host, guest } = await s.pair({ approve: false });
    for (const who of [host, guest]) {
      assert.equal((await s.call('GET', '/api/ice', { token: who.credential })).status, 403);
      assert.equal((await s.call('POST', '/api/signals', { token: who.credential, body: offer })).status, 403);
      assert.equal((await s.call('POST', '/api/room/share/claim', { token: who.credential })).status, 403);
    }
    for (const action of ['approve', 'deny']) {
      const r = await s.call('POST', `/api/room/${action}`, { token: guest.credential, body: { participantId: guest.participantId } });
      assert.equal(r.status, 403, `guest must not ${action}`);
    }
    assert.equal((await s.call('POST', '/api/room/reissue', { token: guest.credential })).status, 403);
    const poll = await s.call('GET', '/api/signals?after=0', { token: guest.credential });
    assert.equal(poll.status, 200);
    assert.deepEqual(poll.body.signals, []);
    assert.equal(poll.body.room.you.status, 'pending');
    assert.equal(poll.body.room.state, 'pending');
  } finally { await s.close(); }
});

test('A5 twenty-five simultaneous joins on one code admit exactly one guest and never a third participant', async () => {
  const s = await boot();
  try {
    const created = (await s.call('POST', '/api/rooms')).body;
    const results = await Promise.all(Array.from({ length: 25 }, () => s.call('POST', '/api/rooms/join', { body: { code: created.code } })));
    const winners = results.filter((r) => r.status === 200);
    assert.equal(winners.length, 1);
    for (const r of results.filter((x) => x.status !== 200)) assert.equal(r.status, 404);
    const view = (await s.call('GET', '/api/room', { token: created.host.credential })).body;
    assert.equal(view.participants.length, 2);
    const guest = winners[0].body.guest;
    await s.call('POST', '/api/room/approve', { token: created.host.credential, body: { participantId: guest.participantId } });
    const late = await Promise.all(Array.from({ length: 10 }, () => s.call('POST', '/api/rooms/join', { body: { code: created.code } })));
    assert.ok(late.every((r) => r.status === 404));
    assert.equal((await s.call('GET', '/api/room', { token: created.host.credential })).body.participants.length, 2);
    assert.equal((await s.call('POST', '/api/room/reissue', { token: created.host.credential })).status, 409);
  } finally { await s.close(); }
});

test('A6 a repeated submit of a consumed code is refused and the first guest keeps the slot', async () => {
  const s = await boot();
  try {
    const created = (await s.call('POST', '/api/rooms')).body;
    const ip = '203.0.113.7';
    const first = (await s.call('POST', '/api/rooms/join', { ip, body: { code: created.code } })).body;
    // Same address and a different address both get the ordinary refusal.
    for (const from of [ip, '203.0.113.8']) {
      const again = await s.call('POST', '/api/rooms/join', { ip: from, body: { code: created.code } });
      assert.equal(again.status, 404);
      assert.deepEqual(again.body, { error: 'invalid_code' });
    }
    assert.equal((await s.call('GET', '/api/room', { token: first.guest.credential })).status, 200);
    assert.equal((await s.call('GET', '/api/room', { token: created.host.credential })).body.participants.length, 2);
    await s.call('POST', '/api/room/approve', { token: created.host.credential, body: { participantId: first.guest.participantId } });
    assert.equal((await s.call('POST', '/api/rooms/join', { ip, body: { code: created.code } })).status, 404);
    assert.equal((await s.call('GET', '/api/ice', { token: first.guest.credential })).status, 200);
    assert.equal((await s.call('GET', '/api/room', { token: created.host.credential })).body.participants.length, 2);
  } finally { await s.close(); }
});

test('A3 a used code is rejected from the same network address too (shared NAT is not one client)', async () => {
  const s = await boot();
  try {
    const created = (await s.call('POST', '/api/rooms')).body;
    const ip = '203.0.113.9';
    const mom = (await s.call('POST', '/api/rooms/join', { ip, body: { code: created.code } })).body;
    // A second browser behind the same address submits the code Mom already used.
    const other = await s.call('POST', '/api/rooms/join', { ip, body: { code: created.code } });
    const momStillWaiting = (await s.call('GET', '/api/room', { token: mom.guest.credential })).status === 200;
    assert.ok(other.status !== 200 || momStillWaiting, 'a second browser took over the waiting guest and revoked the first one');
  } finally { await s.close(); }
});

test('A2/A3 a code dies on expiry, on acceptance, on decline, on reissue and when the host leaves', async () => {
  const s = await boot();
  try {
    // Expiry is enforced at redeem time with no sweep having run.
    const a = (await s.call('POST', '/api/rooms')).body;
    assert.ok(a.codeExpiresAt - s.clock.t <= 10 * MIN, 'code lifetime is at most ten minutes');
    s.clock.t = a.codeExpiresAt;
    assert.equal((await s.call('POST', '/api/rooms/join', { body: { code: a.code } })).status, 404);

    const b = await s.pair();
    assert.equal((await s.call('POST', '/api/rooms/join', { body: { code: b.code } })).status, 404);

    const c = await s.pair({ approve: false });
    await s.call('POST', '/api/room/deny', { token: c.host.credential, body: { participantId: c.guest.participantId } });
    assert.equal((await s.call('POST', '/api/rooms/join', { body: { code: c.code } })).status, 404);
    const fresh = (await s.call('POST', '/api/room/reissue', { token: c.host.credential })).body;
    const again = (await s.call('POST', '/api/room/reissue', { token: c.host.credential })).body;
    assert.notEqual(fresh.code, again.code);
    assert.equal((await s.call('POST', '/api/rooms/join', { body: { code: fresh.code } })).status, 404);

    const d = (await s.call('POST', '/api/rooms')).body;
    await s.call('POST', '/api/room/leave', { token: d.host.credential });
    assert.equal((await s.call('POST', '/api/rooms/join', { body: { code: d.code } })).status, 404);
  } finally { await s.close(); }
});

test('A7 failed joins are limited per client, a correct code is refused while limited, and forwarding headers cannot reset the limit', async () => {
  const s = await boot();
  try {
    const live = (await s.call('POST', '/api/rooms')).body;
    const wrong = live.code === '000001' ? '000002' : '000001';
    const ip = '203.0.113.50';
    let limitedAt = null;
    for (let i = 1; i <= 15; i++) {
      const r = await s.call('POST', '/api/rooms/join', { ip, body: { code: wrong }, headers: { 'x-forwarded-for': `192.0.2.${i}`, 'x-real-ip': `192.0.2.${i}` } });
      if (r.status === 429) { limitedAt = i; assert.ok(Number(r.headers.get('retry-after')) > 0); break; }
      assert.equal(r.status, 404);
    }
    assert.ok(limitedAt !== null && limitedAt <= 11, `per-client limit hit at attempt ${limitedAt}`);
    assert.equal((await s.call('POST', '/api/rooms/join', { ip, body: { code: live.code } })).status, 429);
    // Another client is unaffected.
    assert.equal((await s.call('POST', '/api/rooms/join', { ip: '203.0.113.51', body: { code: wrong } })).status, 404);
  } finally { await s.close(); }
});

test('A7 without proxy trust the CF-Connecting-IP header is ignored', async () => {
  const s = await boot({ env: { TRUST_CF_CONNECTING_IP: '0' } });
  try {
    let limited = false;
    for (let i = 0; i < 15 && !limited; i++) {
      limited = (await s.call('POST', '/api/rooms/join', { body: { code: '000001' } })).status === 429;
    }
    assert.ok(limited, 'rotating a spoofed CF-Connecting-IP must not evade the limit');
  } finally { await s.close(); }
});

test('A7 one IPv6 /64 is one client', async () => {
  const s = await boot();
  try {
    let limited = false;
    for (let i = 1; i <= 40 && !limited; i++) {
      limited = (await s.call('POST', '/api/rooms/join', { ip: `2001:db8:1:2::${i.toString(16)}`, body: { code: '000001' } })).status === 429;
    }
    assert.ok(limited, 'forty guesses from forty addresses in one /64 were never limited');
  } finally { await s.close(); }
});

test('A7 room creation is limited per client and overall guessing has a global ceiling', async () => {
  const s = await boot();
  try {
    let limited = false;
    for (let i = 0; i < 15 && !limited; i++) limited = (await s.call('POST', '/api/rooms', { ip: '203.0.113.60' })).status === 429;
    assert.ok(limited);
    let globalAt = null;
    for (let i = 1; i <= 700; i++) {
      if ((await s.call('POST', '/api/rooms/join', { body: { code: '000001' } })).status === 429) { globalAt = i; break; }
    }
    assert.ok(globalAt !== null && globalAt <= 601, `global ceiling reached at ${globalAt}`);
  } finally { await s.close(); }
});

test('A9 wrong, expired, used and malformed codes are indistinguishable', async () => {
  const s = await boot();
  try {
    const used = await s.pair();
    const expired = (await s.call('POST', '/api/rooms')).body;
    s.clock.t += 11 * MIN;
    const answers = [];
    for (const code of ['999999', used.code, expired.code, 'abcdef', '12345']) {
      const r = await s.call('POST', '/api/rooms/join', { body: { code } });
      answers.push(`${r.status} ${r.text}`);
    }
    assert.equal(new Set(answers).size, 1, answers.join(' | '));
  } finally { await s.close(); }
});

test('I1/I2 rooms are isolated: credentials, approvals and signals never cross rooms or roles', async () => {
  const s = await boot();
  try {
    const a = await s.pair();
    const b = await s.pair({ approve: false });
    // Host A cannot approve the guest waiting in room B.
    const cross = await s.call('POST', '/api/room/approve', { token: a.host.credential, body: { participantId: b.guest.participantId } });
    assert.equal(cross.status, 409);
    assert.equal((await s.call('GET', '/api/room', { token: b.guest.credential })).body.you.status, 'pending');
    // Routing hints in the body are ignored; the signal stays in room A.
    const sent = await s.call('POST', '/api/signals', { token: a.host.credential, body: { ...offer, to: b.guest.participantId, roomId: b.roomId, from: b.host.participantId } });
    assert.equal(sent.status, 200);
    await s.call('POST', '/api/room/approve', { token: b.host.credential, body: { participantId: b.guest.participantId } });
    for (const who of [b.host, b.guest]) {
      const poll = (await s.call('GET', '/api/signals?after=0', { token: who.credential })).body;
      assert.deepEqual(poll.signals, []);
      assert.equal(poll.room.roomId, b.roomId);
    }
    const own = (await s.call('GET', '/api/signals?after=0', { token: a.guest.credential })).body;
    assert.equal(own.signals.length, 1);
    assert.equal(own.signals[0].from, a.host.participantId);
    assert.equal(own.signals[0].to, undefined);
    // The sender does not receive its own signal back.
    assert.deepEqual((await s.call('GET', '/api/signals?after=0', { token: a.host.credential })).body.signals, []);
    // Role checks on an admitted guest.
    assert.equal((await s.call('POST', '/api/room/reissue', { token: a.guest.credential })).status, 403);
    assert.equal((await s.call('POST', '/api/room/approve', { token: a.guest.credential, body: { participantId: a.guest.participantId } })).status, 403);
    // Only the guest may request a restart.
    assert.equal((await s.call('POST', '/api/signals', { token: a.host.credential, body: { type: 'restart', data: null } })).status, 400);
  } finally { await s.close(); }
});

test('I2/L2/L5 credentials die on end, on decline and on withdrawal, for both people', async () => {
  const s = await boot();
  try {
    const a = await s.pair();
    assert.equal((await s.call('POST', '/api/room/leave', { token: a.guest.credential })).status, 200);
    for (const who of [a.host, a.guest]) {
      assert.equal((await s.call('GET', '/api/signals?after=0', { token: who.credential })).status, 401);
      assert.equal((await s.call('GET', '/api/ice', { token: who.credential })).status, 401);
      assert.equal((await s.call('POST', '/api/signals', { token: who.credential, body: offer })).status, 401);
    }
    const b = await s.pair();
    await s.call('POST', '/api/room/leave', { token: b.host.credential });
    assert.equal((await s.call('GET', '/api/room', { token: b.guest.credential })).status, 401);

    const c = await s.pair({ approve: false });
    await s.call('POST', '/api/room/deny', { token: c.host.credential, body: { participantId: c.guest.participantId } });
    assert.equal((await s.call('GET', '/api/room', { token: c.guest.credential })).status, 401);
    assert.equal((await s.call('GET', '/api/room', { token: c.host.credential })).body.state, 'waiting');
    // A stale approval for the declined guest does nothing.
    assert.equal((await s.call('POST', '/api/room/approve', { token: c.host.credential, body: { participantId: c.guest.participantId } })).status, 409);

    const d = await s.pair({ approve: false });
    await s.call('POST', '/api/room/leave', { token: d.guest.credential });
    assert.equal((await s.call('GET', '/api/room', { token: d.host.credential })).body.participants.length, 1);
    assert.deepEqual(s.rooms.stats().rooms, 2);
  } finally { await s.close(); }
});

test('I3 TURN credentials are per participant, time limited, admitted-only, and never the static secret', async () => {
  const secret = 'qa-static-secret-value-0123456789';
  const s = await boot({ env: { TURN_URLS: 'turn:turn.example:3478', TURN_SECRET: secret, TURN_TTL_SECONDS: '600' } });
  try {
    const a = await s.pair();
    const h = await s.call('GET', '/api/ice', { token: a.host.credential });
    const g = await s.call('GET', '/api/ice', { token: a.guest.credential });
    assert.equal(h.status, 200);
    for (const [r, who] of [[h, a.host], [g, a.guest]]) {
      assert.ok(!r.text.includes(secret));
      const turn = r.body.iceServers.find((x) => x.username);
      assert.ok(turn.username.endsWith(`:${who.participantId}`));
      const expiry = Number(turn.username.split(':')[0]) * 1000;
      assert.ok(expiry > Date.now() && expiry <= Date.now() + 601_000);
      assert.equal(r.headers.get('cache-control'), 'no-store');
    }
    assert.notEqual(h.body.iceServers.at(-1).credential, g.body.iceServers.at(-1).credential);
    await s.call('POST', '/api/room/leave', { token: a.host.credential });
    assert.equal((await s.call('GET', '/api/ice', { token: a.guest.credential })).status, 401);
  } finally { await s.close(); }
});

test('I4 the transport refuses foreign origins, oversized and malformed bodies, unknown signal types and floods', async () => {
  const s = await boot({ env: { PUBLIC_ORIGIN: 'https://heymom.me' } });
  try {
    const a = await s.pair();
    assert.equal((await s.call('POST', '/api/rooms', { headers: { origin: 'https://evil.example' } })).status, 403);
    assert.equal((await s.call('GET', '/api/room', { token: a.host.credential, headers: { origin: 'https://evil.example' } })).status, 403);
    assert.equal((await s.call('GET', '/api/room', { token: a.host.credential, headers: { origin: 'https://heymom.me' } })).status, 200);
    const big = await s.call('POST', '/api/signals', { token: a.host.credential, body: { type: 'offer', data: { type: 'offer', sdp: 'x'.repeat(70_000) } } });
    assert.equal(big.status, 413);
    assert.equal((await s.call('POST', '/api/signals', { token: a.host.credential, raw: '{not json' })).status, 400);
    assert.equal((await s.call('POST', '/api/signals', { token: a.host.credential, raw: '{"type":"offer"}', headers: { 'content-type': 'text/plain' } })).status, 415);
    for (const body of [{ type: 'chat', data: 'hi' }, { type: 'offer', data: { type: 'answer', sdp: '' } }, { type: 'candidate', data: {} }, { type: '__proto__', data: null }]) {
      assert.equal((await s.call('POST', '/api/signals', { token: a.host.credential, body })).status, 400);
    }
    let floodAt = null;
    for (let i = 1; i <= 200; i++) {
      if ((await s.call('POST', '/api/signals', { token: a.guest.credential, body: { type: 'candidate', data: { candidate: '' } } })).status === 429) { floodAt = i; break; }
    }
    assert.ok(floodAt !== null && floodAt <= 161);
    for (const method of ['PUT', 'DELETE', 'PATCH']) {
      assert.equal((await s.call(method, '/api/room', { token: a.host.credential })).status, 405);
    }
  } finally { await s.close(); }
});

test('I5 nothing lists rooms and health carries no room data', async () => {
  const s = await boot();
  try {
    await s.pair();
    const health = await s.call('GET', '/healthz');
    assert.deepEqual(Object.keys(health.body).sort(), ['status', 'version']);
    for (const path of ['/api/rooms', '/api/rooms/', '/api/room', '/api/stats', '/api/debug', '/api/rooms/join']) {
      const r = await s.call('GET', path);
      assert.ok([401, 404, 405].includes(r.status), `${path} gave ${r.status}`);
      assert.ok(!/rm_|p_[A-Za-z0-9_-]{8}/.test(r.text), `${path} leaked identifiers`);
    }
    // Server source and dotfiles are not reachable through the static handler.
    for (const path of ['/..%2fserver.mjs', '/%2e%2e/rooms.mjs', '/.env', '/../.env.example', '/server.mjs', '/rooms.mjs']) {
      const r = await s.call('GET', path);
      assert.equal(r.status, 404, `${path} gave ${r.status}`);
    }
  } finally { await s.close(); }
});

test('L1 an unjoined room and its host credential are gone at code expiry', async () => {
  const s = await boot();
  try {
    const a = (await s.call('POST', '/api/rooms')).body;
    // The host keeps polling, so only the code deadline can end the room.
    for (let i = 0; i < 9; i++) { s.clock.t += MIN; assert.equal((await s.call('GET', '/api/room', { token: a.host.credential })).status, 200); }
    s.clock.t += MIN;
    assert.equal((await s.call('GET', '/api/room', { token: a.host.credential })).status, 401);
    assert.deepEqual(pick(s.rooms.stats()), { rooms: 0, liveCodes: 0, credentials: 0, pendingRetries: 0 });
  } finally { await s.close(); }
});

test('L3 a silent participant gets a bounded grace, then the room ends for both', async () => {
  const s = await boot();
  try {
    const a = await s.pair();
    // Guest keeps polling, host drops.
    s.clock.t += 60_000;
    assert.equal((await s.call('GET', '/api/signals?after=0', { token: a.guest.credential })).status, 200);
    // Host returns inside the grace with the same credential.
    assert.equal((await s.call('GET', '/api/signals?after=0', { token: a.host.credential })).status, 200);
    s.clock.t += 60_000;
    assert.equal((await s.call('GET', '/api/signals?after=0', { token: a.guest.credential })).status, 200);
    s.clock.t += 60_000;
    // Host has now been silent for two minutes.
    assert.equal((await s.call('GET', '/api/signals?after=0', { token: a.guest.credential })).status, 401);
    assert.equal((await s.call('GET', '/api/room', { token: a.host.credential })).status, 401);
    assert.equal(s.rooms.stats().rooms, 0);
  } finally { await s.close(); }
});

test('L4 an abandoned call is swept without any request, and a call has a hard maximum lifetime', async () => {
  const s = await boot();
  try {
    await s.pair();
    await s.pair({ approve: false });
    (await s.call('POST', '/api/rooms'));
    s.clock.t += 11 * MIN;
    s.rooms.sweep();
    assert.deepEqual(pick(s.rooms.stats()), { rooms: 0, liveCodes: 0, credentials: 0, pendingRetries: 0 });

    const b = await s.pair();
    const start = s.clock.t;
    while (s.clock.t - start < 60 * MIN - 30_000) {
      s.clock.t += 30_000;
      for (const who of [b.host, b.guest]) {
        const poll = await s.call('GET', '/api/signals?after=0', { token: who.credential });
        assert.equal(poll.status, 200);
        assert.equal(poll.body.room.callEndsAt, start + 60 * MIN);
        assert.equal(poll.body.room.serverNow, s.clock.t);
      }
    }
    s.clock.t += 30_000;
    assert.equal((await s.call('GET', '/api/signals?after=0', { token: b.host.credential })).status, 401);
    assert.equal((await s.call('GET', '/api/signals?after=0', { token: b.guest.credential })).status, 401);
    s.clock.t += 61 * MIN;
    s.rooms.sweep();
    const stats = s.rooms.stats();
    assert.equal(stats.rooms + stats.liveCodes + stats.credentials + stats.pendingRetries + stats.limiterKeys, 0);
  } finally { await s.close(); }
});

test('L5 an unanswered request times out and the guest credential dies', async () => {
  const s = await boot();
  try {
    const a = await s.pair({ approve: false });
    // The host keeps polling but never answers.
    for (let i = 0; i < 4; i++) {
      s.clock.t += 30_000;
      assert.equal((await s.call('GET', '/api/room', { token: a.host.credential })).status, 200);
    }
    assert.equal((await s.call('GET', '/api/room', { token: a.host.credential })).body.state, 'waiting');
    assert.equal((await s.call('GET', '/api/room', { token: a.guest.credential })).status, 401);
    assert.equal((await s.call('POST', '/api/room/approve', { token: a.host.credential, body: { participantId: a.guest.participantId } })).status, 409);
  } finally { await s.close(); }
});

test('C8 one share at a time, enforced by the server and released when the call ends', async () => {
  const s = await boot();
  try {
    const a = await s.pair();
    assert.equal((await s.call('POST', '/api/room/share/claim', { token: a.host.credential })).body.sharer, a.host.participantId);
    assert.equal((await s.call('POST', '/api/room/share/claim', { token: a.guest.credential })).status, 409);
    // The other person cannot release a slot they do not hold.
    assert.equal((await s.call('POST', '/api/room/share/release', { token: a.guest.credential })).body.sharer, a.host.participantId);
    assert.equal((await s.call('POST', '/api/room/share/release', { token: a.host.credential })).body.sharer, null);
    assert.equal((await s.call('POST', '/api/room/share/claim', { token: a.guest.credential })).body.sharer, a.guest.participantId);
    assert.equal((await s.call('GET', '/api/room', { token: a.host.credential })).body.sharer, a.guest.participantId);
  } finally { await s.close(); }
});

test('G3/G4 API responses are uncacheable and unindexed, and errors echo nothing', async () => {
  const s = await boot();
  try {
    const a = await s.pair();
    const probes = [
      await s.call('POST', '/api/rooms'),
      await s.call('POST', '/api/rooms/join', { body: { code: '424242' } }),
      await s.call('GET', '/api/room', { token: a.host.credential }),
      await s.call('GET', '/api/room', { token: 'Zm9vYmFyLWNhbmFyeS10b2tlbi12YWx1ZQ' }),
      await s.call('POST', '/api/signals', { token: a.host.credential, raw: '{"canary-body-424242' }),
      await s.call('GET', '/api/nope'),
    ];
    for (const r of probes) {
      assert.equal(r.headers.get('cache-control'), 'no-store');
      assert.match(r.headers.get('x-robots-tag') ?? '', /noindex/);
      assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
      if (r.status >= 400) {
        assert.ok(!/424242|canary|at \w+ \(|\.mjs/.test(r.text), r.text);
        assert.deepEqual(Object.keys(r.body).filter((k) => !['error', 'retryAfterMs'].includes(k)), []);
      }
    }
    const page = await s.call('GET', '/');
    assert.equal(page.status, 200);
    assert.match(page.headers.get('permissions-policy') ?? '', /camera=\(self\)/);
  } finally { await s.close(); }
});

function pick({ rooms, liveCodes, credentials, pendingRetries }) {
  return { rooms, liveCodes, credentials, pendingRetries };
}
