// 国どうしの関わり（条約・貿易）とチャット。1アカウント = 1つの国
const PACT = 'pact', ALLY = 'ally';   // 不可侵条約・同盟
const BAG_MAX = 100;                  // 持てるエサの数
const RES = ['food', 'ink'];
const BREAK_NOTICE = +(process.env.BREAK_SECONDS ?? 60) * 1000;   // 条約破棄の予告期間

module.exports = function social({ accounts, byId, species, players, news, inkOf, changed, mod }) {
  const treaties = new Map();   // "小さいid:大きいid" -> PACT | ALLY
  let offers = [];              // { id, from, to, kind, give, want }
  let chat = [];                // { from, name, to, text, time }
  let nextOffer = 1;
  const ending = new Map();     // 破棄を予告した条約 -> 効力が切れる時刻
  setInterval(() => {
    for (const [k, t] of ending) if (Date.now() >= t) {
      ending.delete(k); treaties.delete(k);
      const [a, b] = k.split(':').map(Number);
      news(`${nameOf(a)} と ${nameOf(b)} の条約が失効した。`); changed();
    }
  }, 1000);

  const pair = (a, b) => a < b ? a + ':' + b : b + ':' + a;
  const relation = (a, b) => treaties.get(pair(a, b)) || null;
  const friendly = (a, b) => a === b || relation(a, b) !== null;   // 攻撃しない相手
  const allied = (a, b) => a === b || relation(a, b) === ALLY;     // 城壁も通れる相手
  const nameOf = id => byId.get(id)?.name || '?';
  const send = (ws, m) => ws.readyState === 1 && ws.send(JSON.stringify(m));
  const sendTo = (owner, m) => { for (const [ws, p] of players) if (p.owner === owner) send(ws, m); };
  const note = (owner, text) => sendTo(owner, { type: 'news', text });
  const label = kind => kind === ALLY ? '同盟' : kind === PACT ? '不可侵条約' : '貿易';

  function stateFor(owner) {
    const online = new Set([...players.values()].map(p => p.owner));
    const shown = new Set([...online, ...[...species.values()].map(s => s.owner)]);
    for (const o of offers) if (o.from === owner || o.to === owner) { shown.add(o.from); shown.add(o.to); }
    for (const a of accounts.values()) if (relation(owner, a.id)) shown.add(a.id);
    shown.delete(owner);
    return {
      type: 'diplo',
      admin: mod.isAdmin(owner), shield: mod.shield(owner),
      nations: [...shown].filter(id => byId.has(id)).map(id => ({ id, name: nameOf(id), online: online.has(id), rel: relation(owner, id),
        shield: mod.shield(id), blocked: mod.blocks(owner, id), ending: ending.has(pair(owner, id)) })),
      offers: offers.filter(o => o.from === owner || o.to === owner).map(o => ({ ...o, fromName: nameOf(o.from), toName: nameOf(o.to) }))
    };
  }

  const amount = v => ({ res: RES.includes(v?.res) ? v.res : 'food', n: Number.isInteger(v?.n) && v.n > 0 && v.n <= 1000 ? v.n : 0 });
  // 墨は「住民が作った分」のうち、使っていないぶんだけ渡せる
  function has(owner, { res, n }) {
    const a = byId.get(owner);
    if (!n) return true;
    if (res === 'food') return (a.food || 0) >= n;
    const { used, limit, made } = inkOf(owner);
    return made >= n && limit - used >= n;
  }
  const move = (from, to, { res, n }) => {
    const field = res === 'food' ? 'food' : 'made', a = byId.get(from), b = byId.get(to);
    a[field] = (a[field] || 0) - n;
    b[field] = (b[field] || 0) + n;
  };

  function propose(p, m) {
    const to = byId.get(m.to);
    if (!to || to.id === p.owner || ![PACT, ALLY, 'trade'].includes(m.kind)) return;
    if (mod.blocks(to.id, p.owner) || mod.blocks(p.owner, to.id)) return note(p.owner, 'ブロック中の相手には提案できません。');
    if (offers.some(o => o.from === p.owner && o.to === to.id && o.kind === m.kind)) return note(p.owner, '同じ提案の返事待ちです。');
    if (offers.filter(o => o.from === p.owner).length >= 10) return note(p.owner, '提案が多すぎます。返事を待ってください。');
    const offer = { id: nextOffer++, from: p.owner, to: to.id, kind: m.kind };
    if (m.kind === 'trade') {
      offer.give = amount(m.give); offer.want = amount(m.want);
      if (!offer.give.n && !offer.want.n) return note(p.owner, '数を入れてください。');
      if (!has(p.owner, offer.give)) return note(p.owner, '渡す分が足りません。');
    } else {
      if (relation(p.owner, to.id) === m.kind) return;
      offers = offers.filter(o => !(o.from === p.owner && o.to === to.id && o.kind !== 'trade'));
    }
    offers.push(offer);
    note(p.owner, `${to.name} に${label(m.kind)}を提案しました。`);
    note(to.id, `${nameOf(p.owner)} から${label(m.kind)}の提案が届きました（外交）。`);
    changed();
  }

  function answer(p, m) {
    const o = offers.find(o => o.id === m.id);
    if (!o || (o.to !== p.owner && o.from !== p.owner)) return;
    if (m.yes && o.to !== p.owner) return;   // 受けられるのは相手だけ
    if (m.yes && o.kind === 'trade') {
      if (!has(o.from, o.give)) return note(p.owner, '相手の持ち分が足りなくなっています。');
      if (!has(o.to, o.want)) return note(p.owner, '自分の持ち分が足りません。');
      for (const [id, got] of [[o.to, o.give], [o.from, o.want]])
        if (got.res === 'food' && (byId.get(id).food || 0) + got.n > BAG_MAX) return note(p.owner, `エサは${BAG_MAX}個までしか持てません。`);
      move(o.from, o.to, o.give); move(o.to, o.from, o.want);
    }
    offers = offers.filter(x => x !== o);
    if (m.yes && o.kind !== 'trade') {
      treaties.set(pair(o.from, o.to), o.kind);
      ending.delete(pair(o.from, o.to));
      news(`${nameOf(o.from)} と ${nameOf(o.to)} が${label(o.kind)}を結んだ！`);
    } else note(o.from === p.owner ? o.to : o.from, `${nameOf(p.owner)}：${label(o.kind)}の提案は${m.yes ? '成立しました' : '取り下げ・お断りになりました'}。`);
    if (m.yes && o.kind === 'trade') note(o.to, '貿易が成立しました。');
    changed();
  }

  function breakTreaty(p, m) {
    const kind = relation(p.owner, m.to);
    if (!kind || ending.has(pair(p.owner, m.to))) return;
    ending.set(pair(p.owner, m.to), Date.now() + BREAK_NOTICE);   // いきなりは切れない
    news(`${nameOf(p.owner)} が ${nameOf(m.to)} との${label(kind)}の破棄を予告した（${BREAK_NOTICE / 1000}秒後）。`);
    changed();
  }

  const visible = (m, owner) => (!m.to || m.to === owner || m.from === owner) && !mod.blocks(owner, m.from);
  function say(ws, p, m) {
    const text = typeof m.text === 'string' ? m.text.trim().slice(0, 100) : '';
    const to = byId.has(m.to) ? m.to : 0;
    if (!text || Date.now() - (ws.spoke || 0) < 800) return;
    ws.spoke = Date.now();
    const refusal = mod.maySpeak(ws, p, text);
    if (refusal) return send(ws, { type: 'news', text: refusal });
    const msg = { from: p.owner, name: p.name, to, toName: to ? nameOf(to) : '', text: mod.clean(text), time: ws.spoke };
    chat.push(msg);
    if (chat.length > 200) chat.shift();
    for (const [other, q] of players) if (visible(msg, q.owner)) send(other, { type: 'chat', msg });
    changed();
  }

  return {
    BAG_MAX, relation, friendly, allied, stateFor, all: () => chat,
    history: owner => chat.filter(m => visible(m, owner)).slice(-50),
    handle(ws, p, m) {
      if (m.type === 'propose') propose(p, m);
      else if (m.type === 'answer') answer(p, m);
      else if (m.type === 'breakTreaty') breakTreaty(p, m);
      else if (m.type === 'chat') say(ws, p, m);
      else return false;
      return true;
    },
    save: () => ({ treaties: [...treaties], offers, chat, nextOffer, ending: [...ending] }),
    load(data) {
      for (const [k, v] of data?.treaties || []) treaties.set(k, v);
      for (const [k, t] of data?.ending || []) ending.set(k, t);
      offers = data?.offers || []; chat = data?.chat || []; nextOffer = data?.nextOffer || 1;
    }
  };
};
