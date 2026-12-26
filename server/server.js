const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const V = require('./village');
const makeSocial = require('./social');
const makeModeration = require('./moderation');

const PORT = process.env.PORT || 3000;
const LIMIT = 1000000;          // 座標の上限（実質無限）
const MAX_PIXELS = 200000;      // メモリ保護のための総ドット数上限
const MAX_SPRITE = 24;
const MAX_DOTS_PER_SEC = 20000;  // 1接続あたりの描画量制限

let pixelsChanged = false;
class Canvas extends Map {   // 変化があったかを覚えておく（保存の省略用）
  set(k, v) { pixelsChanged = true; return super.set(k, v); }
  delete(k) { pixelsChanged = true; return super.delete(k); }
}
const pixels = new Canvas();    // "x,y" -> color
const players = new Map();      // ws -> player
let nextId = 1;

const fields = new Map();       // id -> 畑 { id, owner, x, y, w, h, growth }
const MAX_FIELDS = 4, FIELD_MIN = 4, FIELD_MAX = 30;
const GROW_TIME = 10;           // 農民1人が世話をして実るまでの秒数
let gifts = [];                 // 直前にエサが手渡された場所（画面の演出用）
const INK_BASE = 3000;   // 最初に残しておけるドット数（墨職人が作った分だけ増える）
const inkUsed = new Map();   // 持ち主 -> いまキャンバスにあるドット数
class Owners extends Map {   // 持ち主の記録を変えるだけで、使用量も数え直される
  set(k, o) { this.delete(k); inkUsed.set(o, (inkUsed.get(o) || 0) + 1); return super.set(k, o); }
  delete(k) { const o = super.get(k); if (o !== undefined) inkUsed.set(o, inkUsed.get(o) - 1); return super.delete(k); }
}
const pixelOwner = new Owners();   // "x,y" -> 描いた人
const broken = new Map();       // 壊された城壁 "x,y" -> { color, owner }（大工が直す）
const JOBS = ['none', 'farmer', 'soldier', 'builder', 'guard', 'maker'];
const INK_RATE = 1;   // 墨職人1人が1秒に作る量
const ATTACK_TIME = 3 * 60000;   // 出撃は3分で自動的に引き上げ
const SPAWN_RANGE = 8000, SPAWN_GAP = 800;   // 出現する広さと、他の人から空ける距離
const villages = new Map();     // 種id -> 村
const wallOwners = new Map();   // 城壁のドット "x,y" -> Set(持ち主)
const wallDamage = new Map();   // "x,y" -> 受けたダメージ
let dirty = true, villageMsg = '', wallsChanged = true, lastDraw = 0, lastScan = 0;

// このドットの変化で村の形が変わりうるときだけ、計算し直す
function touched(k, added) {
  lastDraw = Date.now();
  if (!added) { if (wallOwners.has(k)) dirty = true; return; }   // 消すと破れるのは城壁だけ
  const waiting = [...species.values()].some(s => s.nest > 0 && !villages.has(s.id));
  if (waiting) { dirty = true; return; }
  const [x, y] = k.split(',').map(Number);
  for (const v of villages.values()) {
    if (!v.inside.has(k)) continue;
    let byWall = false;   // 壁を内側へ厚くしたときは、城壁の範囲が変わる
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) if (v.walls.has((x + dx) + ',' + (y + dy))) byWall = true;
    if (byWall) dirty = true; else v.inside.delete(k);
  }
}

const isSolid = (x, y) => V.blocks(pixels, x + ',' + y);
const isInk = c => typeof c === 'string' && /^#[0-9a-f]{6}p?$/i.test(c);
const isColor = c => typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c);
const isCoord = v => Number.isFinite(v) && Math.abs(v) <= LIMIT;
const isCell = v => Number.isInteger(v) && Math.abs(v) <= LIMIT + 100000;
const cleanName = n => (typeof n === 'string' && n.trim().slice(0, 12)) || 'プレイヤー';


function cleanSprite(s, max = MAX_SPRITE) {
  if (!s || !Number.isInteger(s.w) || !Number.isInteger(s.h)) return null;
  if (s.w < 1 || s.h < 1 || s.w > max || s.h > max) return null;
  if (!Array.isArray(s.data) || s.data.length !== s.w * s.h) return null;
  if (!s.data.every(c => c === null || isColor(c))) return null;
  return { w: s.w, h: s.h, data: s.data };
}

// --- 生態系 ---
const species = new Map();    // id -> 種（巣を含む）
const creatures = new Map();  // id -> 生き物

// --- 村と城壁 ---
// 自分の村の城壁は通れる（持ち主と、その生き物）
const solidFor = owner => (x, y) => {
  const k = x + ',' + y;
  if (!V.blocks(pixels, k) || social.allied(owner, pixelOwner.get(k))) return false;   // 同盟国の壁も通れる
  return ![...wallOwners.get(k) || []].some(o => social.allied(owner, o));
};
// 他の人の村の内側か
function insideOther(k, owner) {
  let other = false;
  for (const [id, v] of villages) {
    if (!v.inside.has(k)) continue;
    if (species.get(id)?.owner === owner) return false;
    other = true;
  }
  return other;
}
// 自分の巣があれば巣へ。なければ、他の人から離れた場所へ
function publicFields() {
  return [...fields.values()].map(f => [f.id, f.owner, f.x, f.y, f.w, f.h]);
}
const inField = (f, p) => p.x >= f.x && p.y >= f.y && p.x < f.x + f.w && p.y < f.y + f.h;
function createField(p, m) {
  if (![m.x, m.y, m.w, m.h].every(Number.isInteger) || !isCoord(m.x) || !isCoord(m.y)) return;
  if (m.w < FIELD_MIN || m.h < FIELD_MIN || m.w > FIELD_MAX || m.h > FIELD_MAX) return `畑は${FIELD_MIN}〜${FIELD_MAX}マスの大きさにしてください。`;
  if ([...fields.values()].filter(f => f.owner === p.owner).length >= MAX_FIELDS) return `畑は${MAX_FIELDS}つまでです。`;
  if ([...fields.values()].some(f => m.x < f.x + f.w && f.x < m.x + m.w && m.y < f.y + f.h && f.y < m.y + m.h)) return 'ほかの畑と重なっています。';
  for (let y = m.y; y < m.y + m.h; y++) for (let x = m.x; x < m.x + m.w; x++)
    if (insideOther(x + ',' + y, p.owner)) return '他の人の村の中には畑を作れません。';
  const id = nextId++;
  fields.set(id, { id, owner: p.owner, x: m.x, y: m.y, w: m.w, h: m.h, growth: 0 });
  broadcast({ type: 'fields', list: publicFields() });
}

// 畑のうち、c からいちばん早く着ける地点（端から2マス内側）
const entry = (f, c) => ({
  x: Math.max(f.x + 2, Math.min(f.x + f.w - 2, c.x)),
  y: Math.max(f.y + 2, Math.min(f.y + f.h - 2, c.y))
});

