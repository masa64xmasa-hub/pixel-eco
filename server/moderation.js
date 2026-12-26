// 秩序を保つ仕組み：言葉の制限、連投対策、保護期間、ブロック、通報、管理者の操作
const crypto = require('crypto');

const ADMINS = (process.env.ADMIN_NAMES || '').split(',').map(s => s.trim()).filter(Boolean);
const NG = ['死ね', 'しね', '殺す', 'ころす', 'きもい', 'ブス', 'くたばれ', 'fuck', 'shit',
  ...(process.env.NG_WORDS || '').split(',').filter(Boolean)];
const NEWBIE_MS = (process.env.NEWBIE_MINUTES ?? 30) * 60000;   // 登録したばかりの国を守る時間
const AWAY_MS = (process.env.AWAY_MINUTES ?? 5) * 60000;        // 抜けてからこの時間で留守の保護
const REGISTER_PER_DAY = +(process.env.REGISTER_PER_DAY ?? 3);  // 同じ回線から1日に作れる数
const CONNECT_PER_IP = 8, MESSAGES_PER_SEC = 150;

const hashIp = ip => crypto.createHash('sha256').update('pixel-eco:' + ip).digest('hex').slice(0, 24);

// 暴言を伏せ字に、個人情報になりそうなもの（URL・メール・電話番号）を消す
function clean(text) {
  let t = String(text).replace(/[\u0000-\u001f\u200b-\u200f\u202a-\u202e]/g, '');
  t = t.replace(/https?:\/\/\S+|www\.\S+/gi, '［URL］').replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '［メール］')
    .replace(/(?:[0-9０-９][-ー－\s]?){9,}[0-9０-９]/g, '［番号］');
  for (const w of NG) t = t.replace(new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), m => '＊'.repeat(m.length));
  return t;
}
const badName = name => clean(name) !== name || /管理者|運営|admin/i.test(name) && !ADMINS.includes(name);

