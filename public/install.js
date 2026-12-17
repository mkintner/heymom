const install = document.querySelector("#install");
const guide = document.querySelector("#install-guide");
const nativeInstall = document.querySelector("#native-install");
const standalone = matchMedia("(display-mode: standalone)");
const apple = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const android = /Android/i.test(navigator.userAgent);
let promptEvent;

function updateVisibility() {
  install.hidden = Boolean(standalone.matches || navigator.standalone);
  if (install.hidden) guide.close();
}

updateVisibility();
standalone.addEventListener("change", updateVisibility);
document.querySelector("#iphone-guide").hidden = !apple;
document.querySelector("#android-guide").hidden = !android;
if (!apple && !android) {
  document.querySelector("#phone-transfer").hidden = false;
  document.querySelector("#install-host").textContent = location.host;
  // This QR encodes only the public homepage, never a call code or a self-hosted address.
  if (location.origin === "https://heymom.me") {
    const qr = document.querySelector("#phone-qr");
    qr.src = "/assets/icons/install-qr.png";
    qr.hidden = document.querySelector("#scan-tip").hidden = false;
  }
}

install.addEventListener("click", () => guide.showModal());
window.addEventListener("beforeinstallprompt", event => {
  if (!android) return;
  event.preventDefault();
  promptEvent = event;
  nativeInstall.hidden = false;
});
nativeInstall.addEventListener("click", async () => {
  const event = promptEvent;
  if (!event) return;
  promptEvent = null;
  nativeInstall.hidden = true;
  try {
    await event.prompt();
    if ((await event.userChoice).outcome === "accepted") guide.close();
  } catch {
    // The menu instructions stay available if the browser withdraws its prompt.
  }
});
window.addEventListener("appinstalled", () => {
  guide.close();
  install.hidden = true;
  promptEvent = null;
});

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => {
    // Calls and manual installation still work when workers are blocked.
  });
}