// 「歩く時間＋実るまで待つ時間＋届ける時間」がいちばん短い畑を選ぶ
function pickField(c) {
  const speed = c.s.st.speed;
  let hungry = null, low = 0.95;
  for (const o of creatures.values()) {
    if (o !== c && o.s === c.s && o.job !== 'farmer' && o.hp / o.max < low) { hungry = o; low = o.hp / o.max; }
  }
  let best = null, bestTime = Infinity, current = null, currentTime = Infinity;
  for (const f of fields.values()) {
    if (f.owner !== c.s.owner || (c.carry && f.growth >= GROW_TIME)) continue;
    const at = entry(f, c);
    const walk = inField(f, c) ? 0 : dist(c, at) / speed;
    if (walk * speed > 300) continue;
    let helpers = 0, rival = Infinity;   // 同じ畑にいる仲間と、先に収穫しそうな仲間
    for (const o of creatures.values()) {
      if (o === c || o.job !== 'farmer' || o.s.owner !== c.s.owner || o.goal !== f.id) continue;
      if (inField(f, o)) helpers++;
      if (!o.carry) rival = Math.min(rival, o.eta ?? Infinity);
    }
    const left = GROW_TIME - f.growth;
    // 仲間がいる畑は、歩いている間も育ち、着いてからは2人以上で早く実る
    const grown = helpers ? Math.max(0, left - walk * helpers) / (helpers + 1) : left;
    let time = walk + grown;
    // 仲間が先に収穫するなら、次に実るまで待つことになる
    if (!c.carry && rival < time) time = Math.max(walk, rival) + GROW_TIME;
    const total = time + (hungry ? dist(at, hungry) / speed : 0);
    if (total < bestTime) { best = f; bestTime = total; c.nextEta = time; }
    if (f.id === c.goal) { current = f; currentTime = total; c.curEta = time; }
  }
  // 少しの差では行き先を変えない（行ったり来たりを防ぐ）
  if (current && bestTime > currentTime * 0.8) { c.eta = c.curEta; return current; }
  c.eta = c.nextEta;
  return best;
}

// 農民の仕事。向かう場所を返す（仕事がなければ null）
function farming(c, dt) {
  c.carry = c.carry || 0;
  if (c.carry && c.hp < c.max * 0.5) { c.carry--; c.hp = Math.min(c.max, c.hp + 30); }   // 自分も食べる
  if (c.carry) {   // いちばんお腹を空かせた仲間へ届ける
    let hungry = null, low = 0.95;
    for (const o of creatures.values()) {
      const ratio = o.hp / o.max;
      if (o !== c && o.s === c.s && o.job !== 'farmer' && ratio < low && dist(c, o) < 200) { hungry = o; low = ratio; }
    }
    if (hungry) {
      if (dist(c, hungry) < 3 && c.cool <= 0) {
        c.carry--; c.cool = 0.5;
        hungry.hp = Math.min(hungry.max, hungry.hp + 30);
        gainXp(hungry, 1);
        gifts.push([Math.round(hungry.x), Math.round(hungry.y)]);
      }
      c.goal = null;
      return hungry;
    }
  }
  const field = pickField(c);
  c.goal = field?.id ?? null;
  if (!field) return null;
  if (!inField(field, c)) return entry(field, c);   // 中心ではなく、いちばん近い端から入る
  field.growth = Math.min(GROW_TIME, field.growth + dt);
  if (field.growth >= GROW_TIME && !c.carry) {   // 収穫：広い畑ほどたくさん取れる
    c.carry = Math.max(2, Math.min(12, Math.floor(field.w * field.h / 25)));
    field.growth = 0;
  }
  return { x: c.x, y: c.y };   // 畑にとどまって世話をする
}

function inkOf(owner) {
  const made = Math.floor(byId.get(owner)?.made || 0);
  return { used: inkUsed.get(owner) || 0, limit: INK_BASE + made, made };
}
// 使用量が変わった人にだけ知らせる
setInterval(() => {
  for (const [ws, p] of players) {
    const msg = JSON.stringify({ type: 'ink', ...inkOf(p.owner), food: byId.get(p.owner)?.food || 0 });
    if (ws.ink !== msg && ws.readyState === 1) ws.send(ws.ink = msg);
  }
}, 500);

// 歩いて触れた野生のエサと、実った自分の畑を持ち帰る
function pickUp(p) {
  const a = byId.get(p.owner);
  if (!a || (a.food || 0) >= social.BAG_MAX) return;
  const i = food.findIndex(f => Math.abs(f.x - p.x) < 3 && Math.abs(f.y - p.y) < 3);
  if (i >= 0) { food.splice(i, 1); a.food = (a.food || 0) + 1; }
  for (const f of fields.values()) {
    if (f.owner !== p.owner || f.growth < GROW_TIME || !inField(f, p)) continue;
    f.growth = 0;
    a.food = Math.min(social.BAG_MAX, (a.food || 0) + Math.max(2, Math.min(12, Math.floor(f.w * f.h / 25))));
  }
}
// まわりの自分の住民に、持っているエサを配る
function feed(p) {
  const a = byId.get(p.owner);
  let count = 0;
  for (const c of [...creatures.values()].filter(c => c.s.owner === p.owner && dist(c, p) < 30 && c.hp < c.max * 0.95).sort((x, y) => x.hp / x.max - y.hp / y.max)) {
    if (!(a.food > 0)) break;
    a.food--; c.hp = Math.min(c.max, c.hp + 30); gainXp(c, 1); count++;
    gifts.push([Math.round(c.x), Math.round(c.y)]);
  }
  return count ? `${count}匹にエサをあげました。` : a.food > 0 ? '近くにお腹を空かせた住民がいません。' : 'エサを持っていません。歩いて拾えます。';
}

function spawnPoint(owner) {
  for (const s of species.values()) if (s.owner === owner && s.nest > 0) return { x: s.x, y: s.y };
  const busy = [...species.values(), ...players.values()].filter(o => o.owner !== owner);
  let best = { x: 0, y: 0 }, bestGap = -1;
  for (let i = 0; i < 100; i++) {
    const x = Math.round((Math.random() * 2 - 1) * SPAWN_RANGE), y = Math.round((Math.random() * 2 - 1) * SPAWN_RANGE);
    if (insideOther(x + ',' + y, owner) || V.hits(isSolid, x, y).length) continue;
    const gap = Math.min(Infinity, ...busy.map(o => Math.hypot(o.x - x, o.y - y)));
    if (gap > SPAWN_GAP) return { x, y };
    if (gap > bestGap) { best = { x, y }; bestGap = gap; }
  }
  return best;
}
const locked = (k, owner) => wallOwners.has(k) && !wallOwners.get(k).has(owner);

function publicVillages() {
  return [...villages].map(([id, v]) => {
    const s = species.get(id);
    return { id, owner: s.owner, level: V.tier(s.prosper || 0), prosper: Math.floor(s.prosper || 0), walls: [...v.walls] };
  });
}

