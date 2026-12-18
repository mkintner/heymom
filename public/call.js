import { createCallMedia } from "./media.js?v=0.8.0";
import { callEmblem, guideMarkup, updateGuide } from "./guide.js?v=0.8.0";
import { bindChatTools, revealChat } from "./chat-tools.js?v=0.8.0";
import { attachClocks } from "./clocks.js?v=0.8.0";

const root = document.querySelector("#call-root");
const form = document.querySelector("#join-form");
const input = document.querySelector("#join-code");
const joinError = document.querySelector("#join-error");
const entryButtons = [...document.querySelectorAll('[data-action="start-call"], #join-submit')];
let session;
let entering = false;
const shareCanceled = "Screen sharing didn’t start. You can still talk.";

async function request(path, { token, method = "GET", body, signal, keepalive } = {}) {
  const headers = new Headers();
  if (token) headers.set("Authorization", `Bearer ${token}`);
  if (body !== undefined) headers.set("Content-Type", "application/json");
  const response = await fetch(`/api/${path}`, {
    method, headers, body: JSON.stringify(body), signal, keepalive, cache: "no-store",
  });
  const result = await response.json();
  if (!response.ok) {
    throw Object.assign(new Error(result.error), { status: response.status });
  }
  return result;
}

function setJoinError(message) {
  joinError.textContent = message;
  joinError.hidden = !message;
  if (message) input.setAttribute("aria-invalid", "true");
  else input.removeAttribute("aria-invalid");
}

function mount() {
  root.innerHTML = `
    <main class="call-panel" aria-labelledby="call-title">
      ${callEmblem}
      <div class="call-top">
      <h1 id="call-title" tabindex="-1">Connecting to your call</h1>
      <p data-part="status" role="status"></p>
      <div class="call-options">
        <label class="clock-setting">My time zone
          <select data-part="time-zone" aria-label="Your time zone"></select>
        </label>
        <span class="call-count" data-part="remaining" hidden></span>
        <span class="visually-hidden" data-part="warning" role="status"></span>
      </div>
      </div>
      <div data-part="code-box" hidden>
        <p>Read these six digits to the person you’re calling.</p>
        <p class="call-code" data-part="code"></p>
        <button type="button" data-action="reissue" hidden>Get a new code</button>
      </div>
      <div data-part="approval" hidden>
        <div class="call-controls">
          <button type="button" data-action="approve">Connect</button>
          <button type="button" data-action="deny">Decline</button>
        </div>
      </div>
      <p class="call-error" data-part="error" role="alert"></p>
      <audio data-part="audio" autoplay></audio>
      <div class="call-workspace" data-part="workspace" hidden>
        <div class="call-stage" data-part="stage">
          <div class="call-cameras" data-part="cameras" hidden>
            <div class="camera-tile" data-part="local-tile" hidden>
              <video data-part="local-camera" aria-label="Your camera preview" autoplay playsinline muted hidden></video>
              <span class="video-time" data-part="local-clock" hidden></span>
            </div>
            <div class="camera-tile" data-part="remote-tile" hidden>
              <video data-part="remote-camera" aria-label="Other caller’s camera" autoplay playsinline muted hidden></video>
              <span class="video-time" data-part="remote-clock" hidden></span>
            </div>
          </div>
          <video class="call-screen" data-part="screen" aria-label="Shared screen" autoplay playsinline muted hidden></video>
          <video class="call-screen" data-part="local-screen" aria-label="Your shared screen" autoplay playsinline muted hidden></video>
          ${guideMarkup}
          <p data-part="no-video" hidden></p>
        </div>
        <aside class="call-chat" data-part="chat" aria-labelledby="chat-heading" hidden>
          <div class="chat-title">
            <h2 id="chat-heading">Chat</h2>
            <button type="button" data-action="close-chat" aria-label="Close chat">×</button>
          </div>
          <div class="call-messages" data-part="messages" role="log" aria-label="Messages" tabindex="0"></div>
          <form data-part="chat-form">
            <label class="visually-hidden" for="call-message">Message</label>
            <textarea id="call-message" rows="2" maxlength="2000" placeholder="Type a message or paste a picture"></textarea>
            <input type="file" data-part="chat-file" aria-label="Choose a picture" accept="image/png,image/jpeg,image/webp,image/gif" hidden>
            <div class="chat-actions">
              <button type="button" data-action="picture">Add picture</button>
              <button type="submit" data-action="send">Send</button>
            </div>
            <p data-part="chat-status" role="status"></p>
          </form>
        </aside>
      </div>
      <div class="call-controls call-toolbar" role="group" aria-label="Call controls">
        <button type="button" data-action="camera" hidden>Turn camera on</button>
        <button type="button" data-action="play" hidden>Play call audio</button>
        <button type="button" data-action="mute" hidden>Mute</button>
        <button type="button" data-action="share" hidden>Share screen</button>
        <button type="button" data-action="chat" aria-expanded="false" hidden>Chat</button>
        <button type="button" data-action="fullscreen" hidden>Full screen</button>
        <button type="button" class="call-leave" data-action="leave">End call</button>
      </div>
      <div class="call-credit">Developed by <a href="https://cnerd.ai/" target="_blank" rel="noopener noreferrer">CNERD.ai</a></div>
    </main>
  `;
  root.hidden = false;
  document.body.dataset.view = "call";
  window.scrollTo({ top: 0, behavior: "instant" });
  root.querySelector("h1").focus({ preventScroll: true });
}

