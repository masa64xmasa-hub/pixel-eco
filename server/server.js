const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const LIMIT = 1000000;          // 座標の上限（実質無限）
const MAX_PIXELS = 200000;      // メモリ保護のための総ドット数上限
const MAX_SPRITE = 24;
const MAX_DOTS_PER_SEC = 20000;  // 1接続あたりの描画量制限

const pixels = new Map();       // "x,y" -> color
const players = new Map();      // ws -> player
let nextId = 1;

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
const owners = new Map();     // 秘密キー -> 公開ID
let food = [];
const MAX_NESTS = 3, MAX_SPECIES = 60, MAX_CREATURES = 300;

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
const cleanTitle = t => (typeof t === 'string' && t.trim().slice(0, 12)) || '名もなき種';

function editSpecies(p, m) {
  const s = species.get(m.id);
  if (!s || s.owner !== p.owner) return;
  s.title = cleanTitle(m.title);
  s.temper = pick(TEMPERS, m.temper, s.temper);
  s.range = pick(RANGES, m.range, s.range);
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
    if (c && pixels.get(key) === c) { pixels.delete(key); erased.push([x, y]); }
  });
  for (let i = 0; i < erased.length; i += 200)
    broadcast({ type: 'draw', pts: erased.slice(i, i + 200), color: null });
}

function createNest(p, m) {
  const sprite = cleanSprite(m.sprite);
  if (!sprite || !isCoord(m.x) || !isCoord(m.y) || !sprite.data.some(c => c)) return;
  const mine = [...species.values()].filter(s => s.owner === p.owner).length;
  if (mine >= MAX_NESTS || species.size >= MAX_SPECIES) return 'これ以上は巣を作れません（1人3種まで）。';
  const nestSprite = m.nestSprite ? cleanSprite(m.nestSprite, 40) : null;
  const type = pick(TYPES, m.kind, 'tough'), t = TYPES[type], base = stats(sprite);
  const st = { hp: Math.round(base.hp * t.hp), atk: base.atk * t.atk, speed: base.speed * t.speed };
  const s = { id: nextId++, title: cleanTitle(m.title), nestSprite, type,
    temper: pick(TEMPERS, m.temper, 'normal'), range: pick(RANGES, m.range, 'normal'), owner: p.owner, name: p.name, x: m.x, y: m.y, sprite, st,
    nest: st.hp * 4, nestMax: st.hp * 4, level: 1, growth: 0, birth: 10, grain: 0 };
  species.set(s.id, s);
  eraseSource(sprite, m.bodyAt);
  eraseSource(nestSprite, m.nestAt);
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
    if (s.grain <= 0 && food.length < 400) {
      s.grain = 2.5;
      const a = Math.random() * Math.PI * 2, r = 8 + Math.random() * (RANGES[s.range] - 5);
      food.push({ x: s.x + Math.cos(a) * r, y: s.y + Math.sin(a) * r });
    }
    if (s.birth <= 0) {
      s.birth = TYPES[s.type].birth;
      let pop = 0;
      for (const c of creatures.values()) if (c.s === s) pop++;
      if (pop < 2 + s.level + TYPES[s.type].pop) spawn(s);
    }
  }

  const rallies = new Map();
  for (const p of players.values()) if (p.rally > now) rallies.set(p.owner, p);

  for (const c of creatures.values()) {
    c.hp -= dt * 0.8; // 空腹
    c.cool -= dt; c.turn -= dt;
    if (c.hp <= 0) { creatures.delete(c.id); continue; }

    // 近くの敵 > 敵の巣 > エサ の順に狙う
    const temper = c.s.temper, range = RANGES[c.s.range], leader = rallies.get(c.s.owner);
    let enemy = null, nest = null, meal = null, best = TEMPERS[temper];
    for (const o of creatures.values()) {
      const d = dist(c, o);
      if (o.s.owner !== c.s.owner && d < best) { enemy = o; best = d; }
    }
    // おだやか・おくびょうは、集合中でなければ巣を襲わない
    if (!enemy && (leader || temper === 'normal' || temper === 'aggressive')) for (const s of species.values()) {
      if (s.owner !== c.s.owner && s.nest > 0 && dist(c, s) < (temper === 'aggressive' ? 35 : 20)) { nest = s; break; }
    }
    if (!enemy && !nest) {
      best = 25;
      for (const f of food) { const d = dist(c, f); if (d < best) { meal = f; best = d; } }
    }

    let target = enemy || nest || meal;
    if (leader && dist(c, leader) > 6) target = leader;
    else if (temper === 'timid' && enemy) target = { x: c.x * 2 - enemy.x, y: c.y * 2 - enemy.y }; // 逃げる
    else if (!enemy && c.s.nest > 0 && dist(c, c.s) > (nest ? range + 35 : range)) target = c.s;

    if (target) {
      const d = dist(c, target) || 1;
      c.vx = (target.x - c.x) / d; c.vy = (target.y - c.y) / d;
    } else if (c.turn <= 0) {
      const a = Math.random() * Math.PI * 2;
      c.vx = Math.cos(a); c.vy = Math.sin(a); c.turn = 1 + Math.random() * 2;
    }
    if (!target || dist(c, target) > 1.5) {
      c.x += c.vx * c.s.st.speed * dt;
      c.y += c.vy * c.s.st.speed * dt;
    }

    const atk = c.s.st.atk * (1 + (c.level - 1) * 0.25);
    if (enemy && c.cool <= 0 && dist(c, enemy) < 4) {
      enemy.hp -= atk; c.cool = 0.8;
      if (enemy.hp <= 0) { creatures.delete(enemy.id); gainXp(c, 3); c.hp = Math.min(c.max, c.hp + 25); }
    } else if (nest && c.cool <= 0 && dist(c, nest) < 5) {
      nest.nest -= atk; c.cool = 1;
      if (nest.nest <= 0) news(`${c.s.title} が ${nest.title} の巣を壊した！`);
    }
    const i = food.findIndex(f => dist(c, f) < 2.5);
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
    broadcast({ type: 'extinct', id: s.id });
    news(`${s.name} の「${s.title}」が絶滅した…`);
  }
}

