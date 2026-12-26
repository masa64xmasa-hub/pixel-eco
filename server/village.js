// 当たり判定と村（城壁で囲まれた土地）の計算
const BODY = 1;          // 体の半径（3×3ドット。門や通路はこれ以上の幅が必要）
const MAX_AREA = 60000;  // 村の内側の最大ドット数
const MIN_AREA = 80;     // これより狭い囲いは村にしない
const WALL_DEPTH = 24;   // 城壁として扱う厚み（太いペンで重ね描きしても通り抜けられる）
const TIERS = [0, 100, 300, 700, 1500];   // 繁栄度がこの値で次の段階へ
const TIER_NAMES = ['集落', '村', '町', '城下町', '王都'];

const key = (x, y) => x + ',' + y;
const tier = prosper => TIERS.filter(t => prosper >= t).length;   // 1〜5
const NEAR4 = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const NEAR8 = [...NEAR4, [1, 1], [1, -1], [-1, 1], [-1, -1]];

// (x,y) に立ったときに体が重なる壁のドット
function hits(solid, x, y) {
  const out = [];
  for (let cy = Math.floor(y - BODY); cy <= Math.ceil(y + BODY) - 1; cy++)
    for (let cx = Math.floor(x - BODY); cx <= Math.ceil(x + BODY) - 1; cx++)
      if (solid(cx, cy)) out.push(key(cx, cy));
  return out;
}

// 少しずつ進み、壁に当たったら壁沿いに滑る。すでに重なっているドットからは抜け出せる。
function move(solid, pos, dx, dy) {
  let { x, y } = pos;
  const blocked = [];
  const steps = Math.max(1, Math.ceil(Math.max(Math.abs(dx), Math.abs(dy)) / 0.5));
  const free = (nx, ny) => {
    const now = new Set(hits(solid, x, y));
    const fresh = hits(solid, nx, ny).filter(k => !now.has(k));
    blocked.push(...fresh);
    return !fresh.length;
  };
  for (let i = 0; i < steps; i++) {
    if (free(x + dx / steps, y)) x += dx / steps;
    if (free(x, y + dy / steps)) y += dy / steps;
  }
  return { x, y, blocked };
}

// 2点の間に壁がないか
function canSee(solid, a, b) {
  const n = Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) * 2);
  for (let i = 1; i < n; i++)
    if (solid(Math.floor(a.x + (b.x - a.x) * i / n), Math.floor(a.y + (b.y - a.y) * i / n))) return false;
  return true;
}

// 巣の位置から塗りつぶし、外に漏れなければ村。漏れたら null
// 色の末尾が p のドットは「すり抜けブロック」。壁にも城壁にもならない
const blocks = (pixels, k) => pixels.has(k) && !String(pixels.get(k)).endsWith('p');

function findVillage(pixels, sx, sy, cache = []) {
  const start = [Math.floor(sx), Math.floor(sy)];
  if (blocks(pixels, key(...start))) return null;
  const known = cache.find(c => c.inside.has(key(...start)));
  if (known) return known.village;
  // 先に上下左右へ線を伸ばし、どれか壁に当たらなければ囲いはない（全部塗りつぶすより軽い）
  for (const [dx, dy] of NEAR4) {
    let n = 1;
    while (n <= 600 && !blocks(pixels, key(start[0] + dx * n, start[1] + dy * n))) n++;
    if (n > 600) return null;
  }
  const inside = new Set([key(...start)]), cells = [start], walls = new Set();
  for (let i = 0; i < cells.length; i++) {
    for (const [dx, dy] of NEAR4) {
      const x = cells[i][0] + dx, y = cells[i][1] + dy, k = key(x, y);
      if (blocks(pixels, k) || inside.has(k)) continue;
      inside.add(k); cells.push([x, y]);
      if (cells.length > MAX_AREA) { cache.push({ inside, village: null }); return null; }
    }
  }
  if (cells.length < MIN_AREA) return null;
  let edge = cells;
  for (let depth = 0; depth < WALL_DEPTH; depth++) {
    const next = [];
    for (const [cx, cy] of edge) for (const [dx, dy] of NEAR8) {
      const x = cx + dx, y = cy + dy, k = key(x, y);
      if (!blocks(pixels, k) || walls.has(k)) continue;
      walls.add(k); next.push([x, y]);
    }
    edge = next;
  }
  const village = { inside, cells, walls };
  cache.push({ inside, village });
  return village;
}

module.exports = { BODY, TIERS, TIER_NAMES, tier, blocks, hits, move, canSee, findVillage };
