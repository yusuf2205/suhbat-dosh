// A Cloudflare Worker for suhbat-dosh.uz: when the NAS or its internet is down, visitors see a calm page in Russian and Uzbek instead of
// Cloudflare's error 502/522. The page tries again by itself every 20 seconds and opens the site as soon as it is back.
// How to put it on: Cloudflare dashboard -> Workers & Pages -> Create -> Create Worker -> name it suhbat-maintenance -> Deploy -> Edit code ->
// replace everything with this file -> Deploy. Then the Worker's Settings -> Domains & Routes -> Add -> Route: suhbat-dosh.uz/ (just the main page, zone
// suhbat-dosh.uz). Only the main page is routed on purpose: the free plan allows 100 000 Worker requests a day and the messenger makes many more than that
// (every API call and file). People who open the site get the calm page; an app that is already open shows its own "no connection".
// WebSocket connections and API calls are passed through untouched; an API call that fails gets a short JSON answer, not a page.

// A public way to reach you (a Telegram link such as https://t.me/yourname, or mailto:...). Empty = no button.
const CONTACT = '';

const PAGE = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Suhbat-dosh</title><meta name="theme-color" content="#2f6bff">
<style>
:root{color-scheme:light dark;--bg1:#eef3ff;--bg2:#f8f9fc;--card:#fff;--ink:#16202f;--mute:#5d6b82;--line:#e3e8f2;--brand:#2f6bff;--soft:#e4edff;--ok:#1f9d55}
@media(prefers-color-scheme:dark){:root{--bg1:#0f1830;--bg2:#0b0f17;--card:#141b29;--ink:#e8edf6;--mute:#93a1ba;--line:#243049;--brand:#5b8cff;--soft:#1b2a52}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px 16px;font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:var(--ink);background:radial-gradient(900px 500px at 50% -10%,var(--bg1),transparent 70%),var(--bg2)}
main{width:100%;max-width:560px;text-align:center}
.logo{width:84px;height:84px;margin:0 auto 18px;border-radius:26px;background:linear-gradient(135deg,#5b8cff,#2f6bff);display:grid;place-items:center;box-shadow:0 14px 34px -10px rgba(47,107,255,.6);animation:fl 3.2s ease-in-out infinite}
.logo svg{width:44px;height:44px}
@keyframes fl{50%{transform:translateY(-6px)}}
.brand{font-weight:700;letter-spacing:.2px;color:var(--mute);font-size:14px;margin-bottom:18px}
.cards{display:grid;gap:14px;text-align:left}
.card{background:var(--card);border:1px solid var(--line);border-radius:18px;padding:20px 22px;box-shadow:0 8px 28px -18px rgba(20,40,90,.35)}
.card .tag{display:inline-block;font-size:11px;font-weight:700;letter-spacing:.8px;color:var(--brand);background:var(--soft);border-radius:999px;padding:2px 10px;margin-bottom:8px}
h1{font-size:23px;line-height:1.25;margin:0 0 6px}
p{margin:0;color:var(--mute)}
.safe{display:flex;gap:8px;align-items:center;justify-content:center;margin:20px 0 6px;font-size:14px;color:var(--ok);font-weight:600}
.safe svg{width:18px;height:18px;flex:none}
.bar{height:5px;border-radius:99px;background:var(--line);overflow:hidden;margin:18px auto 12px;max-width:260px}
.bar i{display:block;height:100%;width:40%;border-radius:99px;background:var(--brand);animation:sl 1.6s ease-in-out infinite}
@keyframes sl{0%{margin-left:-40%}100%{margin-left:100%}}
.foot{font-size:13px;color:var(--mute)}
button{margin-top:14px;font:inherit;font-weight:600;font-size:15px;color:#fff;background:var(--brand);border:0;border-radius:12px;padding:11px 22px;cursor:pointer;box-shadow:0 8px 18px -8px var(--brand)}
button:active{transform:scale(.97)}
a.contact{display:inline-block;margin-top:14px;color:var(--brand);font-weight:600;font-size:15px;text-decoration:none;border:1.5px solid var(--brand);border-radius:12px;padding:9px 20px}
@media(prefers-reduced-motion:reduce){*{animation:none!important}}
</style></head><body><main>
<div class="logo"><svg viewBox="0 0 24 24" fill="#fff"><path d="M4 4h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H9.5L5 21v-4H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z"/></svg></div>
<div class="brand">Suhbat-dosh</div>
<div class="cards">
<section class="card"><span class="tag">RU</span><h1>Мы скоро вернёмся</h1><p>Сервер временно недоступен. Мы уже знаем об этом и работаем над восстановлением.</p></section>
<section class="card"><span class="tag">UZ</span><h1>Tez orada qaytamiz</h1><p>Server vaqtincha mavjud emas. Biz bu haqda bilamiz va tiklash ustida ishlayapmiz.</p></section>
</div>
<div class="safe"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6l8-3z"/><path d="M8.5 12l2.5 2.5 4.5-5"/></svg><span>Сообщения и файлы в безопасности · Xabarlar va fayllar xavfsiz</span></div>
<div class="bar"><i></i></div>
<div class="foot" id="f">Страница обновится сама · Sahifa o'zi yangilanadi</div>
<button id="b" type="button">Проверить сейчас · Tekshirish</button>
__CONTACT__</main><script>
var t=20,f=document.getElementById('f');
function chk(){f.textContent='Проверяем… · Tekshirilmoqda…';fetch('/healthz',{cache:'no-store'}).then(function(x){if(x.ok&&!x.headers.get('x-maintenance'))location.reload();else t=20}).catch(function(){t=20})}
document.getElementById('b').onclick=chk;
setInterval(function(){if(--t<=0){t=20;chk()}else f.textContent='Следующая проверка через '+t+' с · Keyingi tekshiruv '+t+' s'},1000);
</script></body></html>`;

const CONTACT_HTML = CONTACT ? `<div><a class="contact" href="${CONTACT}" rel="noopener">Написать нам · Bizga yozing</a></div>` : '';
const PAGE_HTML = PAGE.replace('__CONTACT__', CONTACT_HTML);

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
    return new Response(PAGE_HTML, { status: 503, headers: { 'content-type': 'text/html; charset=utf-8', 'retry-after': '30', 'x-maintenance': '1', 'cache-control': 'no-store' } });
  },
};
