// Leave calls, credentials, messages and assets alone. Only handle an offline launch.
self.addEventListener("fetch", event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.mode !== "navigate" || request.method !== "GET" ||
      url.origin !== self.location.origin || url.pathname !== "/") return;
  event.respondWith(fetch(request).catch(() => new Response(
    `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>HeyMom.me</title><body style="background:#fff8f2;color:#342441;font:20px system-ui;padding:8vw">
    <h1>Hey, Mom!</h1><p>Connect to Wi-Fi or mobile data to start or join a video call.</p>
    <a style="color:#bd2456" href="/">Try again</a></body></html>`,
    {headers: {"Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store"}}
  )));
});
