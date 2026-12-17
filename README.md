# HeyMom.me

[Start a free call](https://heymom.me/) or run your own copy. Two people can talk, turn on their cameras and take turns sharing a screen. One person starts the call, the other enters the six-digit code, and the first person approves the connection. Both people must use the same website.

## How to call Mom

1. **Son or daughter:** Click **Start a call** and read the six numbers to Mom over the phone.
2. **Mom:** Open [HeyMom.me](https://heymom.me/) on your phone or computer, enter the six numbers and click **Join call**. Your son or daughter clicks **Connect**.
3. **Both of you:** Click **Enable microphone**, then **Allow** if asked. For video, click **Turn camera on** and allow the camera.

## Install on a phone or computer

Open your HeyMom website and choose **Install** at the top right. Confirm if prompted or follow the instructions below How it works. This optional web app needs an internet connection.

- **iPhone or iPad** — In Safari, tap Share (sometimes under the three dots), then Add to Home Screen. Enable Open as Web App if shown and tap Add.
- **Android** — In Chrome, tap Install HeyMom when offered, or use the three-dot menu and choose Add to Home screen or Install and create shortcut, then Install.

- **Computer** — In Chrome, click the install icon at the right of the address bar and confirm. In Safari on a Mac, choose File, Add to Dock, then Add.

Look for the heart with a white phone. Keep the call open while talking. To show your own screen, use a computer. You can watch a computer’s shared screen on a phone.

## Self-host

Use a **fresh Linux VPS** with its own public IPv4 address. The software is free. Your provider charges for the server and domain.

1. **Get a server.** I may earn a commission if you buy hosting through [my Hostinger link](https://www.hostinger.com?REFERRALCODE=CNERDAI). On Hostinger, choose the [Ubuntu Docker VPS template](https://www.hostinger.com/support/8306612-how-to-use-the-docker-vps-template-at-hostinger/). Any equivalent VPS with Docker Engine, Docker Compose v2 or newer, Git, curl, OpenSSL and iproute2 works.
2. **Point a name at it.** Create one DNS A record such as `call.example.org` pointing directly to the VPS IPv4 address. Disable proxying and omit AAAA records for this hostname. Allow TCP 80 and 443 for the website, TCP and UDP 3478 and UDP 55000–55063 for the call relay in both your provider and server firewalls. Keep SSH access.
3. **Open the VPS terminal as root.** Replace `call.example.org` with your hostname, then run this once from your home directory.

```sh
git clone --depth 1 --branch v0.3.3 https://github.com/mkintner/heymom.git && cd heymom && bash self-host/install.sh call.example.org
```

The [installer](self-host/install.sh) checks DNS and ports, generates a private relay secret, builds the app and starts Caddy for automatic HTTPS and Coturn for calls between networks. It does not change DNS or firewalls. The Docker network needs 172.29.81.0/28 free.

**Try it.** Open your new HTTPS address on two computers on different networks. Start a call, join, connect and enable each microphone. Try video and share a screen in both directions. The installer's health check verifies the website and relay listener. A real call verifies network reachability.

**Troubleshooting.** From `~/heymom/self-host`, run `docker compose ps` and `docker compose logs --tail=50`. If HTTPS fails, check DNS and ports 80 and 443. If calls fail across networks, check the relay ports. After fixing the problem, run `docker compose up -d --build --wait`. Keep `.env`, `private/`, logs and certificate storage private. Never post their contents.

**Stop or restart.** From the same directory run `docker compose down` to stop or `docker compose up -d --wait` to restart. This keeps certificates and configuration. Restarting interrupts active calls. For an update, back up configuration securely, fetch the desired release tag, review its instructions and rebuild. To roll back, check out the previous tag and rebuild.

## Local development

With Node.js 22, run `PUBLIC_ORIGIN=http://localhost:8080 node server.mjs`. Open http://localhost:8080 in two browser sessions. Run `node --test test/*.test.mjs` for the server tests. Browser tests require Chrome and `npm ci --prefix tests/media` before running `node --test qa/privacy/ui.test.mjs`.

The root Compose file is for administrators supplying their own HTTPS proxy and relay. Use the installer above for a complete setup.

## License

The [Apache 2.0 license](LICENSE) covers code. See the [artwork and font notice](public/assets/ARTWORK-NOTICE.md) for separate terms.
