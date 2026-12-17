// The existing chat channel carries the reviewed still, never the capture stream.
export function revealChat(root, item, own) {
  const chat = root.querySelector('[data-part="chat"]');
  const log = root.querySelector('[data-part="messages"]');
  item.dataset.sender = own ? "you" : "peer";
  if (!own && chat.hidden) {
    chat.hidden = false;
    root.querySelector('[data-action="chat"]').setAttribute("aria-expanded", "true");
    // On a narrow screen the conversation can be below the video. Keep keyboard
    // focus where the caller left it, even when the first message opens chat.
    chat.scrollIntoView({ block: "nearest" });
  }
  const showLatest = () => {
    if (item === log.lastElementChild) log.scrollTop = log.scrollHeight;
  };
  item.querySelector("img")?.addEventListener("load", showLatest, { once: true });
  showLatest();
}

function copyFrame(source, width, height) {
  if (!width || !height) throw new Error("No frame");
  const canvas = document.createElement("canvas");
  const scale = Math.min(1, 1920 / Math.max(width, height));
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const context = canvas.getContext("2d");
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

async function screenFrame(signal) {
  const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
  const video = document.createElement("video");
  const track = stream.getVideoTracks()[0];
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
  try {
    // The call may already have ended while the chooser was open.
    deadline.throwIfAborted();
    if (track?.readyState !== "live") throw new Error("No display");
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;
    await new Promise((resolve, reject) => {
      deadline.onabort = reject;
      track.onended = reject;
      video.onerror = reject;
      video.onloadeddata = resolve;
      video.play().catch(reject);
    });
    deadline.throwIfAborted();
    return copyFrame(video, video.videoWidth, video.videoHeight);
  } finally {
    for (const source of stream.getTracks()) source.stop();
    deadline.onabort = null;
    if (track) track.onended = null;
    video.onerror = video.onloadeddata = null;
    video.srcObject = null;
  }
}

async function screenshotFile(file) {
  if (!/^image\/(png|jpeg|webp|heic|heif)$/i.test(file.type) || file.size > 25_000_000) {
    throw new Error("Unsupported picture");
  }
  const image = new Image();
  const url = URL.createObjectURL(file);
  try {
    image.src = url;
    await image.decode();
    return copyFrame(image, image.naturalWidth, image.naturalHeight);
  } finally {
    URL.revokeObjectURL(url);
  }
}

function encode(canvas) {
  // Leave room for the data URL prefix and JSON inside the 1.4 MB chat limit.
  for (const quality of [0.92, 0.75, 0.5]) {
    const data = canvas.toDataURL("image/jpeg", quality);
    if (data.startsWith("data:image/jpeg;base64,") && data.length <= 1_333_333) return data;
  }
  throw new Error("Snapshot too large");
}

export function bindChatTools({ root, send, signal }) {
  const capture = document.createElement("button");
  capture.type = "button";
  capture.dataset.action = "snapshot";
  capture.textContent = "Snapshot";
  capture.disabled = true;
  const canCapture = typeof navigator.mediaDevices?.getDisplayMedia === "function";
  capture.title = canCapture ? "Choose a screen or window to capture" : "Choose a saved screenshot";
  root.querySelector('[data-action="picture"]').after(capture);
  const status = root.querySelector('[data-part="chat-status"]');
  const sharingHint = document.createElement("p");
  sharingHint.hidden = true;
  sharingHint.id = "snapshot-hint";
  sharingHint.textContent = "Stop sharing before taking a snapshot.";
  capture.setAttribute("aria-describedby", sharingHint.id);
  status.after(sharingHint);
  const picker = document.createElement("input");
  picker.type = "file";
  picker.accept = "image/png,image/jpeg,image/webp,image/heic,image/heif";
  picker.hidden = true;
  capture.after(picker);

  const review = document.createElement("dialog");
  review.className = "snapshot-review";
  review.setAttribute("aria-labelledby", "snapshot-title");
  review.innerHTML = `
    <h2 id="snapshot-title">Send this snapshot?</h2>
    <img alt="Snapshot preview">
    <p role="status"></p>
    <div class="snapshot-controls">
      <button type="button" data-action="cancel-snapshot" autofocus>Cancel</button>
      <button type="button" data-action="send-snapshot">Send snapshot</button>
    </div>`;
  root.querySelector(".call-panel").append(review);
  const preview = review.querySelector("img");
  const note = review.querySelector("p");
  const confirm = review.querySelector('[data-action="send-snapshot"]');
  let ready = false, busy = false;
  function update() {
    capture.disabled = !ready || busy || review.open;
    confirm.disabled = !ready;
  }
  function discard() {
    preview.removeAttribute("src");
    update();
  }
  review.onclose = () => {
    discard();
    if (!signal.aborted && document.activeElement === document.body) {
      capture.focus({ preventScroll: true });
    }
  };
  review.querySelector('[data-action="cancel-snapshot"]').onclick = () => review.close();
  confirm.onclick = () => {
    if (signal.aborted || !ready || !review.open) return;
    if (send({ type: "image", body: preview.src })) review.close();
    else note.textContent = "Couldn’t send. Check your connection and try again.";
  };
  signal.addEventListener("abort", () => {
    ready = false;
    review.close();
    discard();
    picker.value = "";
  }, { once: true });

  async function take(file) {
    if (signal.aborted || !ready || busy || review.open) return;
    busy = true;
    update();
    status.textContent = file ? "Opening screenshot…" : "Choose what to capture. You can review it first.";
    try {
      const canvas = file ? await screenshotFile(file) : await screenFrame(signal);
      if (signal.aborted) return;
      if (!ready) {
        status.textContent = "Chat disconnected. Nothing was sent.";
        return;
      }
      preview.src = encode(canvas);
      note.textContent = "Check for private details before sending.";
      status.textContent = "";
      review.showModal();
    } catch (error) {
      discard();
      if (signal.aborted) return;
      status.textContent = ["NotAllowedError", "AbortError"].includes(error.name)
        ? "Snapshot canceled. Nothing was sent."
        : "Couldn’t capture a snapshot. Try a smaller picture or use Add picture.";
    } finally {
      busy = false;
      update();
    }
  }
  capture.onclick = () => {
    if (canCapture) return take();
    status.textContent = "Choose a screenshot you saved on this device.";
    picker.click();
  };
  picker.onchange = () => {
    const file = picker.files[0];
    picker.value = "";
    if (file) void take(file);
  };
  picker.oncancel = () => { status.textContent = ""; };
  return {
    setReady(value, sharing) {
      // A shared tab or desktop could expose the preview before consent.
      sharingHint.hidden = !sharing;
      ready = Boolean(value) && !signal.aborted && !sharing;
      update();
    },
  };
}