module.exports = function moderation({ accounts, byId, players, news, purge, changed }) {
  let reports = [], log = [], bannedIps = [], nextReport = 1;
  const seen = new Map();        // 持ち主 -> 最後に接続していた時刻
  const registered = new Map();  // IP -> 登録した時刻の一覧
  const connections = new Map(); // IP -> 接続数

  const isAdmin = id => ADMINS.includes(byId.get(id)?.name);
  const send = (ws, m) => ws.readyState === 1 && ws.send(JSON.stringify(m));
  const tell = (ws, text) => send(ws, { type: 'news', text });
  const until = (id, field) => (byId.get(id)?.[field] || 0) > Date.now();

  // 保護中の国は、攻撃することも、されることもない
  function shield(id) {
    const a = byId.get(id);
    if (!a) return null;
    if (a.created && Date.now() - a.created < NEWBIE_MS && !a.fought) return '初心者保護';
    if ([...players.values()].some(p => p.owner === id)) { seen.set(id, Date.now()); return null; }
    return Date.now() - (seen.get(id) || 0) > AWAY_MS ? '留守中の保護' : null;
  }

  // 接続そのものの制限
  function connect(ws) {
    const n = (connections.get(ws.ip) || 0) + 1;
    connections.set(ws.ip, n);
    ws.on('close', () => connections.set(ws.ip, connections.get(ws.ip) - 1));
    if (n > CONNECT_PER_IP) ws.close();
  }
  function flood(ws) {
    const now = Date.now();
    if (now - (ws.since || 0) > 1000) { ws.since = now; ws.count = 0; }
    if (++ws.count <= MESSAGES_PER_SEC) return false;
    ws.close();
    return true;
  }

  function checkRegister(ws, name) {
    if (badName(name)) return 'その名前は使えません。';
    if (bannedIps.includes(hashIp(ws.ip))) return 'この回線からは登録できません。';
    const times = (registered.get(ws.ip) || []).filter(t => Date.now() - t < 86400000);
    if (times.length >= REGISTER_PER_DAY) return '同じ回線から作れるアカウントは1日3つまでです。';
    registered.set(ws.ip, [...times, Date.now()]);
    return null;
  }
  const banned = a => a.banned ? 'このアカウントは利用停止になっています。' : null;

  // 発言できるか。できなければ理由を返す
  function maySpeak(ws, p, text) {
    const a = byId.get(p.owner), now = Date.now();
    if (until(p.owner, 'muted')) return `発言停止中です（あと${Math.ceil((a.muted - now) / 60000)}分）。`;
    ws.talk = (ws.talk || []).filter(t => now - t.time < 20000);
    if (ws.talk.filter(t => t.text === text).length >= 2) return '同じ内容は続けて送れません。';
    ws.talk.push({ text, time: now });
    if (ws.talk.length > 6) { a.muted = now + 60000; changed(); return '連投のため、1分間発言できません。'; }
    return null;
  }

  function report(ws, p, m, history) {
    const target = byId.get(m.target);
    if (!target || target.id === p.owner) return;
    if (Date.now() - (ws.reported || 0) < 30000) return tell(ws, '通報は30秒に1回までです。');
    ws.reported = Date.now();
    reports.push({ id: nextReport++, by: p.name, target: target.id, name: target.name, reason: clean(String(m.reason || '')).slice(0, 100),
      x: Math.round(p.x), y: Math.round(p.y), time: Date.now(),
      chat: history.filter(c => c.from === target.id && (!c.to || c.to === p.owner)).slice(-5).map(c => c.text) });
    if (reports.length > 100) reports.shift();
    tell(ws, '通報しました。管理者が確認します。');
    for (const [other, q] of players) if (isAdmin(q.owner)) tell(other, `新しい通報：${target.name}`);
    changed();
  }

  function block(ws, p, m) {
    const a = byId.get(p.owner);
    if (!byId.has(m.target) || m.target === p.owner) return;
    a.blocked = (a.blocked || []).filter(id => id !== m.target);
    if (m.on) a.blocked.push(m.target);
    tell(ws, m.on ? `${byId.get(m.target).name} をブロックしました。` : 'ブロックを解除しました。');
    changed();
  }
  const blocks = (owner, other) => !!byId.get(owner)?.blocked?.includes(other);

  const kick = (id, text) => {
    for (const [ws, q] of players) if (q.owner === id) { send(ws, { type: 'kicked', text }); ws.close(); }
  };
  const ACTIONS = {
    mute10: a => a.muted = Date.now() + 10 * 60000,
    mute1d: a => a.muted = Date.now() + 86400000,
    freeze: a => a.frozen = Date.now() + 3600000,      // 1時間、描けなくする
    pardon: a => { a.muted = a.frozen = 0; },
    kick: a => kick(a.id, '管理者により切断されました。'),
    ban: a => { a.banned = true; a.tokens = []; if (a.ip) bannedIps.push(a.ip); kick(a.id, 'このアカウントは利用停止になりました。'); },
    unban: a => { a.banned = false; bannedIps = bannedIps.filter(ip => ip !== a.ip); },
    purge: a => purge(a.id)                            // 絵・畑・種を消す
  };
  function admin(ws, p, m) {
    if (!isAdmin(p.owner)) return;
    if (m.action === 'announce') { const t = String(m.text || '').trim().slice(0, 100); if (t) news('【お知らせ】' + t); }
    else if (m.action === 'done') reports = reports.filter(r => r.id !== m.id);
    else if (Object.hasOwn(ACTIONS, m.action)) {
      const a = byId.get(m.target);
      if (!a || isAdmin(a.id)) return tell(ws, 'その相手には操作できません。');
      ACTIONS[m.action](a);
      tell(ws, `${a.name} に操作しました。`);
    } else if (m.action !== 'list') return;
    if (m.action !== 'list') log = [...log, { by: p.name, action: m.action, target: byId.get(m.target)?.name, time: Date.now() }].slice(-200);
    send(ws, { type: 'adminData', reports,
      users: [...accounts.values()].map(a => ({ id: a.id, name: a.name, online: [...players.values()].some(q => q.owner === a.id),
        banned: !!a.banned, muted: a.muted > Date.now(), frozen: a.frozen > Date.now() })).slice(-300),
      log: log.slice(-20) });
    changed();
  }

  return {
    clean, shield, isAdmin, connect, flood, checkRegister, banned, maySpeak, blocks,
    frozen: id => until(id, 'frozen'),
    saw: (a, ws) => { a.ip = hashIp(ws.ip); seen.set(a.id, Date.now()); },
    left: id => seen.set(id, Date.now()),
    handle(ws, p, m, history) {
      if (m.type === 'report') report(ws, p, m, history());
      else if (m.type === 'block') block(ws, p, m);
      else if (m.type === 'admin') admin(ws, p, m);
      else return false;
      return true;
    },
    save: () => ({ reports, log, bannedIps, nextReport }),
    load(d) { reports = d?.reports || []; log = d?.log || []; bannedIps = d?.bannedIps || []; nextReport = d?.nextReport || 1; }
  };
};