function updateVillages() {
  // 描いている最中は待って、手が止まってから計算する（描き続けても3秒に1回は計算）
  const now = Date.now();
  if (dirty && (now - lastDraw > 600 || now - lastScan > 3000)) {
    dirty = false; lastScan = now; wallsChanged = true;
    const before = new Set(villages.keys());
    villages.clear(); wallOwners.clear();
    const cache = [];
    for (const s of species.values()) {
      if (s.nest <= 0) continue;
      const v = V.findVillage(pixels, s.x, s.y, cache);
      if (!v) continue;
      villages.set(s.id, v);
      for (const k of v.walls) {
        if (!pixelOwner.has(k)) pixelOwner.set(k, s.owner);   // 持ち主の記録がない古い壁
        if (!wallOwners.has(k)) wallOwners.set(k, new Set());
        wallOwners.get(k).add(s.owner);
      }
      if (!before.has(s.id)) news(`「${s.title}」が城壁に囲まれ、村になった！`);
    }
    for (const id of before) if (!villages.has(id) && species.has(id)) news(`「${species.get(id).title}」の村の囲いが破れた！`);
  }
  if (wallsChanged) {
    wallsChanged = false;
    const list = publicVillages();
    const sign = JSON.stringify(list.map(v => [v.id, v.owner, v.walls]));
    if (sign !== villageMsg) { villageMsg = sign; return broadcast({ type: 'villages', list }); }
  }
  if (villages.size) broadcast({ type: 'prosper', list: [...villages.keys()].map(id => {
    const prosper = species.get(id)?.prosper || 0;
    return [id, V.tier(prosper), Math.floor(prosper)];
  }) });
}
setInterval(updateVillages, 1000);

// 敵の生き物が壁をかじる。村の段階が高いほど壊れにくい
function damageWall(k, atk, by) {
  // 条約を結んでいる国の壁は壊さない
  if (peaceful(by, pixelOwner.get(k)) || [...wallOwners.get(k) || []].some(o => peaceful(by, o))) return;
  let level = 0;
  for (const [id, v] of villages) if (v.walls.has(k)) level = Math.max(level, V.tier(species.get(id)?.prosper || 0));
  const d = (wallDamage.get(k) || 0) + atk;
  if (d < 30 + level * 20) return wallDamage.set(k, d);
  broken.set(k, { color: pixels.get(k), owner: pixelOwner.get(k) });
  wallDamage.delete(k); pixels.delete(k); pixelOwner.delete(k); wallOwners.delete(k); dirty = true;
  broadcast({ type: 'draw', pts: [k.split(',').map(Number)], color: null });
}

// --- アカウント ---
const accounts = new Map();   // 名前 -> { id, name, salt, hash, kills, broken, sprite }
const byId = new Map();
const sessions = new Map();   // トークン -> アカウント
const attempts = new Map();   // IP -> 直近1分の試行回数
setInterval(() => attempts.clear(), 60000);

const hashPass = (pass, salt) => new Promise((ok, ng) =>
  crypto.scrypt(pass, salt, 32, (e, key) => e ? ng(e) : ok(key)));

const tokenHash = t => crypto.createHash('sha256').update(String(t)).digest('hex');

async function authenticate(ws, m) {
  if (m.mode === 'token') return sessions.get(tokenHash(m.token)) || '再ログインしてください。';
  const n = (attempts.get(ws.ip) || 0) + 1;
  attempts.set(ws.ip, n);
  if (n > 10) return '試行回数が多すぎます。1分ほど待ってください。';
  const name = typeof m.name === 'string' ? m.name.trim() : '';
  if (name.length < 2 || name.length > 12) return '名前は2〜12文字にしてください。';
  if (typeof m.pass !== 'string' || m.pass.length < 8 || m.pass.length > 64) return 'パスワードは8〜64文字にしてください。';
  if (m.mode === 'register') {
    if (accounts.has(name)) return 'その名前は使われています。';
    if (accounts.size >= 2000) return '登録数が上限です。';
    if (m.agree !== true) return 'ルールへの同意が必要です。';
    const refused = mod.checkRegister(ws, name);
    if (refused) return refused;
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = (await hashPass(m.pass, salt)).toString('hex');
    if (accounts.has(name)) return 'その名前は使われています。';
    const a = { id: nextId++, created: Date.now(), name, salt, hash, kills: 0, broken: 0, sprite: null };
    accounts.set(name, a); byId.set(a.id, a); saveAccounts();
    return a;
  }
  const a = accounts.get(name);
  const ok = a && crypto.timingSafeEqual(await hashPass(m.pass, a.salt), Buffer.from(a.hash, 'hex'));
  return ok ? a : '名前かパスワードが違います。';
}

async function login(ws, m) {
  const a = await authenticate(ws, m);
  if (ws.readyState !== 1) return;
  const stop = typeof a === 'string' ? a : mod.banned(a);
  if (stop) return ws.send(JSON.stringify({ type: 'authError', text: stop }));
  mod.saw(a, ws);
  const sprite = a.sprite || cleanSprite(m.sprite);
  if (!sprite || !isCoord(m.x) || !isCoord(m.y)) return;
  // 同じアカウントの古い接続は切る
  for (const [other, q] of players) if (q.owner === a.id) {
    players.delete(other);
    broadcast({ type: 'leave', id: q.id });
    other.send(JSON.stringify({ type: 'kicked' }));
    other.close();
  }
  const token = m.mode === 'token' ? m.token : crypto.randomBytes(24).toString('hex');
  if (m.mode !== 'token') {
    a.tokens = [...(a.tokens || []), tokenHash(token)].slice(-5);
    sessions.clear(); for (const b of accounts.values()) for (const h of b.tokens || []) sessions.set(h, b);
    saveAccounts();
  }
  const spawn = m.fresh ? spawnPoint(a.id) : null;
  const p = { owner: a.id, rally: 0, id: nextId++, name: a.name, x: spawn?.x ?? m.x, y: spawn?.y ?? m.y, sprite };
  ws.send(JSON.stringify({
    type: 'welcome', spawn, token, name: a.name, sprite, owner: a.id,
    species: [...species.values()].map(publicSpecies),
    pixels: Array.from(pixels, ([k, c]) => [...k.split(',').map(Number), c, pixelOwner.get(k) || 0]),
    players: Array.from(players.values()),
    villages: publicVillages(),
    ink: { ...inkOf(a.id), food: a.food || 0 },
    diplo: social.stateFor(a.id),
    chat: social.history(a.id),
    fields: publicFields(),
    attack: [...species.values()].find(s => s.owner === a.id)?.attack || null
  }));
  players.set(ws, p);
  broadcast({ type: 'join', player: p }, ws);
}

// --- 国交とチャット ---
const social = makeSocial({ accounts, byId, species, players, news: text => news(text), inkOf: id => inkOf(id),
  changed: () => { saveAccounts(); saveWorld(); }, mod: { isAdmin: id => mod.isAdmin(id), shield: id => mod.shield(id),
    blocks: (a, b) => mod.blocks(a, b), maySpeak: (...x) => mod.maySpeak(...x), clean: t => mod.clean(t) } });
const mod = makeModeration({ accounts, byId, players, news: text => news(text), purge: id => purge(id),
  changed: () => { saveAccounts(); saveWorld(); } });
