import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { createHeyMomServer } from '../server.mjs';

async function start(t, env = {}) {
  const server = createHeyMomServer({ env: {
    PUBLIC_ORIGIN: 'https://example.test', RELEASE_VERSION: '0.1.0-test',
    STUN_URLS: 'stun:stun.example.test', TURN_URLS: 'turn:relay.example.test',
    TURN_SECRET: 'test-secret', TURN_TTL_SECONDS: '120', ...env,
  } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  return async function request(path, { method = 'GET', user, body, origin, clientIp } = {}) {
    const headers = {};
    if (user) headers.authorization = `Bearer ${user.credential}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (origin) headers.origin = origin;
    if (clientIp) headers['cf-connecting-ip'] = clientIp;
    const response = await fetch(base + path, { method, headers, body: JSON.stringify(body) });
    return { status: response.status, headers: response.headers, body: await response.json() };
  };
}

async function pair(request) {
  const created = await request('/api/rooms', { method: 'POST' });
  assert.equal(created.status, 200);
  const { host, code } = created.body;
  assert.match(code, /^\d{6}$/);
  const joined = await request('/api/rooms/join', { method: 'POST', body: { code } });
  assert.equal(joined.status, 200);
  return { host, guest: joined.body.guest };
}

function approve(request, host, guest) {
  return request('/api/room/approve', {
    method: 'POST', user: host, body: { participantId: guest.participantId },
  });
}

const offer = { type: 'offer', data: { type: 'offer', sdp: 'test-offer' } };

test('admission, room routing, polling replay, and hangup', async t => {
  const request = await start(t);
  const { host, guest } = await pair(request);
  const other = await pair(request);
  assert.equal((await request('/api/ice', { user: guest })).status, 403);
  assert.equal((await request('/api/signals', { method: 'POST', user: guest, body: offer })).status, 403);
  assert.equal((await approve(request, guest, guest)).status, 403);
  assert.equal((await approve(request, host, other.guest)).status, 409);
  assert.equal((await approve(request, host, guest)).body.state, 'active');
  assert.equal((await approve(request, other.host, other.guest)).body.state, 'active');

  assert.equal((await request('/api/signals', {
    method: 'POST', user: host,
    body: { ...offer, to: other.guest.participantId, roomId: 'other-room' },
  })).status, 200);
  const received = await request('/api/signals?after=0', { user: guest });
  assert.deepEqual(received.body.signals, [{ id: 1, ...offer, from: host.participantId }]);
  assert.equal(received.headers.get('cache-control'), 'no-store');
  const replay = (await request('/api/signals?after=0', { user: guest })).body;
  assert.ok(replay.room.serverNow >= received.body.room.serverNow);
  assert.deepEqual(replay, { ...received.body, room: { ...received.body.room, serverNow: replay.room.serverNow } });
  assert.deepEqual((await request('/api/signals?after=1', { user: guest })).body.signals, []);
  assert.deepEqual((await request('/api/signals?after=0', { user: other.guest })).body.signals, []);
  assert.deepEqual((await request('/api/signals?after=0', { user: host })).body.signals, []);

  await request('/api/room/leave', { method: 'POST', user: host });
  assert.equal((await request('/api/signals', { user: guest })).status, 401);
  assert.equal((await request('/api/ice', { user: host })).status, 401);
});

test('concurrent joins from one address cannot take over a pending credential', async t => {
  const request = await start(t, { ROOM_JOIN_PER_MINUTE: '4' });
  const { body: { host, code } } = await request('/api/rooms', { method: 'POST' });
  const join = () => request('/api/rooms/join', { method: 'POST', body: { code } });
  const joins = await Promise.all([join(), join()]);
  assert.deepEqual(joins.map(response => response.status).sort(), [200, 404]);
  assert.deepEqual(joins.find(response => response.status === 404).body, { error: 'invalid_code' });
  const { guest } = joins.find(response => response.status === 200).body;
  const retry = await join();
  assert.equal(retry.status, 404);
  assert.deepEqual(retry.body, { error: 'invalid_code' });
  const pending = await request('/api/room', { user: guest });
  assert.equal(pending.status, 200);
  assert.equal(pending.body.you.status, 'pending');
  assert.equal((await approve(request, host, guest)).body.state, 'active');
  assert.equal((await request('/api/ice', { user: guest })).status, 200);
});

test('share lock is exclusive and guest hangup revokes both participants', async t => {
  const request = await start(t);
  const { host, guest } = await pair(request);
  await approve(request, host, guest);
  const claim = user => request('/api/room/share/claim', { method: 'POST', user });
  assert.deepEqual((await claim(guest)).body, { sharer: guest.participantId });
  assert.equal((await claim(host)).body.error, 'share_busy');
  const release = await request('/api/room/share/release', { method: 'POST', user: host });
  assert.equal(release.body.sharer, guest.participantId);
  await request('/api/room/leave', { method: 'POST', user: guest });
  const view = await request('/api/room', { user: host });
  assert.equal(view.status, 401);
  assert.equal((await request('/api/room', { user: guest })).status, 401);
});

test('ICE credentials are short-lived and participant-scoped', async t => {
  const request = await start(t);
  const { host, guest } = await pair(request);
  await approve(request, host, guest);
  const before = Date.now();
  const hostIce = (await request('/api/ice', { user: host })).body;
  const guestIce = (await request('/api/ice', { user: guest })).body;
  const turn = hostIce.iceServers[1];
  assert.ok(hostIce.expiresAt >= before + 119_000 && hostIce.expiresAt <= Date.now() + 120_000);
  assert.equal(turn.username, `${hostIce.expiresAt / 1000}:${host.participantId}`);
  assert.equal(turn.credential, createHmac('sha1', 'test-secret').update(turn.username).digest('base64'));
  assert.notEqual(turn.credential, guestIce.iceServers[1].credential);
  assert.ok(!JSON.stringify(hostIce).includes('test-secret'));
});

test('origin, body size, message type and health checks', async t => {
  const request = await start(t);
  assert.equal((await request('/api/rooms', { method: 'POST', origin: 'https://other.test' })).status, 403);
  const { host, guest } = await pair(request);
  await approve(request, host, guest);
  const post = body => request('/api/signals', { method: 'POST', user: host, body });
  assert.equal((await post({ type: 'unknown', data: null })).status, 400);
  assert.equal((await post({ bogus: 'x'.repeat(70_000) })).status, 413);
  assert.equal((await request('/api/room')).status, 401);
  assert.deepEqual((await request('/healthz')).body, { status: 'ok', version: '0.1.0-test' });
});

test('an outdated recipient cursor reports overflow with no partial replay', async t => {
  const request = await start(t);
  const { host, guest } = await pair(request);
  await approve(request, host, guest);
  for (let index = 0; index < 129; index++) {
    assert.equal((await request('/api/signals', { method: 'POST', user: host, body: offer })).status, 200);
  }
  const poll = await request('/api/signals?after=0', { user: guest });
  assert.equal(poll.body.reset, true);
  assert.equal(poll.body.cursor, 129);
  assert.deepEqual(poll.body.signals, []);
  assert.equal((await request('/api/signals?after=0', { user: host })).body.reset, false);
});

test('a fresh call cannot replay signals from an ended call', async t => {
  const request = await start(t);
  const { host, guest } = await pair(request);
  await approve(request, host, guest);
  const send = (user, body) => request('/api/signals', { method: 'POST', user, body });
  await send(host, offer);
  await send(guest, { type: 'candidate', data: { candidate: 'old-peer-candidate' } });
  await request('/api/room/leave', { method: 'POST', user: guest });
  const fresh = await pair(request);
  assert.equal((await approve(request, fresh.host, fresh.guest)).body.state, 'active');
  assert.deepEqual((await request('/api/signals', { user: fresh.host })).body.signals, []);
  await send(fresh.host, offer);
  const poll = (await request('/api/signals', { user: fresh.guest })).body;
  assert.deepEqual(poll.signals, [{ id: 1, ...offer, from: fresh.host.participantId }]);
  assert.equal((await request('/api/signals', { user: guest })).status, 401);
});


test('room environment limits apply and untrusted peers cannot spoof the client address', async t => {
  const request = await start(t, {
    ROOM_CREATE_PER_MINUTE: '1',
    TRUST_CF_CONNECTING_IP: '1',
    TRUSTED_PROXY_IP: '192.0.2.1',
  });
  assert.equal((await request('/api/rooms', { method: 'POST', clientIp: '198.51.100.1' })).status, 200);
  const limited = await request('/api/rooms', { method: 'POST', clientIp: '198.51.100.2' });
  assert.equal(limited.status, 429);
  assert.equal(limited.body.error, 'rate_limited');
  assert.ok(limited.body.retryAfterMs > 0);
  assert.equal(Number(limited.headers.get('retry-after')), Math.ceil(limited.body.retryAfterMs / 1000));
});

test('forwarded client addresses are honored from the configured proxy only', async t => {
  const request = await start(t, {
    ROOM_CREATE_PER_MINUTE: '1',
    TRUST_CF_CONNECTING_IP: '1',
    TRUSTED_PROXY_IP: '127.0.0.1',
  });
  for (const clientIp of ['198.51.100.1', '198.51.100.2']) {
    assert.equal((await request('/api/rooms', { method: 'POST', clientIp })).status, 200);
  }
  assert.equal((await request('/api/rooms', { method: 'POST', clientIp: '198.51.100.1' })).status, 429);
});

test('equivalent IPv6 spellings and addresses in one /64 share a bucket', async t => {
  const request = await start(t, {
    ROOM_CREATE_PER_MINUTE: '1',
    TRUST_CF_CONNECTING_IP: '1',
    TRUSTED_PROXY_IP: '127.0.0.1',
  });
  const create = clientIp => request('/api/rooms', { method: 'POST', clientIp });
  assert.equal((await create('2001:db8::abcd')).status, 200);
  assert.equal((await create('2001:0DB8:0000:0000:1234:0000:0000:0001')).status, 429);
  assert.equal((await create('2001:db8:0:1::1')).status, 200);
});
