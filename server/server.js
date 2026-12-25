const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const GRID_W = 120;
const GRID_H = 80;

// 共有キャンバスのピクセル配列 (null または HEXカラー文字列)
const canvasPixels = new Array(GRID_W * GRID_H).fill(null);

// ゲーム状態
let nextId = 1;
const nests = new Map();      // id -> nest
const units = new Map();      // id -> unit
const rankings = new Map();   // ownerName -> { owner, wins, kills, bossCount }
const battleLogs = [];

const ELEM_NAMES = {
  fire: 'ほのお',
  water: 'みず',
  grass: 'くさ',
  electric: 'でんき',
  dark: 'やみ',
  normal: 'ノーマル'
};

// 属性相性
function getMultiplier(atk, def) {
  if (atk === 'fire' && def === 'grass') return 1.6;
  if (atk === 'grass' && def === 'water') return 1.6;
  if (atk === 'water' && def === 'fire') return 1.6;
  if (atk === 'electric' && def === 'water') return 1.6;
  if (atk === 'dark' && def === 'normal') return 1.4;
  if (atk === 'grass' && def === 'fire') return 0.7;
  if (atk === 'water' && def === 'grass') return 0.7;
  if (atk === 'fire' && def === 'water') return 0.7;
  return 1.0;
}

function hexToRgb(hex) {
  const h = hex.replace('#', '');
  return {
    r: parseInt(h.substring(0, 2), 16),
    g: parseInt(h.substring(2, 4), 16),
    b: parseInt(h.substring(4, 6), 16)
  };
}

function classifyColor(hex) {
  const { r, g, b } = hexToRgb(hex);
  const max = Math.max(r, g, b);
  if (max < 75 || (r > 90 && b > 90 && g < 80)) return 'dark';
  if (r > 180 && g > 170 && b < 110) return 'electric';
  if (r > g + 35 && r > b + 35) return 'fire';
  if (b > r + 25 && b > g + 10) return 'water';
  if (g > r + 20 && g > b + 15) return 'grass';
  return 'normal';
}

// ピクセル配列から属性とステータスを自動解析
function analyzeSprite(pixels, w, h) {
  const colorCounts = { fire: 0, water: 0, grass: 0, electric: 0, dark: 0, normal: 0 };
  let filled = 0;
  let edgeCount = 0;

  const isFilled = (x, y) => {
    if (x < 0 || y < 0 || x >= w || y >= h) return false;
    return !!pixels[y * w + x];
  };

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const c = pixels[y * w + x];
      if (!c) continue;
      filled++;
      const elem = classifyColor(c);
      colorCounts[elem]++;

      if (
        !isFilled(x - 1, y) ||
        !isFilled(x + 1, y) ||
        !isFilled(x, y - 1) ||
        !isFilled(x, y + 1)
      ) {
        edgeCount++;
      }
    }
  }

  let element = 'normal';
  let maxCount = -1;
  for (const [k, v] of Object.entries(colorCounts)) {
    if (v > maxCount) {
      maxCount = v;
      element = k;
    }
  }

  const edgeRatio = filled > 0 ? edgeCount / filled : 0.5;
  const maxHp = Math.round(50 + filled * 1.4);
  const atk = Math.round(8 + edgeRatio * 24 + (element === 'fire' || element === 'dark' ? 4 : 0));
  const speed = Math.max(0.45, Math.min(2.2, 2.0 - filled * 0.012 + (element === 'electric' ? 0.35 : 0)));

  let role = 'バランス型';
  if (filled >= 65) role = '高HPタンク';
  else if (filled <= 24) role = '高速回避型';
  else if (edgeRatio >= 0.65) role = '攻撃特化';

  return {
    element,
    maxHp,
    atk,
    speed,
    role,
    filled,
    edgeRatio: Number(edgeRatio.toFixed(2))
  };
}

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Pixel Eco WebSocket Server is running!');
});

const wss = new WebSocketServer({ server });

function broadcast(data) {
  if (typeof wss === 'undefined') return;
  const msg = JSON.stringify(data);
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(msg);
  }
}

function addLog(text) {
  battleLogs.unshift({ text, time: new Date().toLocaleTimeString('ja-JP') });
  if (battleLogs.length > 40) battleLogs.pop();
  broadcast({ type: 'log', entry: battleLogs[0] });
}

function updateRanking(owner, deltaWins = 0, deltaKills = 0, isBoss = false) {
  if (!rankings.has(owner)) {
    rankings.set(owner, { owner, wins: 0, kills: 0, bossCount: 0 });
  }
  const r = rankings.get(owner);
  r.wins += deltaWins;
  r.kills += deltaKills;
  if (isBoss) r.bossCount += 1;
}

