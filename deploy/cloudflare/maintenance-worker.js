// A Cloudflare Worker for suhbat-dosh.uz: when the NAS or its internet is down, visitors see a calm page in Russian and Uzbek instead of
// Cloudflare's error 502/522. The page tries again by itself every 20 seconds and opens the site as soon as it is back.
// How to put it on: Cloudflare dashboard -> Workers & Pages -> Create -> Create Worker -> name it suhbat-maintenance -> Deploy -> Edit code ->
// replace everything with this file -> Deploy. Then the Worker's Settings -> Domains & Routes -> Add -> Route: suhbat-dosh.uz/ (just the main page, zone
// suhbat-dosh.uz). Only the main page is routed on purpose: the free plan allows 100 000 Worker requests a day and the messenger makes many more than that
// (every API call and file). People who open the site get the calm page; an app that is already open shows its own "no connection".
// WebSocket connections and API calls are passed through untouched; an API call that fails gets a short JSON answer, not a page.

// Public ways to reach you, shown as buttons under the page: [label, link]. An empty list = no buttons.
const CONTACTS = [['Telegram', 'https://t.me/joseph2205'], ['Email', 'mailto:yusufadilov1996@gmail.com']];

const PAGE = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Suhbat-dosh</title><meta name="theme-color" content="#fbc700">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Luckiest+Guy&display=swap">
<style>
:root{color-scheme:light dark;--bg1:#fff3b8;--bg2:#fffaea;--card:#fff;--ink:#2b2b2e;--mute:#6b6670;--line:#f0e3b0;--brand:#fbc700;--brand-ink:#2b2b2e;--gold:#8a5a00;--soft:#fff3b8;--ok:#1f9d55;--warn:#d98a00;--bad:#d64545}
@media(prefers-color-scheme:dark){:root{--bg1:#2a2410;--bg2:#141416;--card:#1c1c20;--ink:#f5f5f6;--mute:#a6a6b0;--line:#2e2e36;--brand:#fbc700;--brand-ink:#2b2b2e;--gold:#fbc700;--soft:#3a3210;--ok:#3fbf7a;--warn:#f0b13b;--bad:#ef6a6a}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px 16px;font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:var(--ink);background:radial-gradient(900px 500px at 50% -10%,var(--bg1),transparent 70%),var(--bg2)}
main{width:100%;max-width:560px;text-align:center}
.logo{width:104px;height:104px;margin:0 auto 6px;animation:fl 3.2s ease-in-out infinite;filter:drop-shadow(0 12px 18px rgba(233,169,0,.45))}
.logo svg{width:100%;height:100%;display:block}
@keyframes fl{50%{transform:translateY(-6px)}}
.brand{font:400 38px/1 "Luckiest Guy","Arial Black",Impact,system-ui,sans-serif;letter-spacing:.03em;color:#fff;-webkit-text-stroke:3px #17171a;paint-order:stroke fill;text-shadow:2px 2px 0 #17171a,3px 3px 0 #17171a,4px 4px 0 #17171a;transform:rotate(-3deg);margin:6px 0 24px;display:inline-block}
.cards{display:grid;gap:14px;text-align:left}
.card{background:var(--card);border:1px solid var(--line);border-radius:18px;padding:20px 22px;box-shadow:0 8px 28px -18px rgba(20,40,90,.35)}
.card .tag{display:inline-block;font-size:11px;font-weight:700;letter-spacing:.8px;color:var(--gold);background:var(--soft);border-radius:999px;padding:2px 10px;margin-bottom:8px}
h1{font-size:23px;line-height:1.25;margin:0 0 6px}
p{margin:0;color:var(--mute)}
.safe{display:flex;gap:8px;align-items:center;justify-content:center;margin:20px 0 6px;font-size:14px;color:var(--ok);font-weight:600}
.safe svg{width:18px;height:18px;flex:none}
.bar{height:5px;border-radius:99px;background:var(--line);overflow:hidden;margin:18px auto 12px;max-width:260px}
.bar i{display:block;height:100%;width:40%;border-radius:99px;background:var(--brand);animation:sl 1.6s ease-in-out infinite}
@keyframes sl{0%{margin-left:-40%}100%{margin-left:100%}}
.foot{font-size:13px;color:var(--mute)}
button{margin-top:14px;font:inherit;font-weight:700;font-size:15px;color:var(--brand-ink);background:var(--brand);border:0;border-radius:12px;padding:11px 24px;cursor:pointer;box-shadow:0 8px 18px -8px #e9a900}
button:active{transform:scale(.97)}
.contacts{margin-top:22px;display:flex;flex-wrap:wrap;gap:10px;justify-content:center;align-items:center;font-size:14px;color:var(--mute)}
.contacts span{flex-basis:100%}
a.contact{color:var(--gold);font-weight:700;font-size:15px;text-decoration:none;border:2px solid var(--brand);border-radius:12px;padding:8px 20px}
@media(prefers-reduced-motion:reduce){*{animation:none!important}}
</style></head><body><main>
<div class="logo"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 781 781" aria-hidden="true"><defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ffdf0b"/><stop offset="1" stop-color="#fbc700"/></linearGradient></defs><circle cx="390.5" cy="390.5" r="390.5" fill="url(#bg)"/><g fill="#e9a900" opacity=".75" transform="translate(5 7)"><circle cx="288" cy="305" r="45"/><circle cx="475" cy="291" r="59"/><path d="M270 392H577V537H334L270 569Z" opacity="0"/></g><circle cx="288" cy="305" r="45" fill="#2b2b2e"/><circle cx="475" cy="291" r="59" fill="#2b2b2e"/><path d="M271 392H505a72.5 72.5 0 0 1 0 145H334L272 569V537a72.5 72.5 0 0 1-1-145z" fill="#2b2b2e"/><rect x="198" y="392" width="379" height="145" rx="72.5" fill="#2b2b2e"/><path d="M272 520 272 569 336 537Z" fill="#2b2b2e"/><g fill="#0c0c0e" opacity=".55" transform="translate(3 6)"><circle cx="289" cy="465" r="30"/><circle cx="388" cy="465" r="30"/><circle cx="488" cy="465" r="30"/></g><g fill="#f7f9ff"><circle cx="289" cy="465" r="30"/><circle cx="388" cy="465" r="30"/><circle cx="488" cy="465" r="30"/></g></svg></div>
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

const CONTACT_HTML = CONTACTS.length ? `<div class="contacts"><span>Написать нам · Bizga yozing</span>${CONTACTS.map(([n, u]) => `<a class="contact" href="${u}" rel="noopener">${n}</a>`).join('')}</div>` : '';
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
