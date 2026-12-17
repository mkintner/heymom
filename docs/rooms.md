# Room store contract (`rooms.mjs`)

Owner: Backend — Rooms and Pairing. Tests: `node --test test/rooms.test.mjs`. HTTP routes, sockets and the client protocol are in `docs/protocol.md` (owned by Signaling). This file covers only the in-process module that `server.mjs` imports.

```js
import { createRoomStore, roomOptionsFromEnv, normalizeCode, RoomError, DEFAULTS } from './rooms.mjs';
const rooms = createRoomStore({ ...roomOptionsFromEnv(), now /* optional clock */ }).start();
```

Every method is synchronous. A method returns a plain object or throws a `RoomError { code, status, retryAfterMs? }`. `err.toJSON()` returns `{ error, retryAfterMs? }`. Error messages, events and `stats()` never contain a pairing code or a credential.

## Methods

| Method | Who | Result |
| --- | --- | --- |
| `createRoom({ clientKey })` | anyone | `{ roomId, code, codeExpiresAt, host: { participantId, credential } }` |
| `requestJoin({ code, clientKey })` | anyone | `{ roomId, guest: { participantId, credential }, status: 'pending' }` |
| `approveGuest({ credential, participantId })` | host | room view (`state: 'active'`) |
| `denyGuest({ credential, participantId })` | host | room view (`state: 'waiting'`, `waitingUntil`) |
| `reissueCode({ credential })` | host, no guest | `{ code, codeExpiresAt }` |
| `authenticate(credential)` | — | `{ roomId, participantId, role, status }` or `null` |
| `touch(credential)` | any member | `true`/`false`. Call it on every authenticated request or poll |
| `getRoomView(credential)` | any member, including a pending guest | `{ roomId, state, you, participants[], sharer, callEndsAt?, serverNow?, codeExpiresAt?, waitingUntil? }` (the last two only for the host) |
| `claimShare(credential)` / `releaseShare(credential)` | admitted member, active room | `{ sharer }`. Claim throws `share_busy` |
| `leave(credential)` | any member | `true`/`false`, idempotent |
| `closeRoom(credential)` | host | `true` |
| `sweep()`, `start()`, `stop()` | server | expiry sweep on one unref'd interval |
| `stats()` | **tests and internal use only, never over HTTP** | `{ rooms, liveCodes, credentials, pendingRetries (always 0), limiterKeys, timers }` |
| `on(event, fn)` / `off` | server | see Events |

Room `state` is one of `waiting`, `pending`, `active` or `closed`. A participant's `status` is `pending` or `admitted`.

## Rules

- **Codes.** `crypto.randomInt(0, 1e6)`, zero-padded to six characters, and handled as strings throughout. A new code never collides with a live one. `normalizeCode` strips spaces, dashes and dots and needs exactly six digits; a JS number is refused because it loses leading zeros. A code lives at most 10 minutes, and the module will not let it be configured any longer. Expiry is checked when the code is redeemed, not only by the sweep.
- **Single use.** The first successful `requestJoin` consumes the code synchronously, so of N concurrent joins exactly one wins. A code also dies on expiry, on reissue, and when the room closes.
- **One answer.** Wrong, expired, used and closed codes all throw the same `invalid_code` (404).
- **No retry path (A3/A6).** A consumed code fails with `invalid_code` for every later submit, including one from the same address (shared NAT), and it never affects the pending or admitted guest. If a join response is lost, the guest asks the host for a new code. The frontend should disable Join while a request is in flight. A per-submit idempotency nonce is deferred: it is not needed for v0.1.0.
- **Approval.** Only the host credential can approve or deny. A pending guest can only `getRoomView`, `touch` and `leave`. Signaling must not relay signals or issue ICE/TURN credentials until `status === 'admitted'`. Deny or a 2-minute approval timeout kills the guest credential (`guest-denied`). The room then goes back to `waiting` with no code, and the host must `reissueCode` within one code lifetime or the room closes.
- **Cap.** A room holds one host and one guest.
- **Credentials.** 256-bit `randomBytes` encoded as base64url. Only their SHA-256 hashes are stored, so lookup is a hash-map probe on a digest and leaks no timing about the secret. Each credential is scoped to one room and one participant. They travel in `Authorization: Bearer` or a request body, never in a URL.
- **Ending.** When either admitted person calls `leave`, the room closes and both credentials die (`participant-left`, then `room-closed`). A pending guest who withdraws does not end the host's room.
- **Reconnect grace.** A disconnect is not a leave. If an admitted participant does not `touch` within `reconnectGraceMs` (90 s), the room closes with `disconnect_timeout`.
- **Unjoined rooms.** A room with no guest closes when its code expires (`code_expired`).
- **Call deadline.** Approval starts one hour for both callers. The active room view reports the fixed deadline (`callEndsAt`) and current server time (`serverNow`) as Unix milliseconds. Reconnects never reset the deadline. Continuing after expiry requires a fresh room and code.
- **Room deadline.** The room also has an absolute lifetime from creation, including time spent waiting and reissuing codes. The earlier of the two deadlines ends the room (`max_lifetime`). Closing removes the room, its codes and both credentials. Rate limits expire separately.
- **Lazy expiry.** Every credential lookup enforces expiry, so deadlines hold even between sweeps.

## Limits (per `clientKey`; Signaling must pass the trusted client address)

| Limit | Default | Env |
| --- | --- | --- |
| Failed joins per client | 10/min, 30/h | `ROOM_JOIN_PER_MINUTE`, `ROOM_JOIN_PER_HOUR` |
| Global failed joins | 600/min | `ROOM_GLOBAL_FAILED_JOINS_PER_MINUTE` |
| Room creates per client | 10/min, 60/h | `ROOM_CREATE_PER_MINUTE`, `ROOM_CREATE_PER_HOUR` |
| Global room creates | 600/min | `ROOM_GLOBAL_CREATES_PER_MINUTE` |
| Live rooms | 5000 (`capacity`, 503) | `ROOM_MAX_ROOMS` |
| Code TTL | 10 min, which is also the ceiling | `ROOM_CODE_TTL_MS` |
| Approval TTL | 2 min | `ROOM_APPROVAL_TTL_MS` |
| Reconnect grace | 90 s | `ROOM_RECONNECT_GRACE_MS` |
| Max call duration from approval | 60 min, which is also the ceiling | `ROOM_CALL_TTL_MS` |
| Max room lifetime from creation | 4 h | `ROOM_MAX_TTL_MS` |
| Sweep interval | 15 s | `ROOM_SWEEP_INTERVAL_MS` |

## Events

`join-requested {roomId, participantId}`, `guest-admitted {roomId, participantId}`, `guest-denied {roomId, participantId, reason: denied|approval_timeout}`, `participant-left {roomId, participantId, role, reason}`, `share-changed {roomId, sharer}`, `room-closed {roomId, reason: host_left|guest_left|host_closed|code_expired|disconnect_timeout|max_lifetime}`.

On `room-closed`, Signaling should close every socket and stream for that room and drop its signal queue. `roomId` is random and cannot be used to join, so it is the only room identifier that may appear in logs.

## Error codes

`invalid_code` 404 · `rate_limited` 429 (+`retryAfterMs`) · `capacity` 503 · `room_full` 409 · `unauthorized` 401 · `forbidden` 403 · `share_busy` 409 · `not_pending` 409 · `room_closed` 410 · `bad_request` 400.