function spawnUnitFromNest(nest) {
  const id = 'u' + nextId++;
  const unit = {
    id,
    nestId: nest.id,
    owner: nest.owner,
    name: nest.name,
    element: nest.element,
    role: nest.role,
    x: nest.x + nest.w / 2,
    y: nest.y + nest.h / 2,
    vx: (Math.random() - 0.5) * nest.speed * 2,
    vy: (Math.random() - 0.5) * nest.speed * 2,
    hp: nest.maxHp,
    maxHp: nest.maxHp,
    atk: nest.atk,
    speed: nest.speed,
    w: nest.w,
    h: nest.h,
    pixels: nest.pixels,
    wins: 0,
    isBoss: false,
    attackCooldown: 0
  };
  units.set(id, unit);
  return unit;
}

function createNest(owner, name, x, y, w, h, pixels) {
  const stats = analyzeSprite(pixels, w, h);
  const id = 'n' + nextId++;
  const nest = {
    id,
    owner: owner || 'ななし',
    name: name || `${ELEM_NAMES[stats.element]}の生き物`,
    x,
    y,
    w,
    h,
    pixels,
    element: stats.element,
    role: stats.role,
    maxHp: stats.maxHp,
    nestHp: stats.maxHp * 3,
    maxNestHp: stats.maxHp * 3,
    atk: stats.atk,
    speed: stats.speed,
    spawnTimer: 6
  };
  nests.set(id, nest);

  for (let py = 0; py < h; py++) {
    for (let px = 0; px < w; px++) {
      const c = pixels[py * w + px];
      const gx = x + px;
      const gy = y + py;
      if (c && gx >= 0 && gy >= 0 && gx < GRID_W && gy < GRID_H) {
        canvasPixels[gy * GRID_W + gx] = c;
      }
    }
  }

  spawnUnitFromNest(nest);
  addLog(`✨ ${nest.owner} が「${nest.name}」(${ELEM_NAMES[nest.element]} / ${nest.role}) を召喚！`);
  broadcast({ type: 'nest_created', nest });
  return nest;
}

function seedWild() {
  const samples = [
    { name: '炎スライム', color: '#ff4d4f', x: 18, y: 18 },
    { name: '水クラゲ', color: '#1890ff', x: 88, y: 20 },
    { name: '草リーフ', color: '#52c41a', x: 24, y: 56 },
    { name: '雷ピコ', color: '#fadb14', x: 86, y: 54 }
  ];
  samples.forEach((s) => {
    const w = 6;
    const h = 6;
    const pixels = new Array(w * h).fill(null);
    for (let y = 1; y < 5; y++) {
      for (let x = 1; x < 5; x++) pixels[y * w + x] = s.color;
    }
    pixels[0 * w + 2] = s.color;
    pixels[0 * w + 3] = s.color;
    createNest('野生', s.name, s.x, s.y, w, h, pixels);
  });
}

// wss 初期化後に初期データを生成
seedWild();

wss.on('connection', (ws) => {
  ws.send(JSON.stringify({
    type: 'init',
    gridW: GRID_W,
    gridH: GRID_H,
    pixels: canvasPixels,
    nests: Array.from(nests.values()),
    units: Array.from(units.values()),
    logs: battleLogs,
    rankings: Array.from(rankings.values()).sort((a, b) => b.wins - a.wins).slice(0, 10)
  }));

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'draw') {
        const { x, y, color } = msg;
        if (x >= 0 && y >= 0 && x < GRID_W && y < GRID_H) {
          canvasPixels[y * GRID_W + x] = color || null;
          broadcast({ type: 'draw', x, y, color });
        }
      } else if (msg.type === 'summon') {
        const { owner, name, x, y, w, h, pixels } = msg;
        if (w > 0 && h > 0 && Array.isArray(pixels) && pixels.length === w * h) {
          createNest(owner, name, x, y, w, h, pixels);
        }
      } else if (msg.type === 'clear_all') {
        canvasPixels.fill(null);
        nests.clear();
        units.clear();
        rankings.clear();
        battleLogs.length = 0;
        broadcast({ type: 'clear_all' });
        seedWild();
      }
    } catch (e) {
      console.error('WS Error:', e);
    }
  });
});

// メインゲームループ (20Hz)
const TICK = 1000 / 20;
let stateBroadcastCounter = 0;