// 攻撃してはいけない組み合わせ（条約中、またはどちらかが保護中）
const peaceful = (a, b) => social.friendly(a, b) || !!mod.shield(a) || !!mod.shield(b);
// 荒らしの後始末：その人の絵・畑・種をまとめて消す
function purge(owner) {
  const gone = [];
  for (const [k, o] of [...pixelOwner]) if (o === owner) { pixels.delete(k); pixelOwner.delete(k); gone.push(k.split(',').map(Number)); }
  for (let i = 0; i < gone.length; i += 200) broadcast({ type: 'draw', pts: gone.slice(i, i + 200), color: null });
  for (const [k, w] of broken) if (w.owner === owner) broken.delete(k);
  for (const [id, f] of fields) if (f.owner === owner) fields.delete(id);
  for (const s of species.values()) if (s.owner === owner) {
    for (const c of creatures.values()) if (c.s === s) creatures.delete(c.id);
    species.delete(s.id); broadcast({ type: 'extinct', id: s.id });
  }
  broadcast({ type: 'fields', list: publicFields() });
  dirty = true;
}
// 他の人の巣のすぐそばには描けない（閉じ込めや落書きを防ぐ）
const NEST_SPACE = 15;
const nearNest = (x, y, owner) => [...species.values()].some(s => s.owner !== owner && s.nest > 0 && !social.allied(owner, s.owner) && Math.hypot(x - s.x, y - s.y) < NEST_SPACE);
setInterval(() => {
  for (const [ws, p] of players) {
    const msg = JSON.stringify(social.stateFor(p.owner));
    if (ws.diplo !== msg && ws.readyState === 1) ws.send(ws.diplo = msg);
  }
}, 1000);

function ranking() {
  const rows = new Map([...accounts.values()].map(a => [a.id, { name: a.name, kills: a.kills, broken: a.broken, pop: 0, level: 0 }]));
  for (const c of creatures.values()) if (rows.has(c.s.owner)) rows.get(c.s.owner).pop++;
  for (const s of species.values()) if (s.nest > 0 && rows.has(s.owner)) rows.get(s.owner).level += s.level + (villages.has(s.id) ? V.tier(s.prosper || 0) : 0);
  return [...rows.values()]
    .map(r => ({ ...r, score: r.kills + r.broken * 20 + r.pop * 2 + r.level * 5 }))
    .filter(r => r.score > 0).sort((a, b) => b.score - a.score).slice(0, 10);
}
setInterval(() => broadcast({ type: 'rank', list: ranking() }), 2000);

function deleteSpecies(p, m) {
  const s = species.get(m.id);
  if (!s || s.owner !== p.owner) return;
  for (const c of creatures.values()) if (c.s === s) creatures.delete(c.id);
  species.delete(s.id);
  dirty = true;
  broadcast({ type: 'extinct', id: s.id });
  news(`${s.name} の「${s.title}」が姿を消した。`);
}

function score(ownerId, field) {
  const a = byId.get(ownerId);
  if (a) a[field]++;
}
let food = [];
const MAX_NESTS = 1, MAX_SPECIES = 60, MAX_CREATURES = 300;

const news = text => broadcast({ type: 'news', text });
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const publicSpecies = s => ({ id: s.id, owner: s.owner, name: s.name, title: s.title, x: s.x, y: s.y,
  sprite: s.sprite, nestSprite: s.nestSprite, temper: s.temper, range: s.range, type: s.type });

// 種の設定項目
const TYPES = {            // 体質（作成時のみ）
  tough: { hp: 1.4, atk: 1, speed: 0.85, birth: 12, pop: 0 },
  power: { hp: 0.85, atk: 1.4, speed: 1, birth: 12, pop: 0 },
  swift: { hp: 0.85, atk: 0.9, speed: 1.35, birth: 12, pop: 0 },
  breed: { hp: 0.75, atk: 0.85, speed: 1, birth: 8, pop: 2 }
};
const TEMPERS = { aggressive: 35, normal: 20, calm: 5, timid: 15 };  // 敵に気づく距離
const RANGES = { near: 20, normal: 40, far: 90 };                     // 行動範囲
const pick = (table, key, fallback) => Object.hasOwn(table, key) ? key : fallback;
const cleanTitle = t => (typeof t === 'string' && mod.clean(t.trim().slice(0, 12))) || '名もなき種';

function editSpecies(p, m) {
  const s = species.get(m.id);
  if (!s || s.owner !== p.owner) return;
  s.title = cleanTitle(m.title);
  s.temper = pick(TEMPERS, m.temper, s.temper);
  s.range = pick(RANGES, m.range, s.range);
  // 見た目だけを差し替える（能力は変わらない）
  for (const [field, at, max] of [['sprite', m.bodyAt, MAX_SPRITE], ['nestSprite', m.nestAt, 40]]) {
    const sprite = m[field] && cleanSprite(m[field], max);
    if (!sprite || !sprite.data.some(c => c)) continue;
    s[field] = sprite;
    eraseSource(sprite, at && { ...at, owner: p.owner });
  }
  broadcast({ type: 'species', species: publicSpecies(s) });
}

// 描いた形で能力が決まる：大きいほど丈夫で遅く、ギザギザほど強い
function stats({ w, h, data }) {
  let filled = 0, edge = 0;
  const at = (x, y) => x >= 0 && y >= 0 && x < w && y < h && data[y * w + x];
  data.forEach((c, i) => {
    if (!c) return;
    const x = i % w, y = Math.floor(i / w);
    filled++;
    if (!at(x - 1, y) || !at(x + 1, y) || !at(x, y - 1) || !at(x, y + 1)) edge++;
  });
  return {
    hp: Math.round(50 + filled * 0.8),
    atk: Math.round(5 + 10 * edge / Math.max(1, filled)),
    speed: Math.max(5, 14 - filled * 0.04)
  };
}

function spawn(s) {
  if (creatures.size >= MAX_CREATURES) return;
  const id = nextId++;
  creatures.set(id, { id, s, x: s.x, y: s.y, hp: s.st.hp, max: s.st.hp, level: 1, xp: 0, cool: 0, turn: 0, vx: 0, vy: 0 });
}

// 種の元になった絵をキャンバスから消す（描かれた色のままのドットだけ）
function eraseSource(sprite, center) {
  if (!sprite || !center || !isCoord(center.x) || !isCoord(center.y)) return;
  const x0 = Math.round(center.x - sprite.w / 2), y0 = Math.round(center.y - sprite.h / 2);
  const erased = [];
  sprite.data.forEach((c, i) => {
    const x = x0 + i % sprite.w, y = y0 + Math.floor(i / sprite.w), key = x + ',' + y;
    if (c && pixels.get(key)?.slice(0, 7) === c && !locked(key, center.owner) && (pixelOwner.get(key) ?? center.owner) === center.owner) {
      pixels.delete(key); pixelOwner.delete(key); erased.push([x, y]);
    }
  });
  if (erased.length) dirty = true;
  for (let i = 0; i < erased.length; i += 200)
    broadcast({ type: 'draw', pts: erased.slice(i, i + 200), color: null });
}

