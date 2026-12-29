// The caller owns signaling delivery, room membership, and the share lock.
// Feed signals in cursor order and call start() once the room is approved.
export function createCallMedia({
  role, iceServers, sendSignal, remoteAudio, remoteDisplay, remoteCamera, localCamera, localDisplay, claimShare, releaseShare,
  clocks, onChat = () => {}, onState = () => {}, onError = () => {},
}) {
  const peer = new RTCPeerConnection({ iceServers });
  const host = role === 'host';
  const pendingCandidates = [];
  let microphone;
  let microphoneSender;
  let screenSender;
  let cameraSender;
  let camera;
  let cameraControl;
  let remoteCameraOn = false;
  let incomingChat = "";
  let cameraPending = false;
  let display;
  let activeSharer = null;
  let shareAttempt;
  let releasingShare;
  let localCandidates;
  let operation = Promise.resolve();
  let starting;
  let muted = false;
  let closed = false;

  function publish() {
    onState({
      connectionState: peer.connectionState,
      muted,
      cameraOn: Boolean(camera),
      cameraPending,
      remoteCameraOn,
      chatReady: cameraControl?.readyState === "open",
      sharing: Boolean(display),
      activeSharer,
    });
  }

  function enqueue(work) {
    const result = operation.then(() => {
      if (!closed) return work();
    });
    operation = result.catch(() => {});
    return result;
  }

  function attach(element, track) {
    if (!element) return;
    element.srcObject = new MediaStream([track]);
    element.play().catch((error) => {
      if (!closed && element.srcObject?.getTracks().includes(track) &&
          error.name !== 'AbortError') onError(error);
    });
  }

  function sendCameraState() {
    if (cameraControl?.readyState === 'open') cameraControl.send(camera ? 'on' : 'off');
  }

  function setupCameraControl(channel) {
    cameraControl = channel;
    channel.onopen = () => {
      if (closed) return;
      sendCameraState();
      publish();
      clocks?.connect(offset => {
        if (closed || channel.readyState !== 'open') return false;
        try {
          channel.send('clock:' + (offset ?? 'hide'));
          return true;
        } catch { return false; } // Retry on the next clock tick.
      });
    };
    channel.onmessage = ({ data }) => {
      if (closed || typeof data !== 'string') return;
      if (data.startsWith('clock:')) {
        if (data.length <= 10) clocks?.receive(data.slice(6));
        return;
      }
      if (data.startsWith('chat:') || data.startsWith('end:')) {
        incomingChat += data.slice(data.indexOf(':') + 1);
        if (incomingChat.length > 1_400_000) {
          incomingChat = '';
          return;
        }
        if (data.startsWith('end:')) {
          try { onChat(JSON.parse(incomingChat)); } catch { /* Ignore malformed messages. */ }
          incomingChat = '';
        }
        return;
      }
      if (data !== 'on' && data !== 'off') return;
      remoteCameraOn = data === 'on';
      publish();
    };
    channel.onclose = () => {
      if (closed) return;
      remoteCameraOn = false;
      clocks?.disconnect();
      publish();
    };
  }

  function sendChat(message) {
    const payload = JSON.stringify(message);
    if (cameraControl?.readyState !== 'open' || payload.length > 1_400_000 ||
        cameraControl.bufferedAmount > 2_000_000) throw new Error('Chat is unavailable.');
    for (let offset = 0; offset < payload.length; offset += 12000) {
      const end = offset + 12000 >= payload.length;
      cameraControl.send((end ? 'end:' : 'chat:') + payload.slice(offset, offset + 12000));
    }
  }

  peer.ondatachannel = ({ channel }) => {
    if (!host && channel.label === 'camera-state' && !cameraControl) setupCameraControl(channel);
    else channel.close();
  };
  peer.ontrack = ({ track, transceiver }) => {
    const videos = peer.getTransceivers().filter((item) => item.receiver.track.kind === 'video');
    attach(track.kind === 'audio' ? remoteAudio
      : transceiver === videos[0] ? remoteDisplay : remoteCamera, track);
  };
  peer.onconnectionstatechange = publish;
  peer.onicecandidate = ({ candidate }) => {
    if (!candidate || closed) return;
    const signal = { type: 'candidate', data: candidate.toJSON() };
    if (localCandidates) localCandidates.push(signal);
    else Promise.resolve().then(() => !closed && sendSignal(signal)).catch(onError);
  };

  async function sendDescription(description) {
    const candidates = [];
    localCandidates = candidates;
    try {
      if (description) await peer.setLocalDescription(description);
      if (closed) return;
      const data = peer.localDescription.toJSON();
      await sendSignal({ type: data.type, data });
      // The description reached the server. Independent network candidates
      // can now travel together instead of costing one round trip per address.
      localCandidates = undefined;
      if (!closed) await Promise.all(candidates.map(candidate => sendSignal(candidate)));
    } finally {
      localCandidates = undefined;
    }
  }

  async function offer(iceRestart = false) {
    if (peer.signalingState !== 'stable') return;
    await sendDescription(await peer.createOffer({ iceRestart }));
  }

  function start() {
    if (closed) return Promise.reject(new DOMException('Call ended.', 'InvalidStateError'));
    if (starting) return starting;
    starting = (async () => {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      if (closed) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      [microphone] = stream.getAudioTracks();
      microphone.enabled = !muted;
      if (host) {
        if (microphoneSender) await microphoneSender.replaceTrack(microphone);
        else {
          microphoneSender = peer.addTransceiver(microphone, { direction: 'sendrecv' }).sender;
          screenSender = peer.addTransceiver('video', { direction: 'sendrecv' }).sender;
          cameraSender = peer.addTransceiver('video', { direction: 'sendrecv' }).sender;
          setupCameraControl(peer.createDataChannel('camera-state'));
        }
        await enqueue(() => peer.signalingState === 'have-local-offer' ? sendDescription() : offer());
      }
      publish();
    })().catch((error) => {
      microphone?.stop();
      microphone = undefined;
      starting = undefined;
      throw error;
    });
    return starting;
  }

  function handleSignal({ type, data }) {
    return enqueue(async () => {
      if (type === 'candidate') {
        if (peer.remoteDescription) await peer.addIceCandidate(data);
        else pendingCandidates.push(data);
        return;
      }
      if (type === 'restart' && host) {
        if (peer.signalingState === 'have-local-offer') await sendDescription();
        else await offer(true);
        return;
      }
      if ((type !== 'offer' || host) && (type !== 'answer' || !host)) return;
      if (type === 'answer' && peer.signalingState !== 'have-local-offer') return;
      if (!host) {
        if (!starting) throw new DOMException('Enable the microphone before handling an offer.', 'InvalidStateError');
        await starting;
        if (closed) return;
      }
      await peer.setRemoteDescription(data);
      for (const candidate of pendingCandidates.splice(0)) {
        await peer.addIceCandidate(candidate);
      }
      if (type === 'offer') {
        const transceivers = peer.getTransceivers();
        const audio = transceivers.find((item) => item.receiver.track.kind === 'audio');
        const [screen, cameraVideo] = transceivers.filter((item) => item.receiver.track.kind === 'video');
        screenSender = screen.sender;
        audio.direction = 'sendrecv';
        screen.direction = 'sendrecv';
        if (cameraVideo) {
          cameraVideo.direction = 'sendrecv';
          cameraSender = cameraVideo.sender;
        }
        await audio.sender.replaceTrack(microphone);
        await sendDescription(await peer.createAnswer());
        publish();
      }
    });
  }

  function setMuted(value) {
    muted = Boolean(value);
    if (microphone) microphone.enabled = !muted;
    publish();
  }

  function setActiveSharer(value) {
    activeSharer = value;
    publish();
  }

  async function stopShare() {
    if (shareAttempt) shareAttempt.cancelled = true;
    if (releasingShare) return releasingShare;
    if (!display) return;
    const track = display;
    display = undefined;
    track.stop();
    if (localDisplay) localDisplay.srcObject = null;
    publish();
    releasingShare = (async () => {
      try {
        if (!closed) await screenSender.replaceTrack(null);
      } finally {
        await releaseShare();
      }
    })().finally(() => { releasingShare = undefined; });
    return releasingShare;
  }

  async function startShare() {
    if (closed || !screenSender || peer.connectionState !== 'connected') {
      throw new DOMException('Connect the call before sharing.', 'InvalidStateError');
    }
    if (display || shareAttempt) return;
    if (!navigator.mediaDevices?.getDisplayMedia) {
      throw new DOMException('Screen sharing is unavailable in this browser.', 'NotSupportedError');
    }
    const attempt = { cancelled: false };
    shareAttempt = attempt;
    let track;
    let claimed = false;
    try {
      // Invoke capture within the click handler's transient user activation.
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      [track] = stream.getVideoTracks();
      for (const extra of stream.getTracks()) {
        if (extra !== track) extra.stop();
      }
      attempt.track = track;
      await releasingShare;
      if (closed || attempt.cancelled || track.readyState !== 'live') return;
      await claimShare();
      claimed = true;
      if (closed || attempt.cancelled || track.readyState !== 'live') return;
      await screenSender.replaceTrack(track);
      if (closed || attempt.cancelled || track.readyState !== 'live') {
        if (!closed) await screenSender.replaceTrack(null);
        return;
      }
      display = track;
      attach(localDisplay, track);
      track.addEventListener('ended', () => {
        if (display === track) stopShare().catch(onError);
      }, { once: true });
      publish();
    } finally {
      try {
        if (display !== track) {
          track?.stop();
          if (claimed) await releaseShare();
        }
      } finally {
        shareAttempt = undefined;
      }
    }
  }

  async function setCamera(enabled) {
    if (closed || cameraPending || enabled === Boolean(camera)) return;
    if (!cameraSender || (enabled && peer.connectionState !== 'connected')) {
      throw new DOMException('Connect the call before turning on the camera.', 'InvalidStateError');
    }
    cameraPending = true;
    publish();
    let track;
    try {
      if (!enabled) {
        camera.stop();
        camera = undefined;
        if (localCamera) localCamera.srcObject = null;
        sendCameraState();
        publish();
        await cameraSender.replaceTrack(null);
        return;
      }
      const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      [track] = stream.getVideoTracks();
      if (closed) return;
      if (!track || track.readyState !== 'live') throw new DOMException('Camera unavailable.', 'NotReadableError');
      await cameraSender.replaceTrack(track);
      if (closed) return;
      if (track.readyState !== 'live') {
        await cameraSender.replaceTrack(null);
        throw new DOMException('Camera unavailable.', 'NotReadableError');
      }
      camera = track;
      track.addEventListener('ended', () => {
        if (camera === track) setCamera(false).catch(onError);
      }, { once: true });
      attach(localCamera, track);
      sendCameraState();
    } finally {
      if (track && track !== camera) track.stop();
      cameraPending = false;
      if (!closed) publish();
    }
  }

  function restartIce() {
    return enqueue(async () => {
      if (host && peer.signalingState === 'have-local-offer') await sendDescription();
      else if (host) await offer(true);
      else await sendSignal({ type: 'restart', data: null });
    });
  }

  function setIceServers(servers) {
    if (!closed) peer.setConfiguration({ ...peer.getConfiguration(), iceServers: servers });
  }

  function close() {
    if (closed) return;
    closed = true;
    if (shareAttempt) {
      shareAttempt.cancelled = true;
      shareAttempt.track?.stop();
    }
    if (display) {
      display.stop();
      display = undefined;
      // Ending the room also clears the claim, including when the token is gone.
      Promise.resolve().then(releaseShare).catch(() => {});
    }
    microphone?.stop();
    camera?.stop();
    camera = undefined;
    remoteCameraOn = false;
    clocks?.disconnect();
    peer.ondatachannel = null;
    cameraControl?.close();
    peer.ontrack = null;
    peer.onicecandidate = null;
    peer.onconnectionstatechange = null;
    peer.close();
    pendingCandidates.length = 0;
    for (const element of [remoteAudio, remoteDisplay, localDisplay, remoteCamera, localCamera]) {
      if (element) element.srcObject = null;
    }
    publish();
  }

  return {
    start, handleSignal, setMuted, setCamera, sendChat, setActiveSharer, startShare, stopShare,
    restartIce, setIceServers, close,
  };
}