setInterval(() => {
  const dt = 0.05;

  for (const nest of nests.values()) {
    nest.spawnTimer -= dt;
    if (nest.spawnTimer <= 0) {
      nest.spawnTimer = 9;
      let aliveFromNest = 0;
      for (const u of units.values()) if (u.nestId === nest.id) aliveFromNest++;
      if (aliveFromNest < 2) spawnUnitFromNest(nest);
    }
  }

  const unitList = Array.from(units.values());

  for (const u of unitList) {
    if (u.attackCooldown > 0) u.attackCooldown -= dt;
    if (Math.random() < 0.04) {
      const ang = Math.random() * Math.PI * 2;
      u.vx = Math.cos(ang) * u.speed;
      u.vy = Math.sin(ang) * u.speed;
    }
    u.x += u.vx * dt * 10;
    u.y += u.vy * dt * 10;
    if (u.x < 2) { u.x = 2; u.vx = Math.abs(u.vx); }
    if (u.y < 2) { u.y = 2; u.vy = Math.abs(u.vy); }
    if (u.x > GRID_W - 2) { u.x = GRID_W - 2; u.vx = -Math.abs(u.vx); }
    if (u.y > GRID_H - 2) { u.y = GRID_H - 2; u.vy = -Math.abs(u.vy); }
  }

  for (let i = 0; i < unitList.length; i++) {
    for (let j = i + 1; j < unitList.length; j++) {
      const a = unitList[i];
      const b = unitList[j];
      if (!units.has(a.id) || !units.has(b.id)) continue;
      if (a.nestId === b.nestId) continue;

      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      if (dist < 4.5 && a.attackCooldown <= 0 && b.attackCooldown <= 0) {
        const multA = getMultiplier(a.element, b.element);
        const multB = getMultiplier(b.element, a.element);
        const dmgA = Math.round(a.atk * multA * (a.isBoss ? 1.5 : 1));
        const dmgB = Math.round(b.atk * multB * (b.isBoss ? 1.5 : 1));

        b.hp -= dmgA;
        a.hp -= dmgB;
        a.attackCooldown = 0.7;
        b.attackCooldown = 0.7;

        if (b.hp <= 0) {
          units.delete(b.id);
          a.wins += 1;
          a.hp = Math.min(a.maxHp, a.hp + 20);
          let becameBoss = false;
          if (!a.isBoss && a.wins >= 3) {
            a.isBoss = true;
            a.maxHp = Math.round(a.maxHp * 1.8);
            a.hp = a.maxHp;
            becameBoss = true;
            addLog(`👑 ${a.owner} の「${a.name}」がヌシ（レイドボス）に進化！`);
          } else {
            addLog(`⚔️ 「${a.name}」が「${b.name}」を撃破！(${ELEM_NAMES[a.element]})`);
          }
          updateRanking(a.owner, 1, 1, becameBoss);
        } else if (a.hp <= 0) {
          units.delete(a.id);
          b.wins += 1;
          b.hp = Math.min(b.maxHp, b.hp + 20);
          let becameBoss = false;
          if (!b.isBoss && b.wins >= 3) {
            b.isBoss = true;
            b.maxHp = Math.round(b.maxHp * 1.8);
            b.hp = b.maxHp;
            becameBoss = true;
            addLog(`👑 ${b.owner} の「${b.name}」がヌシ（レイドボス）に進化！`);
          } else {
            addLog(`⚔️ 「${b.name}」が「${a.name}」を撃破！(${ELEM_NAMES[b.element]})`);
          }
          updateRanking(b.owner, 1, 1, becameBoss);
        }
      }
    }
  }

  for (const u of units.values()) {
    if (u.attackCooldown > 0) continue;
    for (const nest of nests.values()) {
      if (nest.id === u.nestId) continue;
      const dist = Math.hypot(u.x - (nest.x + nest.w / 2), u.y - (nest.y + nest.h / 2));
      if (dist < 5.5) {
        nest.nestHp -= Math.round(u.atk * 0.6);
        u.attackCooldown = 1.0;
        if (nest.nestHp <= 0) {
          nests.delete(nest.id);
          addLog(`💥 ${u.owner} の「${u.name}」が ${nest.owner} の巣「${nest.name}」を破壊！`);
          updateRanking(u.owner, 2, 0, false);
          broadcast({ type: 'nest_destroyed', nestId: nest.id });
        }
        break;
      }
    }
  }

  stateBroadcastCounter++;
  if (stateBroadcastCounter >= 2) {
    stateBroadcastCounter = 0;
    broadcast({
      type: 'state',
      units: Array.from(units.values()).map((u) => ({
        id: u.id,
        nestId: u.nestId,
        owner: u.owner,
        name: u.name,
        element: u.element,
        x: u.x,
        y: u.y,
        hp: u.hp,
        maxHp: u.maxHp,
        w: u.w,
        h: u.h,
        pixels: u.pixels,
        wins: u.wins,
        isBoss: u.isBoss
      })),
      nests: Array.from(nests.values()).map((n) => ({
        id: n.id,
        nestHp: n.nestHp,
        maxNestHp: n.maxNestHp
      })),
      rankings: Array.from(rankings.values()).sort((a, b) => b.wins - a.wins).slice(0, 10)
    });
  }
}, TICK);

server.listen(PORT, () => {
  console.log(`Pixel Eco server listening on port ${PORT}`);
});