function createNest(p, m) {
  const sprite = cleanSprite(m.sprite);
  if (!sprite || !isCoord(m.x) || !isCoord(m.y) || !sprite.data.some(c => c)) return;
  const mine = [...species.values()].filter(s => s.owner === p.owner).length;
  if (mine >= MAX_NESTS || species.size >= MAX_SPECIES) return 'これ以上は巣を作れません（1人1種まで）。';
  const spot = Math.floor(m.x) + ',' + Math.floor(m.y);
  for (const [id, v] of villages) {
    const owner = species.get(id)?.owner;
    if (owner !== p.owner && v.inside.has(spot) && ![...villages].some(([i, w]) => species.get(i)?.owner === p.owner && w.inside.has(spot)))
      return '他の人の村の中には巣を作れません。';
  }
  const nestSprite = m.nestSprite ? cleanSprite(m.nestSprite, 40) : null;
  const type = pick(TYPES, m.kind, 'tough'), t = TYPES[type], base = stats(sprite);
  const st = { hp: Math.round(base.hp * t.hp), atk: base.atk * t.atk, speed: base.speed * t.speed };
  const s = { id: nextId++, title: cleanTitle(m.title), nestSprite, type,
    temper: pick(TEMPERS, m.temper, 'normal'), range: pick(RANGES, m.range, 'normal'), owner: p.owner, name: p.name, x: m.x, y: m.y, sprite, st,
    nest: st.hp * 4, nestMax: st.hp * 4, level: 1, growth: 0, birth: 10, grain: 0, prosper: 0 };
  species.set(s.id, s);
  eraseSource(sprite, m.bodyAt && { ...m.bodyAt, owner: p.owner });
  eraseSource(nestSprite, m.nestAt && { ...m.nestAt, owner: p.owner });
  dirty = true;
  spawn(s); spawn(s); spawn(s);
  broadcast({ type: 'species', species: publicSpecies(s) });
  news(`${p.name} の新しい種「${s.title}」が生まれた！`);
}

function gainXp(c, n) {
  c.xp += n;
  if (c.level >= 5 || c.xp < c.level * 3) return;
  c.xp = 0; c.level++;
  c.max = Math.round(c.s.st.hp * (1 + (c.level - 1) * 0.35));
  c.hp = c.max;
}

