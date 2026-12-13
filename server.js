// Máy chủ Tu Tiên Ký (giai đoạn 1: tài khoản thật, thấy nhau, chat)
// Chạy:  npm install   rồi   node server.js
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------- dữ liệu tài khoản (lưu file JSON) ----------
let db = { users: {} };
try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch (e) {}
let dirty = false;
function saveDb() {
  if (!dirty) return;
  dirty = false;
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db));
  fs.renameSync(tmp, DB_FILE);
}
setInterval(saveDb, 3000);
process.on('SIGINT', () => { saveDb(); process.exit(0); });
process.on('SIGTERM', () => { saveDb(); process.exit(0); });

function hashPw(pw, salt) { return crypto.scryptSync(pw, salt, 32).toString('hex'); }

// ---------- web: phát file game ----------
const GAME = () => {
  let h = fs.readFileSync(path.join(__dirname, 'public', 'game.html'), 'utf8');
  return h.replace('<head>', '<head><script>window.__ONLINE=1</script>');
};
const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url.startsWith('/?') || req.url === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(GAME());
  } else if (req.url === '/health') {
    res.writeHead(200); res.end('ok');
  } else { res.writeHead(404); res.end('Not found'); }
});

// ---------- thời gian thực ----------
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 600 * 1024 });
const sessions = new Set();   // mọi kết nối
const byUser = new Map();     // tên tài khoản -> session
const hostOf = {};            // khu vực -> session đang làm 'chủ khu' (chạy quái)
const zfull = {};             // khu vực -> bản chụp đầy đủ quái gần nhất
let nextId = 1;
const num = (v, lo, hi) => Math.min(hi, Math.max(lo, +v || 0));
const clean = (s, n) => String(s == null ? '' : s).replace(/[<>&"'\\]/g, '').slice(0, n);

function send(s, o) { if (s.ws.readyState === 1) s.ws.send(JSON.stringify(o)); }
function broadcast(o, filter) { for (const s of sessions) if (s.user && (!filter || filter(s))) send(s, o); }

wss.on('connection', (ws) => {
  const s = { id: nextId++, ws, user: null, joined: false, p: null, lastChat: 0, lastMsg: 0 };
  sessions.add(s);
  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    handle(s, m);
  });
  ws.on('close', () => {
    sessions.delete(s);
    if (s.user && byUser.get(s.user) === s) byUser.delete(s.user);
    s.rk = null;
    if (s.joined) broadcast({ t: 'sys', m: s.p.n + ' đã rời khỏi thế giới.' }, (x) => x.joined);
  });
  ws.on('error', () => {});
});

