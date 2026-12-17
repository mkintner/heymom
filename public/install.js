const install = document.querySelector("#install");
const nativeInstall = document.querySelector("#native-install");
const standalone = matchMedia("(display-mode: standalone)");
const apple = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const android = /Android/i.test(navigator.userAgent);
const device = apple ? "iphone" : android ? "android" : "computer";
const instructions = document.querySelector("#" + device + "-guide");
let promptEvent;
let installed = false;

function updateVisibility() {
  install.hidden = Boolean(installed || standalone.matches || navigator.standalone);
  nativeInstall.hidden = install.hidden || !promptEvent;
}

install.href = "#" + instructions.id;
instructions.querySelector("h3").after(nativeInstall);
updateVisibility();
standalone.addEventListener("change", updateVisibility);

// Never send a self-hosted visitor to the public site to install their app.
if (device === "computer" && location.origin === "https://heymom.me") {
  document.querySelector("#phone-qr").src = "/assets/icons/install-qr.png";
  document.querySelector("#phone-transfer").hidden = false;
}

window.addEventListener("beforeinstallprompt", event => {
  event.preventDefault();
  promptEvent = event;
  updateVisibility();
});

async function requestInstall(event) {
  if (!promptEvent) return; // The header link leads to the right steps.
  event.preventDefault();
  const prompt = promptEvent;
  promptEvent = null;
  updateVisibility();
  try {
    await prompt.prompt();
    if ((await prompt.userChoice).outcome === "accepted") return;
  } catch {
    // A browser can withdraw its one-time prompt.
  }
  instructions.focus();
  instructions.scrollIntoView({ block: "start" });
}

install.addEventListener("click", requestInstall);
nativeInstall.addEventListener("click", requestInstall);
window.addEventListener("appinstalled", () => {
  installed = true;
  promptEvent = null;
  updateVisibility();
});

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => {
    // Calls and manual installation still work when workers are blocked.
  });
}