function tick(dt) {
  const now = Date.now();
  // 巣：エサを生み、仲間を増やす
  for (const s of species.values()) {
    if (s.nest <= 0) continue;
    s.grain -= dt; s.birth -= dt;
    const village = villages.get(s.id), rank = village ? V.tier(s.prosper || 0) : 0;
    let residents = 0;
    for (const c of creatures.values()) if (c.s === s) residents++;
    if (village) {
      // 住民がいるほど繁栄し、巣が少しずつ直る
      const before = V.tier(s.prosper || 0);
      s.prosper = (s.prosper || 0) + dt * Math.min(residents, 15) * 0.15;
      if (V.tier(s.prosper) > before) news(`「${s.title}」の村が${V.TIER_NAMES[V.tier(s.prosper) - 1]}に発展した！`);
      s.nest = Math.min(s.nestMax, s.nest + dt * rank * 2);
    }
    if (s.grain <= 0 && food.length < 400) {
      s.grain = village ? 2.5 / (1 + rank * 0.3) : 2.5;
      if (village) {   // 村では内側の畑にエサが実る
        const [x, y] = village.cells[Math.floor(Math.random() * village.cells.length)];
        food.push({ x: x + 0.5, y: y + 0.5 });
      } else {
        const a = Math.random() * Math.PI * 2, r = 8 + Math.random() * (RANGES[s.range] - 5);
        const spot = { x: s.x + Math.cos(a) * r, y: s.y + Math.sin(a) * r };
        if (!isSolid(Math.floor(spot.x), Math.floor(spot.y))) food.push(spot);
      }
    }
    if (s.birth <= 0) {
      s.birth = TYPES[s.type].birth * (village ? 1 - rank * 0.08 : 1);
      if (residents < 2 + s.level + TYPES[s.type].pop + rank * 2) spawn(s);
    }
  }

  const rallies = new Map();
  for (const p of players.values()) if (p.rally > now) rallies.set(p.owner, p);

  for (const c of creatures.values()) {
    const atHome = villages.get(c.s.id)?.inside.has(Math.floor(c.x) + ',' + Math.floor(c.y));
    c.hp -= dt * (atHome ? 0.4 : 0.8); // 空腹（自分の村の中では半分）
    const solid = solidFor(c.s.owner);
    c.cool -= dt; c.turn -= dt;
    if (c.hp <= 0) { creatures.delete(c.id); continue; }

    // 近くの敵 > 敵の巣 > エサ の順に狙う
    const temper = c.s.temper, range = RANGES[c.s.range], leader = rallies.get(c.s.owner);
    if (c.s.attack && c.s.attack.until < now) c.s.attack = null;
    // 出撃中（衛兵は残る。集合がかかっている間は集合が優先）
    const raid = !leader && c.job !== 'guard' ? c.s.attack : null;
    const marching = raid && dist(c, raid) > 30;   // 遠くへ向かう間は空腹にならず、足が速い
    if (marching) c.hp = Math.min(c.max, c.hp + dt * (atHome ? 0.4 : 0.8));
    const job = c.job || 'none', village = villages.get(c.s.id);
    let enemy = null, nest = null, meal = null;
    let best = job === 'soldier' ? Math.max(35, TEMPERS[temper]) : job === 'guard' ? Math.max(25, TEMPERS[temper]) : TEMPERS[temper];
    if (raid) best = Math.max(best, 20);
    if (raid && c.hp < c.max * 0.6) {   // 出撃中にお腹が空いたら、持ってきたエサを食べる
      const a = byId.get(c.s.owner);
      if (a?.food > 0) { a.food--; c.hp = Math.min(c.max, c.hp + 30); gifts.push([Math.round(c.x), Math.round(c.y)]); }
    }
    for (const o of creatures.values()) {
      const d = dist(c, o);
      if (d < best && !peaceful(c.s.owner, o.s.owner) && V.canSee(solid, c, o)) { enemy = o; best = d; }
    }
    // おだやか・おくびょうは、集合中でなければ巣を襲わない
    if (!enemy && (leader || raid || temper === 'normal' || temper === 'aggressive')) for (const s of species.values()) {
      if (!peaceful(c.s.owner, s.owner) && s.nest > 0 && dist(c, s) < (raid ? 45 : temper === 'aggressive' ? 35 : 20)) { nest = s; break; }
    }
    if (!enemy && !nest) {
      best = atHome ? 60 : 25;
      for (const f of food) {
        // 村の中にいるときは、村の中のエサだけを狙う
        if (atHome && !village.inside.has(Math.floor(f.x) + ',' + Math.floor(f.y))) continue;
        const d = dist(c, f);
        if (d < best && V.canSee(atHome ? isSolid : solid, c, f)) { meal = f; best = d; }
      }
    }

    let target = enemy || nest || meal;
    let craft = null;
    if (job === 'maker' && !leader && !raid && !enemy && c.s.nest > 0) {   // 墨職人：巣の近くでインクを作る
      if (dist(c, c.s) > 12) craft = c.s;
      else {
        craft = { x: c.x, y: c.y };
        const a = byId.get(c.s.owner);
        if (a) a.made = (a.made || 0) + dt * INK_RATE;
      }
    }
    let waiting = false, repair = null;
    if (job !== 'farmer' || leader || raid || enemy) c.goal = null;
    const farm = job === 'farmer' && !leader && !raid && !enemy ? farming(c, dt) : null;
    if (job === 'builder' && !enemy && !leader) {   // 大工：壊れた城壁、次に巣を直す
      let near = 150;
      for (const [k, w] of broken) {
        if (w.owner !== c.s.owner) continue;
        const [x, y] = k.split(',').map(Number), d = Math.hypot(x + 0.5 - c.x, y + 0.5 - c.y);
        if (d < near) { near = d; repair = { k, w, x: x + 0.5, y: y + 0.5 }; }
      }
      if (repair && near < 3) {
        if (!pixels.has(repair.k)) {
          pixels.set(repair.k, repair.w.color); pixelOwner.set(repair.k, repair.w.owner); dirty = true;
          broadcast({ type: 'draw', pts: [repair.k.split(',').map(Number)], color: repair.w.color, owner: repair.w.owner });
        }
        broken.delete(repair.k);
      } else if (!repair && c.s.nest > 0 && c.s.nest < c.s.nestMax && dist(c, c.s) < 8) c.s.nest = Math.min(c.s.nestMax, c.s.nest + dt * 4);
    }
    if (leader) {   // 集合中はついていくことに専念し、近くに来たら待つ
      waiting = !enemy && dist(c, leader) <= 6;
      target = enemy && dist(c, leader) <= 20 ? enemy : waiting ? null : leader;
    }
    else if (raid) target = enemy || nest || (dist(c, raid) > 12 ? raid : null);
    else if (repair) target = repair;
    else if (farm) target = farm;
    else if (craft) target = craft;
    else if (job === 'builder' && !enemy && c.s.nest > 0 && c.s.nest < c.s.nestMax) target = c.s;
    else if (job === 'guard' && !enemy && c.s.nest > 0 && dist(c, c.s) > 14) target = c.s;
    else if (temper === 'timid' && enemy) target = { x: c.x * 2 - enemy.x, y: c.y * 2 - enemy.y }; // 逃げる
    else if (!enemy && c.s.nest > 0 && (villages.has(c.s.id)
      ? !atHome && !nest && !meal
      : dist(c, c.s) > (nest ? range + 35 : range))) target = c.s;

    c.detour = (c.detour || 0) - dt;
    if (c.detour > 0) target = null;
    if (target) {
      const d = dist(c, target) || 1;
      c.vx = (target.x - c.x) / d; c.vy = (target.y - c.y) / d;
    } else if (waiting) {
      c.vx = c.vy = 0;
    } else if (c.turn <= 0) {
      const a = Math.random() * Math.PI * 2;
      c.vx = Math.cos(a); c.vy = Math.sin(a); c.turn = 1 + Math.random() * 2;
    }
    for (const o of creatures.values()) {
      if (o === c || o.s !== c.s || Math.abs(o.x - c.x) >= 3 || Math.abs(o.y - c.y) >= 3) continue;
      const d = dist(c, o);
      if (d >= 3) continue;
      const a = d ? Math.atan2(c.y - o.y, c.x - o.x) : Math.random() * Math.PI * 2;
      const push = V.move(isSolid, c, Math.cos(a) * dt * 8, Math.sin(a) * dt * 8);
      c.x = push.x; c.y = push.y;
    }

    const atk = c.s.st.atk * (1 + (c.level - 1) * 0.25) * (job === 'soldier' ? 1.4 : 1);
    if (!target || dist(c, target) > 1.5) {
      // 村の中にいて戦いも集合もないときは、城壁の内側で暮らす
      // 村の外の畑へ向かうときは、自分の城壁を通り抜ける
      const outing = farm && !village?.inside.has(Math.floor(farm.x) + ',' + Math.floor(farm.y));
      const stay = atHome && !enemy && !nest && !leader && !repair && !raid && !outing;
      const pace = c.s.st.speed * (marching ? 2 : 1) * dt;
      const next = V.move(stay ? isSolid : solid, c, c.vx * pace, c.vy * pace);
      c.x = next.x; c.y = next.y;
      if (next.blocked.length) {
        if (!target) c.turn = 0;
        // こうげき的な生き物と集合中の生き物は、道をふさぐ壁をかじる
        else if ((temper === 'aggressive' || leader || raid) && c.cool <= 0) {
          c.cool = 1;
          if (pixels.has(next.blocked[0])) damageWall(next.blocked[0], atk, c.s.owner);
        } else if (temper !== 'aggressive' && !leader && !raid) {
          const a = Math.random() * Math.PI * 2;
          c.vx = Math.cos(a); c.vy = Math.sin(a); c.detour = c.turn = 1;
        }
      }
    }

    if (enemy && c.cool <= 0 && dist(c, enemy) < 4 && V.canSee(solid, c, enemy)) {
      enemy.hp -= atk * (enemy.job === 'guard' ? 0.6 : 1); c.cool = 0.8;
      if (enemy.hp <= 0) { creatures.delete(enemy.id); score(c.s.owner, 'kills'); gainXp(c, 3); c.hp = Math.min(c.max, c.hp + 25); }
    } else if (nest && c.cool <= 0 && dist(c, nest) < 5 && V.canSee(solid, c, nest)) {
      nest.nest -= atk; c.cool = 1;
      if (nest.nest <= 0) { dirty = true; score(c.s.owner, 'broken'); news(`${c.s.title} が ${nest.title} の巣を壊した！`); }
    }
    const i = food.findIndex(f => dist(c, f) < 2.5 && V.canSee(solid, c, f));
    if (i >= 0) {
      food.splice(i, 1);
      c.hp = Math.min(c.max, c.hp + 25);
      gainXp(c, 1);
      if (c.s.nest > 0 && c.s.level < 5 && ++c.s.growth >= c.s.level * 10) {
        c.s.growth = 0; c.s.level++;
        c.s.nestMax += 100; c.s.nest = c.s.nestMax;
        news(`${c.s.title} の巣がレベル${c.s.level}に成長した！`);
      }
    }
  }

  // 巣も生き残りもなくなった種は絶滅
  for (const s of species.values()) {
    if (s.nest > 0 || [...creatures.values()].some(c => c.s === s)) continue;
    species.delete(s.id);
    dirty = true;
    broadcast({ type: 'extinct', id: s.id });
    news(`${s.name} の「${s.title}」が絶滅した…`);
  }
}

// --- 世界の送信：相手の画面の近くだけを送る ---
const VIEW_DEFAULT = 600;   // 画面の範囲が届いていないときの半径
const VIEW_MAX = 2500;
const GUARD_RADIUS = 60;    // 自分の巣のまわりの敵は、画面の外でも送る（敵襲の知らせ用）
const MAP_EVERY = 5;        // 戦況図は全体を送るかわりに、回数を 1/5 にする
const BACKLOG = 65536;      // 受け取りが追いつかない端末には、その回を送らない