function handle(s, m) {
  if (m.t === 'auth') {
    const u = clean(m.u, 16), pw = String(m.pw || '').slice(0, 64);
    if (m.reg) {
      if (!/^[A-Za-z0-9_]{3,16}$/.test(u)) return send(s, { t: 'autherr', m: 'Tên tài khoản 3-16 ký tự: chữ không dấu, số hoặc _' });
      if (pw.length < 4) return send(s, { t: 'autherr', m: 'Mật khẩu tối thiểu 4 ký tự' });
      if (db.users[u]) return send(s, { t: 'autherr', m: 'Tên tài khoản đã tồn tại' });
      const salt = crypto.randomBytes(8).toString('hex');
      db.users[u] = { salt, h: hashPw(pw, salt), chars: [null, null, null] };
      dirty = true;
    } else {
      const us = db.users[u];
      if (!us || us.h !== hashPw(pw, us.salt)) return send(s, { t: 'autherr', m: 'Sai tên tài khoản hoặc mật khẩu' });
    }
    const old = byUser.get(u);
    if (old && old !== s) { send(old, { t: 'kick', m: 'Tài khoản đã đăng nhập ở nơi khác.' }); old.user = null; old.joined = false; try { old.ws.close(); } catch (e) {} }
    s.user = u; byUser.set(u, s);
    return send(s, { t: 'authok', chars: db.users[u].chars });
  }
  if (!s.user) return;
  const us = db.users[s.user];

  if (m.t === 'sync') {            // lưu toàn bộ nhân vật của tài khoản
    if (!Array.isArray(m.chars) || m.chars.length !== 3) return;
    
    us.chars = m.chars; dirty = true; return;
  }
  if (m.t === 'join') {            // vào game bằng một nhân vật
    const c = us.chars[+m.slot | 0];
    if (!c) return;
    const wasIn = s.joined;
    s.joined = true;
    s.p = { id: s.id, n: clean(c.name, 16), x: 0, y: 0, fx: 0, fy: 1, map: 'city', sc: c.sect || '', r: c.realm | 0, lv: c.lv | 0, mo: c.mo ? 1 : 0, bt: c.bt | 0, hp: 1, mv: 0 };
    if (!wasIn) broadcast({ t: 'sys', m: s.p.n + ' đã bước vào thế giới.' }, (x) => x.joined && x !== s);
    return send(s, { t: 'joined', id: s.id });
  }
  if (!s.joined) return;
  if (m.t === 'pos') {
    const p = s.p;
    p.map = clean(m.map, 12) || 'city';
    p.x = num(m.x, 0, 5000); p.y = num(m.y, 0, 5000);
    p.fx = num(m.fx, -1, 1); p.fy = num(m.fy, -1, 1);
    p.r = m.r | 0; p.lv = m.lv | 0; p.mo = m.mo ? 1 : 0; p.sc = clean(m.sc, 6);
    p.hp = num(m.hp, 0, 1); p.mv = m.mv ? 1 : 0; p.a = m.a | 0; p.sit = m.sit ? 1 : 0;
    return;
  }
  // ---- quái dùng chung: một người chơi trong khu làm 'chủ khu' chạy quái, máy chủ chuyển tiếp
  const mapOf = s.p.map, isHost = hostOf[mapOf] === s;
  const inMap = (f) => { for (const o of sessions) if (o !== s && o.joined && o.p.map === mapOf) f(o); };
  if (m.t === 'zfull' && isHost && Array.isArray(m.list) && m.list.length < 400) {
    zfull[mapOf] = { t: 'zfull', map: mapOf, list: m.list };
    inMap((o) => send(o, zfull[mapOf])); return;
  }
  if (m.t === 'mon' && isHost && Array.isArray(m.list)) {
    inMap((o) => { const f = m.list.filter((e) => Math.hypot(e[1] - o.p.x, e[2] - o.p.y) < 1150); if (f.length) send(o, { t: 'mon', map: mapOf, list: f }); });
    return;
  }
  if (m.t === 'mhit') {
    const hs = hostOf[mapOf];
    if (hs && hs !== s) send(hs, { t: 'mhit', from: s.id, i: m.i | 0, d: num(m.d, 0, 1e13), po: m.po ? 1 : 0, pd: num(m.pd, 0, 1e13) });
    return;
  }
  if ((m.t === 'rew' || m.t === 'hurt') && isHost) {
    let target = null; inMap((o) => { if (o.id === m.to) target = o; });
    if (!target) return;
    if (m.t === 'hurt') send(target, { t: 'hurt', d: num(m.d, 0, 1e13), ab: Array.isArray(m.ab) ? m.ab.slice(0, 8).map((x) => clean(x, 10)) : 0, el: clean(m.el, 3) });
    else if (m.e && typeof m.e === 'object') send(target, { t: 'rew', e: m.e });
    return;
  }
  if (m.t === 'ev' && isHost) {
    const o2 = { t: 'ev', k: clean(m.k, 8), a: m.a && typeof m.a === 'object' ? m.a : undefined, x: num(m.x, 0, 5000), y: num(m.y, 0, 5000), r: num(m.r, 0, 2000), n: clean(m.n, 30) };
    inMap((o) => send(o, o2)); return;
  }
  if (m.t === 'chat') {
    const now = Date.now(); if (now - s.lastChat < 800) return; s.lastChat = now;
    const txt = clean(m.m, 120).trim(); if (!txt) return;
    const ch = m.ch === 'map' ? 'map' : 'world';
    const out = { t: 'chat', n: s.p.n, m: txt, ch, ts: now };
    if (ch === 'map') broadcast(out, (x) => x.joined && x.p.map === s.p.map);
    else broadcast(out, (x) => x.joined);
    return;
  }
}

// ---------- phát vị trí 10 lần mỗi giây ----------
setInterval(() => {
  const list = [...sessions].filter((s) => s.joined);
  if (!list.length) return;
  const byMap = {};
  for (const s of list) (byMap[s.p.map] = byMap[s.p.map] || []).push(s);
  // bầu chủ khu: giữ người cũ nếu còn ở đó, nếu không chọn người vào sớm nhất
  for (const map in byMap) {
    const arr = byMap[map], h = hostOf[map];
    if (!h || !h.joined || h.p.map !== map || !arr.includes(h)) hostOf[map] = arr[0];
  }
  for (const map in hostOf) if (!byMap[map]) { delete hostOf[map]; delete zfull[map]; }
  for (const s of list) {
    const others = byMap[s.p.map].filter((o) => o !== s).map((o) => o.p);
    send(s, { t: 'pl', n: list.length, list: others });
    const isH = hostOf[s.p.map] === s, key = s.p.map + '|' + (isH ? 1 : 0);
    if (s.rk !== key) {
      s.rk = key; send(s, { t: 'role', map: s.p.map, host: isH });
      if (!isH && zfull[s.p.map]) send(s, zfull[s.p.map]);
    }
  }
}, 100);

server.listen(PORT, () => console.log('Tu Tiên Ký đang chạy tại http://localhost:' + PORT));
