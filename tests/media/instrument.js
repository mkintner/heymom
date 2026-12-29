// Injected before any page script (Playwright addInitScript). Test-only; never shipped.
// Records every capture track and peer connection the app creates, so tests can assert
// media flow, path type (host vs relay) and that capture is released. Fault injection is
// driven by window.__heymomFaults, which the harness sets in a preceding init script.
(() => {
  if (window.__mediaProbe) return;
  const faults = window.__heymomFaults || {};
  const tracks = []; // { source: 'mic'|'screen'|'clone', track }
  const pcs = [];
  const sockets = [];

  const record = (stream, source) => {
    for (const track of stream.getTracks()) tracks.push({ source, track });
    return stream;
  };

  const md = navigator.mediaDevices;
  if (md) {
    const gum = md.getUserMedia.bind(md);
    md.getUserMedia = async (constraints) => {
      if (faults.denyMic) throw new DOMException('Permission denied', 'NotAllowedError');
      if (faults.noMic) throw new DOMException('Requested device not found', 'NotFoundError');
      if (constraints.video && faults.denyCamera) throw new DOMException('Permission denied', 'NotAllowedError');
      return record(await gum(constraints), constraints.video ? 'camera' : 'mic');
    };

    const gdm = md.getDisplayMedia ? md.getDisplayMedia.bind(md) : null;
    md.getDisplayMedia = async (constraints) => {
      // Chrome reports a dismissed or cancelled picker as NotAllowedError.
      if (faults.cancelPicker) throw new DOMException('Permission denied by user', 'NotAllowedError');
      if (faults.realDisplay && gdm) return record(await gdm(constraints), 'screen');
      // Deterministic stand-in for a captured screen: an animated canvas.
      const canvas = document.createElement('canvas');
      canvas.width = 640; canvas.height = 360;
      const ctx = canvas.getContext('2d');
      let n = 0;
      const timer = setInterval(() => {
        ctx.fillStyle = `hsl(${(n += 7) % 360} 60% 50%)`;
        ctx.fillRect(0, 0, 640, 360);
        ctx.fillStyle = '#fff';
        ctx.font = '48px sans-serif';
        ctx.fillText(`screen ${n}`, 40, 180);
      }, 50);
      const stream = canvas.captureStream(15);
      const [track] = stream.getVideoTracks();
      try { Object.defineProperty(track, 'label', { value: 'screen:0:0' }); } catch {}
      const stop = track.stop.bind(track);
      track.stop = () => { clearInterval(timer); stop(); };
      return record(stream, 'screen');
    };
  }

  const clone = MediaStreamTrack.prototype.clone;
  MediaStreamTrack.prototype.clone = function () {
    const copy = clone.call(this);
    tracks.push({ source: 'clone', track: copy });
    return copy;
  };

  const NativePC = window.RTCPeerConnection;
  if (NativePC) {
    function ProbedPC(config = {}, ...rest) {
      const cfg = { ...config };
      if (faults.iceServers) cfg.iceServers = faults.iceServers;
      if (faults.turnTransport && cfg.iceServers) {
        // Keep only TURN URLs for one browser-to-relay transport (udp or tcp).
        cfg.iceServers = cfg.iceServers.map((server) => ({
          ...server,
          urls: [].concat(server.urls).filter((u) => !/^turns?:/.test(u) || u.includes(`transport=${faults.turnTransport}`)),
        })).filter((server) => server.urls.length);
      }
      if (faults.forceRelay) cfg.iceTransportPolicy = 'relay';
      const pc = new NativePC(cfg, ...rest);
      const entry = { pc, created: Date.now(), states: [], iceRestarts: 0 };
      pc.addEventListener('connectionstatechange', () => entry.states.push(pc.connectionState));
      const createOffer = pc.createOffer.bind(pc);
      pc.createOffer = (opts, ...a) => {
        if (opts && opts.iceRestart) entry.iceRestarts++;
        return createOffer(opts, ...a);
      };
      const restartIce = pc.restartIce?.bind(pc);
      if (restartIce) pc.restartIce = () => { entry.iceRestarts++; return restartIce(); };
      pcs.push(entry);
      return pc;
    }
    ProbedPC.prototype = NativePC.prototype;
    Object.setPrototypeOf(ProbedPC, NativePC);
    window.RTCPeerConnection = ProbedPC;
  }

  const NativeWS = window.WebSocket;
  if (NativeWS) {
    class ProbedWS extends NativeWS {
      constructor(...args) { super(...args); sockets.push(this); }
    }
    window.WebSocket = ProbedWS;
  }

  const summarize = async (entry) => {
    const { pc } = entry;
    const out = {
      connectionState: pc.connectionState,
      iceConnectionState: pc.iceConnectionState,
      signalingState: pc.signalingState,
      states: entry.states.slice(),
      iceRestarts: entry.iceRestarts,
      audioIn: { bytes: 0, energy: 0, packetsLost: 0 },
      audioOut: { bytes: 0 },
      videoIn: { bytes: 0, frames: 0 },
      videoOut: { bytes: 0, frames: 0 },
      path: null,
    };
    if (pc.connectionState === 'closed') return out;
    const report = await pc.getStats();
    const byId = new Map();
    report.forEach((s) => byId.set(s.id, s));
    let pairId = null;
    report.forEach((s) => {
      if (s.type === 'transport' && s.selectedCandidatePairId) pairId = s.selectedCandidatePairId;
      if (s.type === 'inbound-rtp' && s.kind === 'audio') {
        out.audioIn.bytes += s.bytesReceived || 0;
        out.audioIn.energy += s.totalAudioEnergy || 0;
        out.audioIn.packetsLost += s.packetsLost || 0;
      }
      if (s.type === 'outbound-rtp' && s.kind === 'audio') out.audioOut.bytes += s.bytesSent || 0;
      if (s.type === 'inbound-rtp' && s.kind === 'video') {
        out.videoIn.bytes += s.bytesReceived || 0;
        out.videoIn.frames += s.framesDecoded || 0;
      }
      if (s.type === 'outbound-rtp' && s.kind === 'video') {
        out.videoOut.bytes += s.bytesSent || 0;
        out.videoOut.frames += s.framesEncoded || 0;
      }
    });
    const pair = pairId && byId.get(pairId);
    if (pair) {
      const local = byId.get(pair.localCandidateId);
      const remote = byId.get(pair.remoteCandidateId);
      out.path = {
        local: local?.candidateType,
        remote: remote?.candidateType,
        protocol: local?.protocol,
        relayProtocol: local?.relayProtocol,
      };
    }
    return out;
  };

  window.__mediaProbe = {
    faults,
    async snapshot() {
      return {
        tracks: tracks.map(({ source, track }) => ({
          source, kind: track.kind, readyState: track.readyState, enabled: track.enabled, label: track.label,
        })),
        pcs: await Promise.all(pcs.map(summarize)),
        sockets: sockets.map((ws) => ({ url: ws.url.replace(/[?#].*$/, ''), readyState: ws.readyState })),
      };
    },
    // Mimic the browser's own "Stop sharing" bar: the track ends without the app asking.
    nativeStop() {
      let n = 0;
      for (const { source, track } of tracks) {
        if (source === 'screen' && track.readyState === 'live') {
          track.stop();
          track.dispatchEvent(new Event('ended'));
          n++;
        }
      }
      return n;
    },
    // Abrupt signaling loss (as if the network dropped the socket).
    dropSignaling() {
      let n = 0;
      for (const ws of sockets) if (ws.readyState <= 1) { ws.close(4999, 'test-drop'); n++; }
      return n;
    },
  };
})();
