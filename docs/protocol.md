# HeyMom HTTP protocol

[HeyMom.me](../README.md) · [Room lifecycle](rooms.md) · [Privacy checks](../qa/privacy/GATE.md)

All calls use the same origin. POST bodies use JSON. Empty POST actions may omit
the body. Member routes require `Authorization: Bearer <credential>`. Keep
credentials in memory and pairing codes out of URLs. Responses use JSON and
`Cache-Control: no-store`.

| Method and path | Input | Response |
| --- | --- | --- |
| POST /api/rooms | Empty | `{roomId, code, codeExpiresAt, host:{participantId,credential}}` |
| POST /api/rooms/join | `{code}` as a string | `{roomId, guest:{participantId,credential}, status:"pending"}` |
| GET /api/room | Bearer | Room view |
| POST /api/room/approve | Host bearer, `{participantId}` | Room view |
| POST /api/room/deny | Host bearer, `{participantId}` | Room view |
| POST /api/room/reissue | Host bearer | `{code,codeExpiresAt}` |
| POST /api/room/leave | Bearer | `{ok:true}` |
| POST /api/room/share/claim | Admitted bearer in active room | `{sharer}` |
| POST /api/room/share/release | Admitted bearer | `{sharer}` |
| GET /api/ice | Admitted bearer in active room | `{iceServers,expiresAt}` |
| POST /api/signals | Admitted bearer in active room, `{type,data}` | `{ok:true}` |
| GET /api/signals?after=0 | Bearer | `{room,cursor,signals,reset}` |
| GET /api/signals?after=0&watch=1 | Bearer, optional `rev` | `{room,cursor,signals,reset,revision}` |
| GET /healthz | Empty | `{status:"ok",version}` |

Room views contain `roomId`, `state` (waiting, pending, active or closed),
`participants` (each with `participantId`, `role`, and `status`),
`you` (the bearer’s participant record), `sharer` (participant ID or null), and host-only `codeExpiresAt`. The host also sees `waitingUntil` while the room is waiting. Times
are Unix milliseconds. Poll during waiting, approval and during the call.
Only the host may approve a pending guest. Denial or withdrawal revokes the
pending guest’s credential. Either admitted participant hanging up ends the room
and revokes both credentials. Treat a 401 on polling as the end of that session.

Active room views include `callEndsAt` and `serverNow` in Unix milliseconds for
both callers. The deadline is set when the host approves the guest. Each call
lasts up to 60 minutes. Reconnecting or restarting ICE keeps the original
deadline. Use `callEndsAt - serverNow` for the remaining time so differences
between device clocks do not change the countdown. Stop all media and close
the peer connection at the deadline even if polling has failed. To continue,
start a new room and share its new code.

Signal types are `offer` and `answer` (matching RTCSessionDescriptionInit),
`candidate` (RTCIceCandidateInit), and `restart` (null, guest to host).
The host initiates negotiation. Each delivered signal has `id`, `type`,
`data`, and `from` (sender participant ID). Read in order, then acknowledge
by supplying the returned cursor in the next poll. Retry a network failure
with the last successfully processed cursor.
The room snapshot also serves as the heartbeat and conveys lifecycle changes.
If `reset` is true, discard the old peer connection and coordinate fresh
negotiation. A changed peer ID also requires fresh negotiation. The server
retains up to 128 messages per room and limits publishing to 160 messages per participant per 10 seconds, and a process restart ends existing rooms.

For fast updates, request `/api/signals?after=0&watch=1` for an immediate
snapshot. Send the next request as soon as you process the response, using
`after` for the signal cursor and `rev` for the returned room `revision`.
Both are nonnegative integers. Keep one request open per participant.
If both values are current, the server waits up to 2.5 seconds. A message
for this participant or a room change such as a join or approval wakes the
request immediately. A change between requests also returns immediately.
The server checks membership again before replying. A second watch from
the same participant completes the previous wait. Without `watch=1`, the
server returns immediately without a revision. Older clients and clients
that receive no revision can poll about every 750 ms.

Claim sharing after the browser grants capture and before attaching the screen
track. Stop sending and release on native stop, explicit stop, or attachment
failure. Only the server's `sharer` field grants the share slot. A 409
`share_busy` means the other participant holds it. If claim succeeded but its
response was lost, releasing as a cleanup step is safe. A leave also releases
the slot. A transient polling failure keeps membership and the slot alive.

Errors are `{error}` with `retryAfterMs` and Retry-After when rate limited.
Room errors include `invalid_code`, `rate_limited`, `capacity`,
`room_full`, `unauthorized`, `forbidden`, `share_busy`, `not_pending`
and `room_closed`. Send the join code as a JSON string. A numeric value returns `bad_request`.
Wrong, expired, used and closed pairing codes receive the same `invalid_code` response. The first successful join consumes the code,
including while the guest awaits approval. If the join response is lost, ask
the host to decline the pending request and issue a fresh code.
Poll throughout the call to maintain the participant’s 90-second reconnect
grace. See [room settings](rooms.md) for the `ROOM_*` environment overrides.
Transport errors also include `bad_request`,
`invalid_signal`, `payload_too_large`, `unsupported_media_type`,
`method_not_allowed`, `not_found` and `internal_error`.

Run `node server.mjs` on Node.js 22.13 or newer. Serve static assets from `public/`.
Set `PUBLIC_ORIGIN` to the exact public origin behind a TLS proxy.
`HOST` defaults to 0.0.0.0, `PORT` to 8080, and `RELEASE_VERSION` to
0.8.0. Set `TRUST_CF_CONNECTING_IP=1` and `TRUSTED_PROXY_IP` to the exact
reverse proxy address seen by the Node socket. Enable this only for restricted
ingress through a proxy that overwrites CF-Connecting-IP. Other connections
are limited by their socket address. IPv6 clients share a rate-limit bucket
per /64 prefix. X-Forwarded-For is ignored.

`STUN_URLS` accepts comma-separated stun/stuns URLs. For coturn REST
credentials set `TURN_URLS` to comma-separated turn/turns URLs, `TURN_SECRET`
to the shared secret, and optionally `TURN_TTL_SECONDS` (default 600, range
60–3600). Both TURN_URLS and TURN_SECRET are required to enable relay. The
ICE response issues per-participant time-limited credentials. Refresh ICE
configuration before expiry when restarting ICE. With relay disabled,
`expiresAt` is null. Single server instance required for in-memory rooms.