let frame = 0;
setInterval(() => {
  tick(0.1);
  if (++frame % 2) return;
  broadcast({
    type: 'world',
    species: [...species.values()].map(s => [s.id, Math.max(0, s.nest), s.nestMax, s.level]),
    creatures: [...creatures.values()].map(c => [c.id, c.s.id, +c.x.toFixed(1), +c.y.toFixed(1), c.hp / c.max, c.level]),
    food: food.map(f => [Math.round(f.x), Math.round(f.y)])
  });
}, 100);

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
  let p = players.get(ws);

  if (m.type === 'hello') {
    const sprite = cleanSprite(m.sprite);
    if (p || !sprite || !isCoord(m.x) || !isCoord(m.y)) return;
    if (typeof m.key !== 'string' || m.key.length > 40) return;
    if (!owners.has(m.key)) owners.set(m.key, nextId++);
    p = { owner: owners.get(m.key), rally: 0, id: nextId++, name: cleanName(m.name), x: m.x, y: m.y, sprite };
    ws.send(JSON.stringify({
      type: 'welcome',
      owner: p.owner,
      species: [...species.values()].map(publicSpecies),
      pixels: Array.from(pixels, ([k, c]) => [...k.split(',').map(Number), c]),
      players: Array.from(players.values())
    }));
    players.set(ws, p);
    broadcast({ type: 'join', player: p }, ws);
    return;
  }
  if (!p) return;

  if (m.type === 'nest') {
    const error = createNest(p, m);
    if (error) ws.send(JSON.stringify({ type: 'news', text: error }));
  } else if (m.type === 'edit') {
    editSpecies(p, m);
  } else if (m.type === 'rally') {
    p.rally = Date.now() + 10000;
  } else if (m.type === 'move' && isCoord(m.x) && isCoord(m.y)) {
    p.x = m.x; p.y = m.y;
    broadcast({ type: 'move', id: p.id, x: p.x, y: p.y }, ws);
  } else if (m.type === 'name') {
    p.name = cleanName(m.name);
    broadcast({ type: 'name', id: p.id, name: p.name }, ws);
  } else if (m.type === 'sprite') {
    const sprite = cleanSprite(m.sprite);
    if (!sprite) return;
    p.sprite = sprite;
    broadcast({ type: 'sprite', id: p.id, sprite }, ws);
  } else if (m.type === 'draw') {
    if (!Array.isArray(m.pts) || m.pts.length > 200) return;
    if (m.color !== null && !isColor(m.color)) return;
    const now = Date.now();
    if (now - ws.windowStart > 1000) { ws.windowStart = now; ws.dots = 0; }
    ws.dots += m.pts.length;
    if (ws.dots > MAX_DOTS_PER_SEC) return;

    const applied = [];
    for (const pt of m.pts) {
      if (!Array.isArray(pt) || !isCell(pt[0]) || !isCell(pt[1])) continue;
      const key = pt[0] + ',' + pt[1];
      if (m.color === null) pixels.delete(key);
      else if (pixels.has(key) || pixels.size < MAX_PIXELS) pixels.set(key, m.color);
      else continue;
      applied.push([pt[0], pt[1]]);
    }
    if (applied.length) broadcast({ type: 'draw', pts: applied, color: m.color }, ws);
  }
}

wss.on('connection', ws => {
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

server.listen(PORT, () => console.log(`Pixel Eco server listening on port ${PORT}`));