const part = name => root.querySelector(`[data-part="${name}"]`);
const button = name => root.querySelector(`[data-action="${name}"]`);
function say(element, content) {
  if (element.textContent !== content) element.textContent = content;
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function enter(role, code, trigger) {
  if (entering || session) return;
  entering = true;
  setJoinError("");
  entryButtons.forEach(element => { element.disabled = true; });
  // Avoid a flash for instant requests. Give slower networks a visible acknowledgement.
  const progress = setTimeout(() => {
    root.innerHTML = `<div class="call-panel entering waiting" role="status">${callEmblem}
      <h1>${role === "host" ? "Getting your code…" : "Joining the call…"}</h1></div>`;
    root.hidden = false;
    document.body.dataset.view = "call";
    window.scrollTo({ top: 0, behavior: "instant" });
  }, 150);
  try {
    const result = await request(role === "host" ? "rooms" : "rooms/join", {
      method: "POST", body: role === "guest" ? { code } : undefined,
      signal: AbortSignal.timeout(10000),
    });
    const current = {
      role, trigger, code: result.code, token: result[role].credential,
      participantId: result[role].participantId,
      room: { state: result.status ?? "waiting", participants: [], codeExpiresAt: result.codeExpiresAt },
      cursor: 0, abort: new AbortController(),
      media: null, mediaState: {}, reconnecting: false,
    };
    session = current;
    mount();
    render(current);
    bindControls(current);
    void poll(current);
  } catch (error) {
    const message = entryError(error);
    if (role === "guest") {
      if (!root.hidden) returnHome(input);
      setJoinError(message);
      input.focus();
    } else {
      mount();
      say(root.querySelector("h1"), "Couldn’t start a video call");
      say(part("error"), message);
      say(button("leave"), "Back to home");
      button("leave").onclick = () => returnHome(trigger);
    }
  } finally {
    entering = false;
    clearTimeout(progress);
    entryButtons.forEach(element => { element.disabled = false; });
  }
}

function entryError(error) {
  switch (error.status) {
    case 404:
    case 410:
      return "That code is invalid or expired. Ask for a current code and try again.";
    case 409:
      return "That call is full or already has a request waiting.";
    case 429:
      return "Too many attempts. Wait a moment and try again.";
    default:
      return "Couldn’t reach the call service. Check your connection and try again.";
  }
}

function returnHome(trigger) {
  root.hidden = true;
  root.replaceChildren();
  document.body.dataset.view = "landing";
  trigger?.focus();
}

if (root && form && input && joinError) {
  // A held Enter key must not consent to the next prompt as focus moves.
  root.addEventListener("keydown", event => {
    if (event.repeat && event.key === "Enter" && event.target.matches("button")) event.preventDefault();
  });
  input.addEventListener("input", () => setJoinError(""));
  form.addEventListener("submit", event => {
    event.preventDefault();
    const code = input.value.replace(/[\s\u2010-\u2015-]+/g, "");
    if (!/^[0-9]{6}$/.test(code)) {
      setJoinError("Enter the six numbers from the person who started the call.");
      input.focus();
      return;
    }
    void enter("guest", code, input);
  });
  document.querySelectorAll('[data-action="start-call"]').forEach(trigger => {
    trigger.addEventListener("click", () => void enter("host", undefined, trigger));
  });
}

function member(current, route, body, method = "POST", watch) {
  return request(route, {
    token: current.token, method, body,
    signal: AbortSignal.any([current.abort.signal, AbortSignal.timeout(8000), ...(watch ? [watch.signal] : [])]),
  });
}

function render(current) {
  if (session !== current || current.ended) return;
  const { room, role, mediaState, reconnecting, busy } = current;
  const active = room.state === "active";
  const connected = mediaState.connectionState === "connected";
  const pending = room.participants.find(person => person.status === "pending")?.participantId;
  const sharer = current.sharer;
  const hasCode = Boolean(current.code && room.codeExpiresAt > Date.now());
  const guestWaiting = !active && role === "guest";
  const approving = !active && busy === "approve";
  const canShare = typeof navigator.mediaDevices?.getDisplayMedia === "function";
  const heading = active ? "Your call"
    : reconnecting ? "Reconnecting…"
      : guestWaiting || approving ? "Connecting you…"
        : pending ? "Someone’s here!"
          : hasCode ? "Your call code" : "Need a new code?";
  const panel = root.querySelector(".call-panel");
  const title = root.querySelector("h1");
  const becomingActive = active && !panel.classList.contains("call-active");
  say(title, heading);
  panel.classList.toggle("waiting", guestWaiting || approving || reconnecting);
  say(part("status"), reconnecting ? "Connection lost. Trying to reconnect…"
    : guestWaiting ? "Waiting for the person who started the call to choose Connect. You can stay right here."
    : approving ? "Stay here while we bring you together."
    : !active ? pending ? "Someone entered your code. If you know who it is, choose Connect."
      : hasCode ? "Waiting for them to enter your code…" : "Choose Get a new code and read it to the other person."
    : !current.micReady ? current.micPending ? "Waiting for microphone access…" : "Turn on your microphone to talk."
    : !button("play").hidden ? "Choose Play call audio to hear the other person."
    : current.sharePending === "start" && !mediaState.sharing ? "Choose what to show, then select Share."
    : connected ? connectionMessage(current, canShare)
    : current.wasConnected ? "Reconnecting audio…" : "Connecting audio…");

  part("code-box").hidden = active || role !== "host" || Boolean(pending);
  const code = hasCode ? current.code : "";
  part("code").hidden = !hasCode;
  part("code-box").firstElementChild.hidden = !hasCode;
  say(part("code"), code.replace(/^(...)(...)$/, "$1 $2"));
  part("code").setAttribute("aria-label", code ? `Call code: ${[...code.slice(0, 3)].join(" ")}, ${[...code.slice(3)].join(" ")}` : "");
  button("reissue").hidden = Boolean(pending);
  part("approval").hidden = active || role !== "host" || !pending || approving;
  for (const action of ["reissue", "approve", "deny"]) {
    button(action).disabled = Boolean(busy || reconnecting);
  }
  button("mic").hidden = !active || Boolean(current.micReady || current.micPending);
  button("mic").disabled = Boolean(current.micPending || reconnecting);
  button("mute").hidden = !active || !current.micReady;
  say(button("mute"), mediaState.muted ? "Unmute" : "Mute");
  button("mute").classList.toggle("is-muted", Boolean(mediaState.muted));
  button("camera").hidden = !active || !current.micReady;
  button("camera").disabled = Boolean(mediaState.cameraPending || (!mediaState.cameraOn && (!connected || reconnecting)));
  say(button("camera"), mediaState.cameraOn ? "Turn camera off" : "Turn camera on");
  part("remote-camera").hidden = !active || !mediaState.remoteCameraOn;
  part("local-camera").hidden = !active || !mediaState.cameraOn;
  part("local-tile").hidden = part("local-camera").hidden;
  part("remote-tile").hidden = part("remote-camera").hidden;
  button("share").hidden = !active || !current.micReady || !canShare;
  say(part("no-video"), mediaState.muted ? "Choose Unmute when you’re ready to talk."
    : current.sharePending === "start" ? "Choose a window or tab, then select Share."
    : "You’re on an audio call.");
  button("share").disabled = Boolean(current.sharePending || current.releasePending || (!mediaState.sharing &&
    (!connected || reconnecting || (sharer && sharer !== role))));
  button("share").classList.toggle("is-sharing", Boolean(mediaState.sharing));
  say(button("share"), mediaState.sharing ? "Stop sharing" : sharer && sharer !== role
    ? "The other person is sharing" : "Share screen");
  panel.classList.toggle("call-active", active);
  part("workspace").hidden = !active;
  part("cameras").hidden = !mediaState.cameraOn && !mediaState.remoteCameraOn;
  part("screen").hidden = !active || !sharer || sharer === role;
  part("local-screen").hidden = !active || !mediaState.sharing;
  updateGuide(current, part, button, say);
  part("no-video").hidden = Boolean(!part("guide").hidden || mediaState.cameraOn || mediaState.remoteCameraOn || sharer);
  if (becomingActive) {
    // Returning from the lower start button or joining on a phone should show the next step immediately.
    window.scrollTo({ top: 0, behavior: "instant" });
    button("mic").focus({ preventScroll: true });
  }
  button("chat").hidden = !active;
  button("fullscreen").hidden = !active || !document.fullscreenEnabled;
  button("send").disabled = !mediaState.chatReady;
  button("picture").disabled = !mediaState.chatReady;
  current.snapshots?.setReady(mediaState.chatReady, mediaState.sharing || current.sharePending);
}

function connectionMessage({ mediaState, sharer, role }, canShare) {
  const audio = mediaState.muted ? "Microphone muted. Choose Unmute to talk." : "Connected.";
  if (mediaState.sharing) return `${audio} You are sharing your screen.`;
  if (sharer && sharer !== role) return `${audio} Viewing the other person’s screen.`;
  if (mediaState.muted) return audio;
  return canShare ? "Connected. Choose Share screen to show a tab or window."
    : "Connected. You can watch a shared screen here.";
}

const timeUp = "Your one-hour call has ended. Start a new video call and share the new code to reconnect.";

// This limit follows the server's admission clock. Local clock skew, polling and
// reconnects must never extend a session, even when signaling goes offline.
function setDeadline(current, room) {
  if (room.state !== "active" || !Number.isFinite(room.callEndsAt) || !Number.isFinite(room.serverNow)) return;
  const left = Math.max(0, Math.min(3600000, room.callEndsAt - room.serverNow));
  current.deadline = Math.min(current.deadline ?? Infinity, performance.now() + left);
  if (current.timer) return;
  const tick = () => {
    if (current.ended || current !== session) return;
    const ms = current.deadline - performance.now();
    if (ms <= 0) return end(current, timeUp);
    const seconds = Math.ceil(ms / 1000);
    const countdown = part("remaining");
    countdown.hidden = false;
    countdown.classList.toggle("soon", seconds <= 300);
    say(countdown, Math.floor(seconds/60) + ":" + String(seconds%60).padStart(2,"0") + " left");
    const warning = seconds <= 60 ? 1 : seconds <= 300 ? 5 : 0;
    if (warning && current.warned !== warning) {
      current.warned = warning;
      say(part("warning"), warning === 1 ? "One minute left in this call." : "Five minutes left in this call.");
    }
    current.timer = setTimeout(tick, Math.min(ms, 1000));
  };
  current.timer = setTimeout(tick, 0);
}

function applyRoom(current, room) {
  if (session !== current) return;
  current.room = room;
  // Fetch only the network configuration on admission. No peer, permission
  // prompt or media capture until this person chooses Enable microphone.
  if (room.state === "active" && !current.ice && !current.media) {
    current.ice = member(current, "ice", undefined, "GET").catch(() => null);
  }
  setDeadline(current, room);
  const other = current.role === "host" ? "guest" : "host";
  const sharer = room.sharer ? room.sharer === current.participantId ? current.role : other : null;
  if (current.sharer !== sharer) {
    current.sharer = sharer;
    if (sharer && part("error").textContent === shareCanceled) say(part("error"), "");
    current.media?.setActiveSharer(sharer);
  }
  render(current);
}

function mediaError(current, error) {
  if (session !== current || current.ended) return;
  if (error.name === "NotAllowedError" && part("audio").srcObject && part("audio").paused) {
    button("play").hidden = false;
    render(current);
    return;
  }
  say(part("error"), "Call audio had a connection problem. Trying to reconnect…");
  current.needsRestart = true;
}

async function enableMic(current) {
  if (current.micPending) return;
  current.micPending = true;
  say(part("error"), "");
  render(current);
  try {
    if (!navigator.mediaDevices?.getUserMedia || !window.RTCPeerConnection) {
      throw new DOMException("", "NotSupportedError");
    }
    if (!current.media) {
      const cached = await current.ice;
      current.ice = null;
      const { iceServers, expiresAt } = cached && (!cached.expiresAt || cached.expiresAt - Date.now() > 60000)
        ? cached : await member(current, "ice", undefined, "GET");
      current.iceExpiresAt = expiresAt;
      if (session !== current || current.ended) return;
      current.media = createCallMedia({
        role: current.role, iceServers, clocks: current.clocks,
        remoteAudio: part("audio"), remoteDisplay: part("screen"),
        remoteCamera: part("remote-camera"), localCamera: part("local-camera"),
        localDisplay: part("local-screen"), onChat: message => showChat(current, message, false),
        sendSignal: signal => member(current, "signals", signal),
        claimShare: () => shareLock(current, "claim"),
        releaseShare: () => shareLock(current, "release"),
        onState: state => {
          if (state.connectionState === "connected" && !current.wasConnected) {
            current.wasConnected = true;
            current.watch?.abort();
          }
          if (state.cameraOn) current.skipCameraPrompt = true;
          current.mediaState = state;
          if (state.connectionState === "failed") current.needsRestart = true;
          render(current);
        },
        onError: error => mediaError(current, error),
      });
      current.media.setActiveSharer(current.sharer);
    }
    await current.media.start();
    if (session !== current || current.ended) return;
    current.micReady = true;
    current.watch?.abort();
    if (current.resetPeer && current.role === "guest") current.needsRestart = true;
    current.resetPeer = false;
  } catch (error) {
    if (session !== current || current.ended) return;
    const message = {
      NotAllowedError: "Allow microphone access in your browser’s site settings, then choose Enable microphone again.",
      NotFoundError: "No microphone was found. Connect one, then try again.",
      NotReadableError: "Your microphone is unavailable. Check whether another app is using it, then try again.",
      NotSupportedError: "Microphone access is unavailable in this browser. Open this site in a browser that supports calls.",
    }[error.name];
    say(part("error"), message ?? "Couldn’t start audio. Check your connection and try again.");
  } finally {
    current.micPending = false;
    render(current);
  }
}

async function shareLock(current, action) {
  if (session !== current || current.ended) throw new Error("Call ended");
  try {
    const room = await member(current, `room/share/${action}`);
    current.releasePending = false;
    current.watch?.abort();
    applyRoom(current, { ...current.room, sharer: room.sharer });
  } catch (error) {
    if (!error.status || error.status >= 500) current.releasePending = true;
    throw error;
  }
}

function sharerNotice(current) {
  return current.sharer ? "" : shareCanceled;
}

async function toggleShare(current) {
  current.sharePending = current.mediaState.sharing ? "stop" : "start";
  say(part("error"), "");
  try {
    const result = current.mediaState.sharing ? current.media.stopShare() : current.media.startShare();
    render(current);
    await result;
  } catch (error) {
    if (session !== current || current.ended) return;
    say(part("error"), error.status === 409 ? "The other person is already sharing."
      : error.name === "NotAllowedError" || error.name === "AbortError"
        ? sharerNotice(current)
        : error.name === "NotSupportedError" ? "Screen sharing is unavailable in this browser."
          : "Couldn’t update screen sharing. Try again.");
  } finally {
    current.sharePending = false;
    render(current);
  }
}

function resetMedia(current) {
  if (current.sharer === current.role) current.releasePending = true;
  current.media?.close();
  current.media = null;
  current.mediaState = {};
  current.micReady = false;
  current.needsRestart = false;
  current.resetPeer = true;
  current.wasConnected = false;
  button("play").hidden = true;
  render(current);
}

async function poll(current) {
  while (session === current && !current.ended) {
    try {
      if (current.releasePending && !current.sharePending) {
        await shareLock(current, "release");
      }
      // While awaiting microphone consent, watch for room changes without
      // acknowledging the offer. Replay from the last processed cursor on start.
      const after = current.micReady ? current.cursor : current.seen ?? current.cursor;
      const revision = current.revision == null ? "" : `&rev=${current.revision}`;
      const watch = current.watch = new AbortController();
      let packet;
      try {
        packet = await member(current, `signals?after=${after}&watch=1${revision}`, undefined, "GET", watch);
      } catch (error) {
        if (watch.signal.aborted) continue;
        throw error;
      } finally {
        current.watch = null;
      }
      if (watch.signal.aborted) continue;
      current.revision = packet.revision;
      current.seen = packet.cursor;
      if (session !== current || current.ended) return;
      const previous = current.room;
      const recovered = current.reconnecting;
      current.reconnecting = false;
      applyRoom(current, packet.room);
      if (packet.room.state === "closed" || (previous.state === "active" && packet.room.state !== "active")) {
        end(current, "The other person left the call.");
        return;
      }
      if (packet.reset) {
        current.cursor = packet.cursor;
        resetMedia(current);
        say(part("error"), "The connection changed. Enable your microphone to reconnect.");
      } else if (current.micReady) {
        for (const signal of packet.signals) {
          try {
            await current.media.handleSignal(signal);
          } catch (error) {
            mediaError(current, error);
          }
          current.cursor = signal.id;
        }
        current.cursor = packet.cursor;
        const state = current.mediaState.connectionState;
        if (state === "disconnected") current.disconnectedAt ??= Date.now();
        else current.disconnectedAt = undefined;
        const needsIce = recovered && ["failed", "disconnected"].includes(state) ||
          Date.now() - current.disconnectedAt > 4000 || current.needsRestart;
        if (needsIce && Date.now() - (current.lastRestart ?? 0) > 5000) {
          current.lastRestart = Date.now();
          current.needsRestart = false;
          if (current.iceExpiresAt && current.iceExpiresAt - Date.now() < 60000) {
            const { iceServers, expiresAt } = await member(current, "ice", undefined, "GET");
            if (session !== current || current.ended) return;
            current.media.setIceServers(iceServers);
            current.iceExpiresAt = expiresAt;
          }
          await current.media.restartIce();
        }
      }
      render(current);
    } catch (error) {
      if (session !== current || current.ended) return;
      if (error.status === 401 || error.status === 410) {
        if (current.deadline - performance.now() < 1500) return end(current, timeUp);
        end(current, current.role === "guest" && current.room.state !== "active"
          ? "The request was declined or expired. Ask for a new code to try again."
          : "This call has ended.");
        return;
      }
      current.reconnecting = true;
      render(current);
    }
    if (current.reconnecting) await delay(1200);
    else if (current.revision == null) await delay(750); // Older self-hosted server.
  }
}

function notifyLeave(current) {
  void request("room/leave", { token: current.token, method: "POST", keepalive: true }).catch(() => {});
}

function end(current, message) {
  if (current.ended) return;
  current.ended = true;
  clearTimeout(current.timer);
  current.abort.abort();
  current.media?.close();
  if (!message) {
    session = undefined;
    returnHome(current.trigger);
    return;
  }
  notifyLeave(current);
  mount();
  say(root.querySelector("h1"), "Call ended");
  say(part("status"), message);
  say(button("leave"), "Back to home");
  button("leave").onclick = () => {
    session = undefined;
    returnHome(current.trigger);
  };
}

function showChat(current, message, own) {
  if (session !== current || current.ended) return;
  const item = document.createElement("p");
  const label = document.createElement("strong");
  label.textContent = own ? "You" : "Other caller";
  item.append(label);
  if (message?.type === "text" && typeof message.body === "string" && message.body.length <= 2000) {
    item.append(document.createTextNode(message.body));
  } else if (message?.type === "image" && typeof message.body === "string" &&
      /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(message.body)) {
    const image = document.createElement("img");
    image.src = message.body;
    image.alt = own ? "Picture you shared" : "Picture from the other caller";
    item.append(image);
  } else return;
  const log = part("messages");
  if (log.children.length >= 50) log.firstElementChild.remove();
  log.append(item);
  revealChat(root, item, own);
}

function bindChat(current) {
  const input = root.querySelector("#call-message");
  function send(message) {
    try {
      if (!current.media) throw new Error();
      current.media.sendChat(message);
      showChat(current, message, true);
      say(part("chat-status"), "");
      return true;
    } catch {
      say(part("chat-status"), "Couldn’t send. Check your connection and try again.");
      return false;
    }
  }
  current.snapshots = bindChatTools({ root, send, signal: current.abort.signal });
  function sendPicture(file) {
    if (!file) return;
    if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type) || file.size > 1_000_000) {
      say(part("chat-status"), "Choose a PNG, JPEG, WebP or GIF picture under 1 MB.");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (session === current && !current.ended) send({ type: "image", body: reader.result });
    };
    reader.onerror = () => {
      if (session === current && !current.ended) say(part("chat-status"), "Couldn’t open that picture.");
    };
    reader.readAsDataURL(file);
  }
  button("chat").onclick = () => {
    const chat = part("chat");
    chat.hidden = !chat.hidden;
    button("chat").setAttribute("aria-expanded", String(!chat.hidden));
    say(button("chat"), "Chat");
    if (!chat.hidden) input.focus();
  };
  button("close-chat").onclick = () => { button("chat").click(); button("chat").focus(); };
  input.onkeydown = event => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing && matchMedia("(pointer:fine)").matches) {
      event.preventDefault();
      part("chat-form").requestSubmit();
    }
  };
  part("chat-form").onsubmit = event => {
    event.preventDefault();
    const body = input.value.trim();
    if (body && send({ type: "text", body })) input.value = "";
  };
  input.onpaste = event => {
    const file = [...event.clipboardData.files].find(item => item.type.startsWith("image/"));
    if (!file) return;
    event.preventDefault();
    sendPicture(file);
  };
  const filePicker = part("chat-file");
  button("picture").onclick = () => filePicker.click();
  filePicker.onchange = () => {
    sendPicture(filePicker.files[0]);
    filePicker.value = "";
  };
}