function setView(ws, m) {
  if (!isCoord(m.x) || !isCoord(m.y)) return;
  const half = v => Number.isFinite(v) ? Math.max(20, Math.min(VIEW_MAX, v)) : VIEW_DEFAULT;
  const map = m.map === true;
  if (map && !ws.view?.map) ws.mapWait = 0;   // 開いた直後はすぐ全体を送る
  ws.view = { x: m.x, y: m.y, hw: half(m.hw), hh: half(m.hh), map };
}

function sendWorld() {
  const count = new Map();
  const rows = [...creatures.values()].map(c => {
    count.set(c.s.id, (count.get(c.s.id) || 0) + 1);
    return { x: c.x, y: c.y, owner: c.s.owner,
      json: JSON.stringify([c.id, c.s.id, +c.x.toFixed(1), +c.y.toFixed(1), c.hp / c.max, c.level, JOBS.indexOf(c.job || 'none'), c.job === 'farmer' ? c.carry || 0 : 0]) };
  });
  const head = JSON.stringify([...species.values()].map(s => [s.id, Math.max(0, s.nest), s.nestMax, s.level, count.get(s.id) || 0]));
  const growth = JSON.stringify([...fields.values()].map(f => [f.id, +(f.growth / GROW_TIME).toFixed(2)]));
  const fed = gifts.splice(0);
  const nests = [...species.values()].filter(s => s.nest > 0);
  for (const [ws, p] of players) {
    if (ws.readyState !== 1 || ws.bufferedAmount > BACKLOG) continue;
    const v = ws.view || { x: p.x, y: p.y, hw: VIEW_DEFAULT, hh: VIEW_DEFAULT };
    if (v.map && (ws.mapWait = (ws.mapWait ?? 0) - 1) >= 0) continue;
    if (v.map) ws.mapWait = MAP_EVERY - 1;
    const inView = (x, y) => Math.abs(x - v.x) <= v.hw && Math.abs(y - v.y) <= v.hh;
    const mine = nests.filter(s => s.owner === p.owner);
    const list = rows.filter(r => v.map || r.owner === p.owner || inView(r.x, r.y) ||
      mine.some(s => Math.abs(r.x - s.x) <= GUARD_RADIUS && Math.abs(r.y - s.y) <= GUARD_RADIUS));
    const near = v.map ? [] : food.filter(f => inView(f.x, f.y)).map(f => [Math.round(f.x), Math.round(f.y)]);
    ws.send(`{"type":"world","species":${head},"creatures":[${list.map(r => r.json).join()}],"fields":${growth},"gifts":${JSON.stringify(fed.filter(([x, y]) => inView(x, y)))},"food":${JSON.stringify(near)}}`);
  }
}

let frame = 0;
setInterval(() => {
  tick(0.1);
  if (++frame % 2 === 0) sendWorld();
}, 100);

// --- 保存（Supabase。環境変数がなければ手元のファイル） ---
const SB_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SB_KEY = process.env.SUPABASE_SECRET_KEY || '';
if (!SB_URL !== !SB_KEY) { console.error('SUPABASE_URL と SUPABASE_SECRET_KEY は両方設定してください'); process.exit(1); }

async function supabase(query, options = {}) {
  const headers = { apikey: SB_KEY, 'Content-Type': 'application/json', ...options.headers };
  if (SB_KEY.startsWith('eyJ')) headers.Authorization = `Bearer ${SB_KEY}`; // 旧 service_role キー
  const res = await fetch(`${SB_URL}/rest/v1/pixel_eco${query}`, { ...options, headers, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`Supabase ${res.status}: ${await res.text()}`);
  return res;
}
const fileOf = key => path.join(__dirname, `data-${key}.json`);
const saved = {};   // 前回保存した内容（変化がなければ書かない）

async function loadKey(key) {
  let value = null;
  if (SB_URL) {
    const rows = await (await supabase(`?key=eq.${key}&select=value`)).json();
    if (rows.length) value = rows[0].value;
  } else if (fs.existsSync(fileOf(key))) value = JSON.parse(fs.readFileSync(fileOf(key), 'utf8'));
  return value;
}

async function saveKey(key, value) {
  const json = JSON.stringify(value);
  if (saved[key] === json) return;
  if (SB_URL) await supabase('?on_conflict=key', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify({ key, value, updated_at: new Date().toISOString() })
  });
  else fs.writeFileSync(fileOf(key), json);
  saved[key] = json;
}

let ready = false;
let queue = Promise.resolve();   // 保存は順番に実行する
function enqueue(job) {
  if (ready) queue = queue.then(job).catch(e => console.error('保存に失敗:', e.message));
  return queue;
}
const saveAccounts = () => enqueue(() => saveKey('accounts', [...accounts.values()]));
const saveWorld = () => {
  enqueue(() => saveKey('world', {
    nextId,
    species: [...species.values()],
    creatures: [...creatures.values()].map(c => ({ ...c, s: c.s.id })),
    broken: [...broken],
    fields: [...fields.values()],
    social: social.save(),
    moderation: mod.save()
  }));
  return enqueue(async () => {
    if (!pixelsChanged) return;
    pixelsChanged = false;
    try { await saveKey('pixels', Array.from(pixels, ([k, c]) => [k, c, pixelOwner.get(k) || 0])); }
    catch (e) { pixelsChanged = true; throw e; }
  });
};

async function loadAll() {
  const [list, world, dots] = await Promise.all(['accounts', 'world', 'pixels'].map(loadKey));
  for (const a of list || []) { accounts.set(a.name, a); byId.set(a.id, a); nextId = Math.max(nextId, a.id + 1); for (const h of a.tokens || []) sessions.set(h, a); }
  if (world) {
    nextId = Math.max(nextId, world.nextId);
    for (const s of world.species) species.set(s.id, s);
    for (const [k, w] of world.broken || []) broken.set(k, w);
    for (const f of world.fields || []) fields.set(f.id, f);
    social.load(world.social);
    mod.load(world.moderation);
    for (const c of world.creatures) if (species.has(c.s)) creatures.set(c.id, { ...c, s: species.get(c.s) });
  }
  for (const [k, c, o] of dots || []) { pixels.set(k, c); if (o) pixelOwner.set(k, o); }
  ready = true;
}

