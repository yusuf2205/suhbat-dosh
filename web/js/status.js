(function () {
  var $ = function (id) { return document.getElementById(id); };
  function dur(m) { return m >= 60 ? Math.floor(m / 60) + ' ч ' + (m % 60) + ' мин · ' + Math.floor(m / 60) + ' soat ' + (m % 60) + ' daq' : m + ' мин · ' + m + ' daq'; }
  function when(ms) { return new Date(ms).toLocaleString('ru-RU', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Tashkent' }); }
  function show(d) {
    var bars = $('bars'); bars.textContent = '';
    d.days.forEach(function (x) {
      var i = document.createElement('i');
      if (x.minutes >= 60) i.className = 'b'; else if (x.minutes > 0) i.className = 'w';
      i.title = x.date + (x.minutes ? ': ' + dur(x.minutes) : ': без перебоев · uzilishsiz');
      bars.appendChild(i);
    });
    $('pct').textContent = d.uptime.toFixed(2).replace('.', ',') + ' %';
    $('hero').className = 'card hero ok';
    $('now').textContent = 'Всё работает · Hammasi ishlayapti';
    $('nowSub').textContent = d.breaks ? 'За 30 дней: перебоев — ' + d.breaks + ', всего ' + dur(d.minutes) : 'За 30 дней перебоев не было · 30 kunda uzilish bo\'lmadi';
    var ul = $('inc'); ul.textContent = '';
    if (!d.incidents.length) { var li = document.createElement('li'); li.textContent = 'Перебоев не было · Uzilishlar bo\'lmadi'; ul.appendChild(li); }
    d.incidents.forEach(function (x) {
      var li = document.createElement('li'), a = document.createElement('span'), b = document.createElement('span');
      a.textContent = when(x.at); b.textContent = dur(x.minutes); li.appendChild(a); li.appendChild(b); ul.appendChild(li);
    });
  }
  function fail() { $('hero').className = 'card hero bad'; $('now').textContent = 'Нет связи · Aloqa yo\'q'; $('nowSub').textContent = 'Попробуйте через минуту · Bir daqiqadan so\'ng urinib ko\'ring'; }
  function load() { fetch('/api/public-status', { cache: 'no-store' }).then(function (r) { if (!r.ok) throw 0; return r.json(); }).then(show).catch(fail); }
  load(); setInterval(load, 60000);
})();
