// One real control per action. When a picture arrives, put the camera control
// back on the toolbar so the guide never sits on top of someone's face.
export const callEmblem = `
  <svg class="call-emblem" aria-hidden="true" viewBox="0 0 184 72" fill="none">
    <g stroke="currentColor" stroke-width="3" stroke-linecap="round">
      <path d="M8 37h43M133 37h43M32 20l20 8m80 0 20-8M32 54l20-8m80 0 20 8"/>
    </g>
    <g class="call-heart">
      <path fill="currentColor" d="M92 65C82 58 57 41 57 23a18 18 0 0 1 35-5 18 18 0 0 1 35 5c0 18-25 35-35 42Z"/>
      <path fill="white" d="M78 21q1-4 7-3l4 9q0 2-5 5 4 8 11 11l4-5q1-1 10 3 2 6-4 9c-10 4-31-16-27-29"/>
    </g>
  </svg>`;

export const guideMarkup = `
  <div data-part="guide" class="guide" hidden>
    ${callEmblem}
    <div class="guide-copy" role="status" aria-atomic="true">
      <h2 data-part="guide-title"></h2>
      <p data-part="guide-tip"></p>
    </div>
    <div class="guide-actions" data-part="guide-actions">
      <button type="button" data-action="mic" hidden>Enable microphone</button>
    </div>
    <button type="button" data-action="audio-only" hidden>Stay on audio</button>
  </div>`;

function stepFor(current, playBlocked) {
  const { mediaState: media, micReady, micPending, reconnecting, role, sharer } = current;
  if (current.room.state !== 'active') {
    if (role === 'host' && !current.busy && !reconnecting) {
      if (current.room.participants.some(p => p.status === 'pending')) return { action: 'approve' };
    }
    return {};
  }
  const visibleVideo = media.cameraOn || media.remoteCameraOn || sharer;
  if (reconnecting || ['failed', 'disconnected'].includes(media.connectionState)) {
    return visibleVideo ? {} : { title: 'Reconnecting…', tip: 'Stay here. We’re trying again.', waiting: true };
  }
  if (!micReady) {
    if (micPending) return { title: 'Turning on your microphone…', tip: 'If your browser asks, choose Allow.', waiting: true };
    return { action: 'mic', title: 'Let’s talk!', tip: 'Choose Enable microphone, then Allow if asked.' };
  }
  if (media.connectionState !== 'connected') {
    return { title: 'Connecting you…', tip: 'We’ll connect you as soon as both microphones are on.', waiting: true };
  }
  if (playBlocked) return { action: 'play' };
  if (media.muted) return { action: 'mute' };
  if (current.sharePending || sharer || media.cameraOn || current.skipCameraPrompt) return {};
  if (media.cameraPending) return visibleVideo ? {} :
    { title: 'Turning on your camera…', tip: 'If your browser asks, choose Allow.', waiting: true };
  if (media.remoteCameraOn) return { action: 'camera' };
  return { action: 'camera', title: 'You’re connected!', tip: 'You can talk now. Want to see each other?' };
}

export function updateGuide(current, part, button, say) {
  const guide = part('guide');
  const step = stepFor(current, !button('play').hidden);
  const next = step.action && button(step.action);
  const error = part('error');
  const retry = step.title && next && /microphone|camera/i.test(error.textContent);
  if (retry && error.parentElement !== guide) part('guide-actions').before(error);
  if (!retry && error.parentElement === guide) part('workspace').before(error);
  const camera = button('camera');
  const toolbar = button('mute').parentElement;
  const slot = step.title && step.action === 'camera' ? part('guide-actions') : toolbar;
  const focused = document.activeElement === camera;
  if (camera.parentElement !== slot) slot.prepend(camera);
  guide.hidden = !step.title;
  guide.classList.toggle('waiting', Boolean(step.waiting));
  say(part('guide-title'), retry ? (next === camera ? 'Your camera is off' : 'Your microphone is off') : step.title || '');
  say(part('guide-tip'), retry ? '' : step.tip || '');
  button('audio-only').hidden = slot === toolbar;
  if (focused && !camera.hidden && !camera.disabled && document.activeElement !== camera) camera.focus({preventScroll:true});
  if (next && !next.classList.contains('guided') && !next.disabled && !next.hidden && document.activeElement === document.body) {
    next.focus({ preventScroll: true });
  }
  for (const action of ['approve', 'mic', 'camera', 'mute', 'play']) {
    const control = button(action);
    control.classList.toggle('guided', control === next && !control.disabled && !control.hidden);
  }
}