const server = http.createServer((req, res) => {
  if (req.url.split('?')[0] !== '/') { res.writeHead(404); return res.end(); }
  fs.readFile(path.join(__dirname, 'index.html'), (err, html) => {
    if (err) { res.writeHead(500); return res.end('index.html not found'); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
});

const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });

function broadcast(data, except) {
  const msg = JSON.stringify(data);
  for (const ws of players.keys()) {
    if (ws !== except && ws.readyState === 1) ws.send(msg);
  }
}

function handle(ws, m) {
  if (mod.flood(ws)) return;
  let p = players.get(ws);

  if (m.type === 'auth') {
    if (p || ws.busy) return;
    ws.busy = true;
    login(ws, m).catch(e => console.error('Auth Error:', e.message)).finally(() => ws.busy = false);
    return;
  }
  if (!p) return;
  if (mod.handle(ws, p, m, () => social.all())) return;

  if (m.type === 'nest') {
    const error = createNest(p, m);
    ws.send(JSON.stringify(error ? { type: 'news', text: error } : { type: 'nestOk' }));
  } else if (m.type === 'edit') {
    editSpecies(p, m);
  } else if (m.type === 'field') {
    const error = createField(p, m);
    if (error) ws.send(JSON.stringify({ type: 'news', text: error }));
  } else if (m.type === 'fieldDelete') {
    if (fields.get(m.id)?.owner === p.owner) { fields.delete(m.id); broadcast({ type: 'fields', list: publicFields() }); }
  } else if (m.type === 'attack') {
    const mine = [...species.values()].filter(s => s.owner === p.owner);
    if (!m.stop && (!isCoord(m.x) || !isCoord(m.y) || !mine.length)) return;
    // 遠いほど、行き着くまでの時間を足す
    if (!m.stop) {   // 出撃すると初心者保護は終わる
      const a = byId.get(p.owner);
      if (mod.shield(p.owner) === '初心者保護') { a.fought = true; saveAccounts(); }
    }
    for (const s of mine) s.attack = m.stop ? null : { x: m.x, y: m.y, until: Date.now() + ATTACK_TIME + dist(s, m) / Math.max(5, s.st.speed * 2) * 1000 };
    ws.send(JSON.stringify({ type: 'attack', at: mine[0]?.attack || null }));
  } else if (m.type === 'feed') {
    ws.send(JSON.stringify({ type: 'news', text: feed(p) }));
  } else if (social.handle(ws, p, m)) {
    return;
  } else if (m.type === 'job') {
    const c = creatures.get(m.id);
    if (c && c.s.owner === p.owner && JOBS.includes(m.job)) c.job = m.job;
  } else if (m.type === 'respawn') {
    const at = spawnPoint(p.owner);
    p.x = at.x; p.y = at.y;
    ws.send(JSON.stringify({ type: 'spawn', ...at }));
  } else if (m.type === 'rally') {
    p.rally = Date.now() + 10000;
  } else if (m.type === 'view') {
    setView(ws, m);
  } else if (m.type === 'move' && isCoord(m.x) && isCoord(m.y)) {
    // 瞬間移動した直後は拾えない
    const near = Math.abs(m.x - p.x) < 12 && Math.abs(m.y - p.y) < 12;
    p.x = m.x; p.y = m.y;
    if (near) pickUp(p);
    broadcast({ type: 'move', id: p.id, x: p.x, y: p.y }, ws);
  } else if (m.type === 'delete') {
    deleteSpecies(p, m);
  } else if (m.type === 'logout') {
    for (const [t, a] of sessions) if (a.id === p.owner) sessions.delete(t);
    const a = byId.get(p.owner);
    if (a) { a.tokens = []; saveAccounts(); }
  } else if (m.type === 'sprite') {
    const sprite = cleanSprite(m.sprite);
    if (!sprite) return;
    p.sprite = sprite;
    const a = byId.get(p.owner);
    if (a) a.sprite = sprite;
    broadcast({ type: 'sprite', id: p.id, sprite }, ws);
  } else if (m.type === 'draw') {
    if (!Array.isArray(m.pts) || m.pts.length > 200) return;
    if (m.color !== null && !isInk(m.color)) return;
    if (mod.frozen(p.owner)) return ws.send(JSON.stringify({ type: 'revert', frozen: true, pts: m.pts.filter(Array.isArray).map(([x, y]) => [x, y, pixels.get(x + ',' + y) || null, pixelOwner.get(x + ',' + y) || 0]) }));
    const now = Date.now();
    if (now - ws.windowStart > 1000) { ws.windowStart = now; ws.dots = 0; }
    ws.dots += m.pts.length;
    if (ws.dots > MAX_DOTS_PER_SEC) return;

    const applied = [], rejected = [];
    let empty = false;
    const { limit } = inkOf(p.owner);
    for (const pt of m.pts) {
      if (!Array.isArray(pt) || !isCell(pt[0]) || !isCell(pt[1])) continue;
      const key = pt[0] + ',' + pt[1];
      // 他人の線は消せない・塗れない。他人の村の中には描けない
      const holder = pixelOwner.get(key);
      if (locked(key, p.owner) || (holder && holder !== p.owner) || (m.color !== null && (insideOther(key, p.owner) || nearNest(pt[0], pt[1], p.owner)))) {
        rejected.push([pt[0], pt[1], pixels.get(key) || null, holder || 0]);
        continue;
      }
      if (m.color !== null && !holder && inkUsed.get(p.owner) >= limit) {   // インク切れ
        rejected.push([pt[0], pt[1], pixels.get(key) || null, 0]);
        empty = true;
        continue;
      }
      const had = V.blocks(pixels, key);
      if (m.color === null) pixels.delete(key);
      else if (pixels.has(key) || pixels.size < MAX_PIXELS) pixels.set(key, m.color);
      else continue;
      if (m.color === null) pixelOwner.delete(key); else pixelOwner.set(key, p.owner);
      broken.delete(key);
      wallDamage.delete(key);
      if (had !== V.blocks(pixels, key)) touched(key, !had);   // 色の塗り替えは影響なし
      applied.push([pt[0], pt[1]]);
    }
    if (applied.length) broadcast({ type: 'draw', pts: applied, color: m.color, owner: p.owner }, ws);
    if (rejected.length) ws.send(JSON.stringify({ type: 'revert', pts: rejected, empty }));
  }
}

wss.on('connection', (ws, req) => {
  // Renderでは前に中継サーバーが入るので、利用者のIPは CF-Connecting-IP か X-Forwarded-For の先頭
  ws.ip = String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0].trim();
  mod.connect(ws);
  ws.alive = true;
  ws.windowStart = 0;
  ws.dots = 0;
  ws.on('pong', () => ws.alive = true);
  ws.on('error', e => console.error('WS Error:', e.message));
  ws.on('message', raw => {
    try { handle(ws, JSON.parse(raw.toString())); }
    catch (e) { console.error('Message Error:', e.message); }
  });
  ws.on('close', () => {
    const p = players.get(ws);
    if (!p) return;
    players.delete(ws);
    mod.left(p.owner);
    broadcast({ type: 'leave', id: p.id });
  });
});

// 応答のない接続を切断（残像プレイヤー防止）
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false;
    ws.ping();
  }
}, 30000);

// 読み込みに失敗したら起動しない（空のデータで上書きしないため）
loadAll().then(() => {
  setInterval(saveAccounts, 5000);
  setInterval(saveWorld, 30000);
  server.listen(PORT, () => console.log(`Pixel Eco server listening on port ${PORT} (保存先: ${SB_URL ? 'Supabase' : 'ファイル'})`));
}).catch(e => { console.error('読み込みに失敗:', e.message); process.exit(1); });

// 再デプロイやスリープの直前に保存する
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, async () => {
  saveAccounts();
  await saveWorld();
  process.exit(0);
});