function bindFullscreen() {
  const panel = root.querySelector(".call-panel");
  const update = () => {
    const label = document.fullscreenElement === panel ? "Exit full screen" : "Full screen";
    say(button("fullscreen"), label);
  };
  panel.onfullscreenchange = update;
  button("fullscreen").onclick = async () => {
    try {
      if (document.fullscreenElement === panel) await document.exitFullscreen();
      else await panel.requestFullscreen();
    } catch {
      if (panel.isConnected) say(part("error"), "Full screen isn’t available right now.");
    }
  };
}

function bindControls(current) {
  current.clocks = attachClocks({
    local: part("local-clock"), remote: part("remote-clock"),
    select: part("time-zone"), signal: current.abort.signal,
  });
  bindChat(current);
  bindFullscreen();
  button("leave").onclick = () => {
    notifyLeave(current);
    end(current);
  };
  button("mic").onclick = () => void enableMic(current);
  button("audio-only").onclick = () => {
    current.skipCameraPrompt = true;
    say(part("error"), "");
    render(current);
    button("camera").focus({ preventScroll: true });
  };
  button("mute").onclick = () => current.media.setMuted(!current.mediaState.muted);
  button("camera").onclick = async () => {
    say(part("error"), "");
    try {
      await current.media.setCamera(!current.mediaState.cameraOn);
    } catch (error) {
      if (session !== current || current.ended) return;
      say(part("error"), error.name === "NotAllowedError"
        ? "Camera access was blocked. Check your browser’s camera permissions and try again."
        : "Couldn’t use the camera. Check that it’s available and try again.");
      render(current);
    }
  };
  button("share").onclick = () => void toggleShare(current);
  button("play").onclick = async () => {
    try {
      await part("audio").play();
      if (session === current && !current.ended) {
        button("play").hidden = true;
        render(current);
        button("mute").focus();
      }
    } catch {
      if (session === current && !current.ended) say(part("error"), "Couldn’t play call audio. Try again.");
    }
  };
  for (const action of ["approve", "deny", "reissue"]) {
    button(action).onclick = async () => {
      if (current.busy) return;
      const pending = current.room.participants.find(person => person.status === "pending");
      if (action !== "reissue" && !pending) return;
      // A watch can confirm admission before this POST returns. Never
      // replace a more recent active room with its older approval result.
      const alreadyAdmitted = () => action === "approve" && current.room.state === "active";
      current.busy = action;
      say(part("error"), "");
      render(current);
      try {
        const result = await member(current, `room/${action}`,
          pending ? { participantId: pending.participantId } : undefined);
        if (session !== current || current.ended || alreadyAdmitted()) return;
        current.watch?.abort();
        if (action === "reissue") {
          current.code = result.code;
          current.room.codeExpiresAt = result.codeExpiresAt;
        } else {
          applyRoom(current, result);
          if (action === "deny") {
            say(part("error"), "Request declined. Get a new code to invite someone else.");
            window.scrollTo({ top: 0, behavior: "instant" });
            root.querySelector("h1").focus({ preventScroll: true });
          }
        }
      } catch {
        if (session === current && !current.ended && !alreadyAdmitted()) {
          say(part("error"), "Couldn’t update the call. Check your connection and try again.");
        }
      } finally {
        current.busy = false;
        render(current);
      }
    };
  }
}

window.addEventListener("pagehide", () => {
  if (session && !session.ended) {
    notifyLeave(session);
    end(session);
  }
});
