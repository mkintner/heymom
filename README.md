<h1 align="center">HeyMom.me</h1>
<p align="center">Talk face to face and share a screen. Free for two people, with no account or download.</p>

[![HeyMom.me homepage with Start a call and the six-digit Join call box](docs/images/heymom.jpg)](https://heymom.me/)

<p align="center">
  <a href="https://heymom.me/"><img src="docs/images/start-call.svg" width="308" alt="Start Your Own Call"></a>
</p>
<p align="center"><a href="#how-to-call-mom">Make a call</a> · <a href="#install-on-a-phone-or-computer">Install the app</a> · <a href="#run-your-own-copy-on-hostinger">Host your own copy</a></p>

## How to call Mom

1. **Son or daughter** — Open [HeyMom.me](https://heymom.me/), choose **Start a call** and read the six digits to Mom over the phone.
2. **Mom** — Open the same website, type all six digits and choose **Join call**. Keep any zero at the beginning.
3. **Son or daughter** — Confirm Mom just asked to join, then choose **Connect**.
4. **Both of you** — Choose **Enable microphone**, then **Allow**. To see each other, choose **Turn camera on** and allow camera access.

**Unknown caller?** Choose **Decline**, then **Get a new code**. Call the person back using a number you already know. If you already connected, choose **End call**. Never share your screen, passwords or bank details with an unexpected caller.

## Install on a phone or computer

Open your HeyMom website and choose **Install** at the top right. Confirm if prompted or follow the instructions below How it works. This optional web app needs an internet connection.

- **iPhone or iPad** — In Safari, tap Share (sometimes under the three dots), then Add to Home Screen. Enable Open as Web App if shown and tap Add.
- **Android** — In Chrome, tap Install HeyMom when offered, or use the three-dot menu and choose Add to Home screen or Install and create shortcut, then Install.
- **Computer** — In Chrome, click the install icon at the right of the address bar and confirm. In Safari on a Mac, choose File, Add to Dock, then Add.

Look for the heart with a white phone. Keep the call open while talking. To show your own screen, use a computer. You can watch a computer’s shared screen on a phone.

## Run your own copy on Hostinger

Only do this if you want your own web address. Anyone can [use HeyMom.me for free](https://heymom.me/). Hosting and a domain cost extra. **I may earn a commission if you purchase hosting through [my Hostinger link](https://www.hostinger.com?REFERRALCODE=CNERDAI).**

### 1. Choose a server

Create a **fresh VPS** with the [Ubuntu Docker template](https://www.hostinger.com/support/8306612-how-to-use-the-docker-vps-template-at-hostinger/). In Hostinger, open **VPS → Manage → Overview** and copy the public IPv4 address. Use a dedicated server so existing websites stay untouched.

### 2. Give it a web address

For example, if you own `example.org` and want `call.example.org`, [open your domain’s DNS settings](https://www.hostinger.com/support/1583227-how-to-point-a-domain-to-your-vps-at-hostinger/) and add this record.

| Type | Name | Points to | TTL |
| --- | --- | --- | --- |
| A | `call` | Your VPS IPv4 address | Default |

Use one direct A record for this name. Turn off proxying and leave out AAAA records for **this subdomain only**. Leave your main website and email records alone. DNS changes can take up to 24 hours.

### 3. Allow calls through the firewall

Keep your SSH access rule. If you use a [Hostinger firewall](https://www.hostinger.com/support/4805502-how-to-set-up-a-firewall-at-vps/) or a firewall on the server, allow these incoming connections in each one.

| Purpose | Protocol | Ports |
| --- | --- | --- |
| Website and HTTPS certificate | TCP | 80, 443 |
| Connect callers on different networks | TCP and UDP | 3478 |
| Carry the call when a direct connection fails | UDP | 55000–55063 |

### 4. Paste this once

In **VPS → Manage → Overview**, open [Web Console](https://www.hostinger.com/support/how-to-use-the-web-console-in-hostinger/) as root. Copy the whole command below. When it asks, enter your own web address, such as `call.example.org`, without `https://` or a slash.

```bash
bash -ec '
  cd "$HOME"
  read -rp "Your call website (example: call.example.org): " domain
  if ! command -v git >/dev/null; then apt-get update && apt-get install -y git; fi
  git -c advice.detachedHead=false clone --depth 1 --branch v0.3.3 https://github.com/mkintner/heymom.git heymom
  cd heymom
  bash self-host/install.sh "$domain"
'
```

The [installer](self-host/install.sh) checks the address and ports, creates a private relay key, builds HeyMom and starts HTTPS and the call relay. It leaves DNS and firewall settings to you.

### 5. Try a call

Open the new HTTPS address on a computer using Wi-Fi and a phone using mobile data. **Use your new address on both devices.** Start a call, join with the code and connect. Check sound both ways, then try video and screen sharing. The installer checks the website and relay listener. This call tests whether the two networks can reach each other.

<details>
<summary>Setup help, restarts and other Linux servers</summary>

- **Address check failed** — Check the A record and wait for DNS to update. After the download, you can retry with `cd ~/heymom && bash self-host/install.sh call.example.org`. Replace `call.example.org` with your address.
- **Website or calls failed after setup** — From `~/heymom/self-host`, run `docker compose ps` and `docker compose logs --tail=50`. Check 80 and 443 for HTTPS or the relay ports for calls. After fixing the issue run `docker compose up -d --build --wait`. Keep `.env`, `private/`, certificates and logs confidential.
- **Stop or restart** — In the same folder, run `docker compose down` to stop or `docker compose up -d --wait` to restart. This interrupts calls and keeps your configuration and certificates.
- **Update or roll back** — Back up your configuration securely. Fetch the desired release tag, review its instructions, check it out and rebuild. To roll back, repeat with the previous tag.
- **Other Linux VPS** — Use a dedicated public IPv4 address, Docker Engine, Compose v2 or later, Git, Bash, curl, OpenSSL, getent and iproute2. Keep `172.29.81.0/28` free for Docker. Install Git beforehand if your system does not use apt.

</details>

## Hey! Show.Me

Made by [CNERD.ai](https://cnerd.ai/), the developers of [Hey! Show.Me](https://heyshow.me/). Want to help customers right on your own website? Explore live chat, video and screen sharing for your business.

[![Explore Hey! Show.Me live video support](docs/images/heyshow.jpg)](https://heyshow.me/)

## Local development

With Node.js 22, run `PUBLIC_ORIGIN=http://localhost:8080 node server.mjs`. Open http://localhost:8080 in two browser sessions. Run `node --test test/*.test.mjs` for the server tests. Browser tests require Chrome and `npm ci --prefix tests/media` before running `node --test qa/privacy/ui.test.mjs`.

The root Compose file is for administrators supplying their own HTTPS proxy and relay. Use the installer above for a complete setup.

## License

The [Apache 2.0 license](LICENSE) covers code. See the [artwork and font notice](public/assets/ARTWORK-NOTICE.md) for separate terms.
