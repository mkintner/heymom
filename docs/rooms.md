# Room store contract (`rooms.mjs`)

[HeyMom.me](../README.md) · [HTTP protocol](protocol.md) · [Privacy checks](../qa/privacy/GATE.md)

The [room store](../rooms.mjs) runs in the same process as the [HTTP server](../server.mjs). Run `node --test test/rooms.test.mjs` from the project root. To create a store in an ES module at the root, use the following example.

```js
import { createRoomStore, roomOptionsFromEnv } from './rooms.mjs';
const rooms = createRoomStore(roomOptionsFromEnv()).start();
```

Every method is synchronous. Return types vary by method. A rejected operation can throw a `RoomError { code, status, retryAfterMs? }`. `err.toJSON()` returns `{ error, retryAfterMs? }`. Error messages, events and `stats()` do not include pairing codes or credentials.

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
| `claimShare(credential)` | admitted member, active room | `{ sharer }`. Throws `share_busy` if the peer is sharing |
| `releaseShare(credential)` | admitted member | `{ sharer }`. Only the current sharer can clear the slot |
| `leave(credential)` | any member | `true`/`false`, idempotent |
| `closeRoom(credential)` | host | `true` |
| `sweep()`, `start()`, `stop()` | server | expiry sweep on one unref'd interval |
| `stats()` | **tests and internal use only, never over HTTP** | `{ rooms, liveCodes, credentials, pendingRetries (always 0), limiterKeys, timers }` |
| `on(event, fn)` / `off` | server | see Events |

Room `state` is one of `waiting`, `pending`, `active` or `closed`. A participant’s `status` is `pending` or `admitted`. Closing a room revokes its credentials, so a later HTTP poll normally receives 401.

## Rules

- **Codes.** `crypto.randomInt(0, 1e6)`, zero-padded to six characters, and handled as strings throughout. A new code never collides with a live one. `normalizeCode` strips spaces, dashes and dots and needs exactly six digits. The helper can convert numbers to strings internally. The HTTP join endpoint requires a string so it can preserve leading zeros. A code lives at most 10 minutes, and the module will not let it be configured any longer. Expiry is checked when the code is redeemed, not only by the sweep.
- **Single use.** The first successful `requestJoin` consumes the code synchronously, so of N concurrent joins exactly one wins. A code also dies on expiry, on reissue, and when the room closes.
- **One answer.** Wrong, expired, used and closed codes all throw the same `invalid_code` (404).
- **Lost join response.** Another submission of the consumed code fails even from the same network address. It does not change the first request. Ask the host to decline any pending request and issue a new code.
- **Approval.** Only the host credential can approve or deny. A pending guest can only `getRoomView`, `touch` and `leave`. Signaling must not relay signals or issue ICE/TURN credentials until `status === 'admitted'`. Deny or a 2-minute approval timeout kills the guest credential (`guest-denied`). The room then goes back to `waiting` with no code, and the host must `reissueCode` within one code lifetime or the room closes.
- **Cap.** A room holds one host and one guest.
- **Credentials.** 256-bit `randomBytes` encoded as base64url. The room store keeps only SHA-256 hashes. Each credential is scoped to one room and one participant. Clients send them in the `Authorization: Bearer` header only.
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

On `room-closed`, the server wakes waiting HTTP requests and removes the signal queue. The browsers close their peer connections and stop local capture. Keep codes, credentials and signaling contents out of logs.

## Error codes

`invalid_code` 404 · `rate_limited` 429 (+`retryAfterMs`) · `capacity` 503 · `room_full` 409 · `unauthorized` 401 · `forbidden` 403 · `share_busy` 409 · `not_pending` 409 · `room_closed` 410 · `bad_request` 400.
