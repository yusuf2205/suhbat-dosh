// A Cloudflare Worker for suhbat-dosh.uz: when the NAS or its internet is down, visitors see a calm page in Russian and Uzbek instead of
// Cloudflare's error 502/522. The page tries again by itself every 20 seconds and opens the site as soon as it is back.
// How to put it on: Cloudflare dashboard -> Workers & Pages -> Create -> Create Worker -> name it suhbat-maintenance -> Deploy -> Edit code ->
// replace everything with this file -> Deploy. Then the Worker's Settings -> Domains & Routes -> Add -> Route: suhbat-dosh.uz/ (just the main page, zone
// suhbat-dosh.uz). Only the main page is routed on purpose: the free plan allows 100 000 Worker requests a day and the messenger makes many more than that
// (every API call and file). People who open the site get the calm page; an app that is already open shows its own "no connection".
// WebSocket connections and API calls are passed through untouched; an API call that fails gets a short JSON answer, not a page.

const PAGE = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Suhbat-dosh</title>
<style>:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.5 system-ui,sans-serif;background:#f5f6f8;color:#1b1f24;padding:24px;box-sizing:border-box}
@media(prefers-color-scheme:dark){body{background:#14171a;color:#e8eaed}}
main{max-width:420px;text-align:center}h1{font-size:22px;margin:.4em 0}p{margin:.5em 0;opacity:.85}.dot{width:14px;height:14px;border-radius:50%;background:#f59e0b;margin:0 auto 12px;animation:p 1.4s infinite}
@keyframes p{50%{opacity:.3}}small{opacity:.6}</style></head><body><main>
<div class="dot"></div>
<h1>Мы скоро вернёмся</h1>
<p>Сервер временно недоступен. Мы уже знаем об этом и работаем над восстановлением. Ваши сообщения и файлы в безопасности.</p>
<h1>Tez orada qaytamiz</h1>
<p>Server vaqtincha mavjud emas. Biz bu haqda bilamiz va tiklash ustida ishlayapmiz. Xabarlaringiz va fayllaringiz xavfsiz.</p>
<small>Страница обновится сама · Sahifa o'zi yangilanadi</small>
</main><script>setTimeout(function r(){fetch('/healthz',{cache:'no-store'}).then(function(x){if(x.ok&&!x.headers.get('x-maintenance'))location.reload();else setTimeout(r,20000)}).catch(function(){setTimeout(r,20000)})},20000)</script></body></html>`;

const DOWN = new Set([502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 530]);

export default {
  async fetch(request) {
    if ((request.headers.get('upgrade') || '').toLowerCase() === 'websocket') return fetch(request);
    const url = new URL(request.url);
    const isApi = url.pathname.startsWith('/api/') || url.pathname === '/healthz' || url.pathname.startsWith('/ws');
    let res;
    try { res = await fetch(request); } catch { res = null; }
    if (res && !DOWN.has(res.status)) return res;
    if (isApi) {
      return new Response(JSON.stringify({ error: 'maintenance' }), { status: 503, headers: { 'content-type': 'application/json', 'retry-after': '30', 'x-maintenance': '1', 'cache-control': 'no-store' } });
    }
    return new Response(PAGE, { status: 503, headers: { 'content-type': 'text/html; charset=utf-8', 'retry-after': '30', 'x-maintenance': '1', 'cache-control': 'no-store' } });
  },
};
