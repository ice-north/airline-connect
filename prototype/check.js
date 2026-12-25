/* ───────────────────────────────────────────────────────────────
   エアラインコネクト　自動チェック
   ───────────────────────────────────────────────────────────────
   使い方：  node prototype/check.js
   必要なもの： Node.js と playwright（npm i -D playwright && npx playwright install chromium）

   play.html をヘッドレスのブラウザで実際に動かして、毎回手で確かめていたことを
   そのまま機械にやらせる。ブラウザを開かずに「壊れていないか」だけ先に分かる。

   2026-10-28 に足した。きっかけは、手で見ていたのに何週間も気づかなかった3つ：
     ・他社便だけで発着枠の処理能力を超えていた（羽田 08〜10 が 208/178）
     ・機材一覧で機種名が2つ切れていた（DHC-6-400 ツインオッターが150px／枠102px）
     ・サーブ340Bを現金で買うと、残高0のまま第2週に必ず倒産した
   どれも「数えれば一発で分かる」たぐいのもの。人が見る前に、ここで落とす。

   地図のタイル（国土地理院）は外に取りに行くので、通らない環境では
   真っ白なまま進む。盤面の確認には影響しない。
   ─────────────────────────────────────────────────────────────── */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

let chromium;
try { ({ chromium } = require('playwright')); }
catch (e) {
  console.error('playwright が見つかりません。\n  npm i -D playwright && npx playwright install chromium\nを実行してから、もう一度ためしてください。');
  process.exit(2);
}

const ROOT = __dirname;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml' };

/* play.html を配るだけの、使い捨てサーバー */
function serve() {
  return new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'play.html';
      const file = path.join(ROOT, rel);
      if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
      fs.createReadStream(file).pipe(res);
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, url: `http://127.0.0.1:${srv.address().port}/play.html` }));
  });
}

/* ── 結果の記録 ── */
const results = [];
function check(name, ok, detail) { results.push({ name, ok: !!ok, detail: detail || '' }); }

/* ── 画面を「遊び始めた直後」の形にする。どのチェックもここから始める ── */
/* eslint-disable no-undef */
const SETUP = (base) => {
  document.querySelectorAll('.title-screen,#tutorial,.tut-restore').forEach(e => e.style.display = 'none');
  const names = Object.keys(airports);
  state.selectedBase = names.find(x => x.includes(base)) || names[0];
  startGame();
  state.cash = 5e9;                       /* 画面を一通り出すための軍資金 */
  leasePlaneById('Q400');
  state.fleetSetup = null; state.shopOpen = false;
  const dest = names.find(x => x.includes('那覇'));
  state.draft = { stops: [dest], park: state.base, frequency: 7, fare: '普通', timeBand: 6,
                  season: 'all', days: [0,1,2,3,4,5,6], trips: 1, planeId: null, pick: null };
  try { createRoute(); assignRoute(state.planes[0].id, state.routes[0].id); } catch (e) {}
  render();
  return { planes: state.planes.length, routes: state.routes.length };
};

/* ── ① 切れ・はみ出し・当たり判定・コンソール ── */
const SCAN = () => {
  const out = { clip: [], over: [], small: [] };
  const W = document.documentElement.clientWidth;
  document.querySelectorAll('#panel *,#wide *,.map-actions *').forEach(e => {
    const cs = getComputedStyle(e), r = e.getBoundingClientRect();
    if (r.width < 1 || r.height < 1 || cs.visibility === 'hidden') return;
    /* 段組みでめくる箱（.fw）は、次のページが横に隠れているのが正しい姿。見えているページの中だけを見る */
    const fw = e.closest('.fw .pg-box');
    if (fw) { const b = fw.getBoundingClientRect(); if (e === fw || e.classList.contains('fw-in') || r.left > b.right - 2 || r.right < b.left + 2) return; }
    /* overflow:hidden の中で文字がはみ出している＝「…」で切れている */
    if (/hidden|clip/.test(cs.overflowX) && e.clientWidth > 0 && e.scrollWidth > e.clientWidth + 1
        && !/^(INPUT|TEXTAREA|SELECT)$/.test(e.tagName)) {   /* 入力欄は値が長ければ横に流れるのが普通 */
      const t = (e.textContent || '').trim().slice(0, 24);
      if (t) out.clip.push(t + '（枠' + e.clientWidth + ' < 中身' + e.scrollWidth + '）');
    }
    if (r.right > W + 1) out.over.push((e.className || e.tagName) + ' right=' + Math.round(r.right));
    if (/^(BUTTON|SELECT|A)$/.test(e.tagName) && r.height < 40)
      out.small.push((e.textContent || '').trim().slice(0, 14) + ' h=' + Math.round(r.height));
  });
  out.hscroll = document.documentElement.scrollWidth > W + 1;
  return out;
};

(async () => {
  const { srv, url } = await serve();
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  const TABS = ['airport', 'fleet', 'routes', 'company', 'promo'];

  /* ───── 画面：広い幅と狭い幅で、全タブを見る ───── */
  /* 1024px を足した（2026-11-16）。「画面は広いが右の板は狭い」幅で、
     画面幅のメディアクエリが効かず文字が切れる型の不具合が2度続けて出たため。
     320px は、いちばん狭い端末での下限確認 */
  for (const vp of [{ w: 1440, h: 1200, tag: 'PC 1440px' }, { w: 1024, h: 900, tag: 'タブレット 1024px' },
                    { w: 375, h: 900, tag: 'スマホ 375px' }, { w: 320, h: 900, tag: 'スマホ 320px' }]) {
    const page = await browser.newPage({ reducedMotion: 'reduce', viewport: { width: vp.w, height: vp.h } });
    const errs = [];
    page.on('pageerror', e => errs.push(e.message));
    page.on('console', m => { if (m.type() === 'error' && !/ERR_|Failed to load resource/.test(m.text())) errs.push(m.text()); });
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(900);
    await page.evaluate(SETUP, '福岡');

    const clip = [], over = [], small = [];
    let hscroll = false;
    for (const tab of TABS) {
      await page.evaluate(t => { const b = document.querySelector('[data-panel="' + t + '"]'); if (b) b.click(); }, tab);
      await page.waitForTimeout(400);
      const r = await page.evaluate(SCAN);
      r.clip.forEach(x => clip.push(tab + '：' + x));
      r.over.forEach(x => over.push(tab + '：' + x));
      r.small.forEach(x => small.push(tab + '：' + x));
      if (r.hscroll) hscroll = true;
    }
    check(`${vp.tag}　文字の切れ`, clip.length === 0, clip.slice(0, 5).join(' / '));
    check(`${vp.tag}　板からのはみ出し`, over.length === 0, over.slice(0, 5).join(' / '));
    check(`${vp.tag}　横スクロール`, !hscroll, hscroll ? '出ている' : '');
    if (vp.w <= 760) check(`${vp.tag}　当たり判定44px`, small.length === 0, small.slice(0, 5).join(' / '));
    check(`${vp.tag}　コンソールのエラー`, errs.length === 0, errs.slice(0, 3).join(' / '));
    await page.close();
  }

  /* ───── 盤面の整合 ───── */
  {
    const page = await browser.newPage({ reducedMotion: 'reduce', viewport: { width: 1440, height: 1000 } });
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(900);
    await page.evaluate(SETUP, '松山');

    /* 発着枠：他社便だけで処理能力を超えていないか。超えると「空きが負」になり、
       その時間帯は永久に取れないのに、画面には「空き0」としか出ない */
    const slots = await page.evaluate(() => {
      const bad = [], noRoom = [];
      Object.keys(airports).forEach(nm => {
        for (let i = 0; i < SLOT_N; i++) {
          const cap = slotCapacity(nm, i); if (cap <= 0) continue;
          const riv = rivalSlots(nm, i);
          if (riv > cap) bad.push(nm + ' ' + slotName(i) + '：他社' + Math.round(riv) + '／さばける' + cap);
          if (cap - riv < 1) noRoom.push(nm + ' ' + slotName(i));
        }
      });
      return { bad, noRoom, n: Object.keys(airports).length };
    });
    check('発着枠　他社だけで定員超過している枠', slots.bad.length === 0, slots.bad.slice(0, 4).join(' / '));
    check('発着枠　開いているのに1便も入らない枠', slots.noRoom.length === 0, slots.noRoom.slice(0, 4).join(' / '));

    /* 開業直後に、どの拠点でも初期の時間帯（朝便）で1本は組めるか */
    const firstRoute = await page.evaluate(() => {
      const names = Object.keys(airports), ng = [];
      ['福岡', '羽田', '新千歳', '松山', '鹿児島', '那覇'].forEach(k => {
        const bn = names.find(x => x.includes(k)); if (!bn) return;
        const band = 1;                                   /* 新規作成の初期値 */
        const free = slotFree(bn, slotIndexOf(DEP_SLOTS[band].dep));
        if (free < 1) ng.push(bn + '（空き' + Math.round(free) + '）');
      });
      return ng;
    });
    check('開業直後　初期の時間帯（朝便）に空きがある拠点', firstRoute.length === 0, firstRoute.join(' / '));

    /* 機体名が機材一覧の枠（絵58px＋間8pxを引いた102px）に収まるか */
    const names = await page.evaluate(() => {
      const c = document.createElement('canvas').getContext('2d');
      c.font = "500 12px Arial,'Yu Gothic',sans-serif";
      return Object.keys(aircraftCatalog)
        .map(k => ({ nm: aircraftCatalog[k].name, w: Math.ceil(c.measureText(aircraftCatalog[k].name).width) }))
        .filter(x => x.w > 102).map(x => x.nm + '（' + x.w + 'px）');
    });
    /* 折り返す作りにしたので「はみ出す名前がある」こと自体は失格にしない。
       切れていないことは上の「文字の切れ」が見ている。ここは覚え書きとして出す */
    check('機体名　1行に収まらない機種（折り返して表示）', true, names.join(' / ') || 'なし');

    /* 1機が1日に何本持てるか。2026-11-03 に「季節か曜日がずれていれば」から
       「1日のうち拘束している時間が重ならなければ」に変えた。
       帰ってきて折返せば、その日のうちにもう一度飛べる */
    const multi = await page.evaluate(() => {
      const names = Object.keys(airports), out = {};
      /* 路線をつくるだけ（機体はまだ載せない） */
      const draft = (dest, band, days) => {
        state.draft = { stops: [names.find(x => x.includes(dest))], park: state.base, frequency: days.length,
                        fare: '普通', timeBand: band, season: 'all', days: [...days], trips: 1, planeId: null, pick: null };
        const before = state.routes.length;
        createRoute();
        if (state.routes.length === before) return null;      /* 同じ組み合わせがすでにある */
        return state.routes[state.routes.length - 1];
      };
      const mk = (dest, band, days) => {
        const r = draft(dest, band, days);
        if (r) assignRoute(state.planes[0].id, r.id);
        return r;
      };
      const drop = r => { state.routes = state.routes.filter(x => x.id !== r.id); };
      const reset = () => { state.routes.length = 0; state.planes.length = 0; state.cash = 9e9; leasePlaneById('Q400'); };
      const all = [0, 1, 2, 3, 4, 5, 6];
      /* マスの刻みを変えても通るように、ぶつからないマスだけを順に詰めていく。
         assignRoute はぶつかる便を押し出すので、載せる前に確かめること */
      const fill = () => {
        const pl = state.planes[0];
        DEP_SLOTS.forEach(t => {
          const r = draft('福岡', t.k, all);
          if (!r) return;
          if (planeRoutes(pl).some(x => routesClash(x, r, pl.type))) { drop(r); return; }
          assignRoute(pl.id, r.id);
          if (!r.aircraftId) drop(r);                          /* 枠や運用時間で断られた */
        });
        return planeRoutes(pl).length;
      };

      reset(); out.bands = fill();                            /* 時間帯ちがいで何本 */
      out.when = planeRoutes(state.planes[0]).slice()
        .sort((a, b) => slotDef(a.timeBand).dep - slotDef(b.timeBand).dep)
        .map(r => hhmm(slotDef(r.timeBand).dep)).join('/');

      reset(); for (let d = 0; d < 7; d++) mk('福岡', 2, [d]);
      out.days = planeRoutes(state.planes[0]).length;         /* 曜日ちがいで何本 */

      /* 時間が重なる2本は共存できない（あとから載せたほうが前のを押し出す） */
      reset(); mk('福岡', 0, all); mk('福岡', 1, all);
      out.overlap = planeRoutes(state.planes[0]).length;

      /* 夜間格納費は1機ぶん。路線カードの合計が会社の決算と合うか */
      reset(); out.nightRoutes = fill();
      const pl = state.planes[0];
      out.nightRows = Math.round(planeRoutes(pl).reduce((s, r) => s + nightCostOf(pl, r) * 7, 0));
      out.nightCo = Math.round(nightCost(pl, planePark(pl)) * 7);
      return out;
    });
    check('1機　時間帯をずらせば同じ日に何本も積める', multi.bands >= 4, multi.bands + '本（' + multi.when + '）');
    check('1機　曜日をずらせば7本まで積める', multi.days === 7, multi.days + '本');
    check('1機　時間が重なる2本は共存しない', multi.overlap === 1, multi.overlap + '本になった');
    /* ぶつかる時間帯を選んだとき、押す前に警告が出るか（16マスでは隣とぶつかりやすい） */
    const collide = await page.evaluate(() => {
      const names = Object.keys(airports);
      resetGame();
      state.selectedBase = names.find(x => x.includes('松山')); startGame(); state.cash = 9e9;
      leasePlaneById('Q400'); const pl = state.planes[0];
      const mk = band => { state.draft = { stops: [names.find(x => x.includes('福岡'))], park: state.base,
        frequency: 7, fare: '普通', timeBand: band, season: 'all', days: [0,1,2,3,4,5,6],
        trips: 1, planeId: pl.id, pick: null }; };
      mk(0); createRoute(); assignRoute(pl.id, state.routes[0].id);
      mk(2);                                    /* 08:30 は 06:30便とぶつかる */
      state.panelView = 'routes'; state.draftOpen = true; render();
      const before = !!document.querySelector('.mk-warn');
      createRouteWithPlane(pl.id);
      const t = document.querySelector('.toast');
      const after = /機材なしに戻りました/.test(t ? t.textContent : '');
      return { before, after, orphan: state.routes.filter(r => !r.aircraftId).length };
    });
    check('ぶつかる時間帯　押す前に警告が出る', collide.before, collide.before ? '' : '出ていない');
    check('ぶつかる時間帯　外れた便を知らせで名指しする', collide.after && collide.orphan === 1,
      collide.after ? '' : '知らせに出ていない');

    /* 案内を終えた直後の1機は朝がぜんぶ埋まっている。
       置ける時刻だけが押せて、塞がっている時刻は理由つきで塞がれているか */
    const busy = await page.evaluate(() => {
      try { localStorage.removeItem('am_tut_done'); } catch (e) {}
      startTutorial(); state.selectedBase = TUTORIAL.base; startGame();
      const pl = state.planes[0] || (leasePlaneById(TUTORIAL.plane), state.planes[0]);
      const mk = (dest, band, days) => {
        state.draft = { stops: [dest], park: state.base, frequency: days.length, fare: '普通',
                        timeBand: band, season: 'all', days: [...days], trips: 1, planeId: null, pick: null };
        createRoute(); assignRoute(pl.id, state.routes[state.routes.length - 1].id);
      };
      mk('対馬', 2, [1, 4]); mk('福江', 2, [2, 5]); tutFillRest();
      state.panelView = 'routes'; state.draftOpen = true;
      state.draft = { stops: ['屋久島'], park: state.base, frequency: 7, fare: '普通', timeBand: 14,
                      season: 'all', days: [0,1,2,3,4,5,6], trips: 1, planeId: pl.id, pick: null, step: 2 };
      render();
      const cells = [...document.querySelectorAll('.slot-seg .seg-btn')];
      return { n: cells.length,
               marked: cells.filter(e => e.classList.contains('busy')).length,
               open: cells.filter(e => !e.disabled).length,
               ghost: cells.filter(e => e.classList.contains('busy') && !e.disabled).length };
    });
    check('案内の直後　機体が飛んでいる時刻はマスごと塞がれる', busy.marked >= 5 && busy.ghost === 0,
      busy.n + 'マス中 塞がり' + busy.marked + '・置ける' + busy.open);
    check('案内の直後　3本目を置ける時刻が残っている', busy.open >= 1, busy.open + 'マス');

    check('夜間格納費　路線カードの合計が会社の決算と合う',
      multi.nightRoutes >= 2 && multi.nightRows === multi.nightCo,
      multi.nightRoutes + '本で 路線 ' + multi.nightRows.toLocaleString() + '／会社 ' + multi.nightCo.toLocaleString());

    /* 企画タブ：選択肢は地図の下、中身は右の欄（2026-11-16にこの形へ変えた） */
    const promo = await page.evaluate(() => {
      const names = Object.keys(airports);
      resetGame();
      state.selectedBase = names.find(x => x.includes('福岡')); startGame(); state.cash = 9e9;
      leasePlaneById('Q400'); state.fleetSetup = null; state.shopOpen = false;
      state.draft = { stops: [names.find(x => x.includes('宮崎'))], park: state.base, frequency: 7,
                      fare: '普通', timeBand: 2, season: 'all', days: [0,1,2,3,4,5,6],
                      trips: 1, planeId: null, pick: null };
      createRoute(); assignRoute(state.planes[0].id, state.routes[0].id);
      state.panelView = 'promo'; render();
      const picks = [...document.querySelectorAll('#panel [data-biz]')];
      const out = { n: picks.length, bodies: [] };
      /* 9つとも押して、窓に中身が出るか（ホテル・業務提携は 2026-11-30 に足した） */
      ['ad', 'route', 'bank', 'stock', 'own', 'intl', 'hotel', 'deal', 'consult'].forEach(k => {
        const b = document.querySelector(`#panel [data-biz="${k}"]`);
        if (!b) { out.bodies.push(k + ':札がない'); return; }
        b.click();
        const w = document.querySelector('#listWin .fw-in');
        out.bodies.push(k + (!w || w.querySelectorAll('*').length < 2 ? ':中身が空' : /出せませんでした/.test(w.textContent) ? ':転んだ' : '✓'));
        closeListWin();
      });
      return out;
    });
    check('企画タブ　9つの項目が、右の欄の一覧に全部見えている', promo.n === 9, promo.n + '個');
    check('企画タブ　押すと窓に中身が出る', promo.bodies.every(x => x.includes('✓')),
      promo.bodies.join(' / '));

    /* 2026-11-22：高い機体（生産中）に、値段に見合う中身があるか */
    const fleet = await page.evaluate(() => {
      const names = Object.keys(airports);
      resetGame();
      state.selectedBase = names.find(x => x.includes('福岡')); startGame(); state.cash = 9e12;
      const q = t => cabinConfig({ type: t, density: 'std', service: 'std' }).quality;
      /* 客室の出来が機種ごとに違うか（以前は全部46で、E175の説明文が嘘になっていた） */
      const cabin = { E175: q('E175'), E170: q('E170'), CRJ7: q('CRJ7'), B787: q('B787'), BN2: q('BN2') };
      /* 整備費：生産中は安く、機齢で差が開くか */
      const maint = (t, yrs) => {
        const id = '__chk__';
        state.planes.push({ id, type: t, density: 'std', service: 'std', equip: [],
                            assigned: null, boughtWeek: state.week - Math.round(yrs * 52) });
        const r = { id: '__r__', from: '福岡', to: '那覇', stops: ['那覇'], park: '福岡', frequency: 7,
                    fare: round100(standardFare(distanceKm('福岡', '那覇'))), timeBand: 2, season: 'all',
                    days: [0,1,2,3,4,5,6], trips: 1, aircraftId: id, matWeeks: 52 };
        const e = estimateOperation(r); state.planes.pop(); return e.maint;
      };
      /* リース機に導入週が入るか（無いと借りた瞬間から古い機体として整備費がかさむ） */
      state.planes.length = 0; leasePlaneById('E175');
      const leasedWeek = state.planes[0] && state.planes[0].boughtWeek;
      return { cabin,
        new0: maint('E175', 0), old0: maint('E170', 0),
        new20: maint('E175', 20), old20: maint('E170', 20),
        leasedWeek, week: state.week };
    });
    check('機体　客室の出来が機種ごとに違う',
      fleet.cabin.E175 > fleet.cabin.E170 && fleet.cabin.E170 > fleet.cabin.CRJ7 && fleet.cabin.B787 > fleet.cabin.E175,
      'E175 ' + fleet.cabin.E175 + ' > E170 ' + fleet.cabin.E170 + ' > CRJ700 ' + fleet.cabin.CRJ7
      + '／787 ' + fleet.cabin.B787 + '・BN-2 ' + fleet.cabin.BN2);
    check('機体　生産中のほうが整備費が安い', fleet.new0 < fleet.old0,
      '新 ' + Math.round(fleet.new0 / 1000) + '千 / 旧 ' + Math.round(fleet.old0 / 1000) + '千');
    check('機体　機齢がいくほど差が開く（生産終了は上がり方が速い）',
      (fleet.old20 / fleet.new20) > (fleet.old0 / fleet.new0),
      '0年 +' + Math.round((fleet.old0 / fleet.new0 - 1) * 100) + '% → 20年 +'
      + Math.round((fleet.old20 / fleet.new20 - 1) * 100) + '%');
    check('機体　リース機にも導入週が入る', fleet.leasedWeek === fleet.week,
      '導入週 ' + fleet.leasedWeek + '／いま ' + fleet.week);

    /* 買い物：運転資金が残らない買い方に警告が出るか */
    const warn = await page.evaluate(() => {
      const names = Object.keys(airports);
      resetGame(); state.selectedBase = names.find(x => x.includes('福岡')); startGame();
      const buyable = Object.keys(aircraftCatalog).filter(k => aircraftCatalog[k].cost <= state.cash);
      const risky = buyable.filter(k => spendRisk(aircraftCatalog[k].cost, { type: k }));
      const silent = buyable.filter(k => {
        const after = state.cash - aircraftCatalog[k].cost;
        return after < weeklyFixedCost({ type: k }) && !spendRisk(aircraftCatalog[k].cost, { type: k });
      });
      return { cash: state.cash, fixed: weeklyFixedCost(), buyable, risky, silent };
    });
    check('買い物　1週ぶんの固定費も残らない買い方に警告が出る', warn.silent.length === 0,
      '現金で買える ' + warn.buyable.join('・') + '／うち警告 ' + (warn.risky.join('・') || 'なし')
      + '／毎週の固定費 ' + warn.fixed.toLocaleString());

    await page.close();
  }

  /* ───── セーブ：古い欄なしのセーブが読めるか ───── */
  {
    const ctx = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 1440, height: 1000 } });
    const page = await ctx.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(900);
    /* state の欄がすべて DEFAULT_STATE にあるか。
       新しい欄を loadGame の穴埋めにだけ足して、state の宣言に足し忘れると
       新規ゲームで undefined になる。そこを見張る。
       チェック自身が欄を作ってしまわないよう、素のまま始めた直後に見る */
    const missing = await page.evaluate(() => {
      document.querySelectorAll('.title-screen,#tutorial').forEach(e => e.style.display = 'none');
      state.selectedBase = Object.keys(airports)[0]; startGame();
      return Object.keys(state).filter(k => !(k in DEFAULT_STATE));
    });
    check('セーブ　state の欄がすべて DEFAULT_STATE にある', missing.length === 0, missing.join(','));

    const made = await page.evaluate(SETUP, '福岡');
    await page.evaluate(() => { state.week = 37; state.reputation = 61; saveGame(); });

    /* 株まわりの欄を削った「古いセーブ」を作って読み直す */
    const dropped = await page.evaluate(() => {
      const d = JSON.parse(localStorage.getItem('am_save_v1'));
      const drop = ['shares','stockPx','stockPrev','stockLot','finTab','cShares','carrierMood','carrierPrev',
                    'cLot','stockHist','carrierHist','ownHist','ownMood','ownMood0','shareUnits','floatUnits',
                    'listed','lastIssueWeek','worth0'];
      drop.forEach(k => delete d.state[k]);
      localStorage.setItem('am_save_v1', JSON.stringify(d));
      return drop.length;
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(900);
    const loaded = await page.evaluate(() => {
      const ok = loadGame();
      let drew = true, why = '';
      try { ['airport','fleet','routes','company','promo'].forEach(v => { state.panelView = v; render(); }); }
      catch (e) { drew = false; why = e.message; }
      return { ok, week: state.week, planes: state.planes.length, routes: state.routes.length,
               undef: Object.keys(state).filter(k => state[k] === undefined), drew, why };
    });
    check(`セーブ　欄を${dropped}個削った古いセーブが読める`,
      loaded.ok && loaded.week === 37 && loaded.planes === made.planes && loaded.routes === made.routes,
      '週' + loaded.week + '／機材' + loaded.planes + '／路線' + loaded.routes);
    check('セーブ　読んだあとに undefined の欄がない', loaded.undef.length === 0, loaded.undef.join(','));
    check('セーブ　読んだあとに全タブが描ける', loaded.drew, loaded.why);

    /* 2026-11-05：出発時刻を8マス（2時間おき）から16マス（1時間おき）に変えた。
       timeBand は「何番目のマスか」なので、版を上げずに読むと全路線のダイヤがずれる */
    const oldGrid = await page.evaluate(() => {
      const names = Object.keys(airports);
      resetGame();
      state.selectedBase = names.find(x => x.includes('松山')); startGame(); state.cash = 9e9;
      leasePlaneById('Q400');
      [0, 2, 4, 6].forEach(k => {                      /* 8マス時代の 0/2/4/6 と同じ時刻 */
        state.draft = { stops: [names.find(x => x.includes('福岡'))], park: state.base, frequency: 7,
                        fare: '普通', timeBand: k * 2, season: 'all', days: [0,1,2,3,4,5,6],
                        trips: 1, planeId: null, pick: null };
        createRoute();
      });
      const want = state.routes.map(r => hhmm(slotDef(r.timeBand).dep)).join(' ');
      saveGame();
      const d = JSON.parse(localStorage.getItem('am_save_v1'));
      d.v = 1;                                          /* 旧版のふりをさせる */
      d.state.routes.forEach((r, i) => { r.timeBand = [0, 2, 4, 6][i]; });
      localStorage.setItem('am_save_v1', JSON.stringify(d));
      return want;
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(900);
    const migrated = await page.evaluate(() => {
      loadGame();
      return state.routes.map(r => hhmm(slotDef(r.timeBand).dep)).join(' ');
    });
    check('セーブ　8マス時代のセーブでもダイヤがずれない', migrated === oldGrid,
      '旧 ' + oldGrid + ' → 新 ' + migrated);

    await ctx.close();
  }

  /* ───── お金の釣り合いと、できごと（2026-11-29） ─────
     画面の切れは毎回見ていたのに、「同じ区間に便を足すと、関係ない行き先の客が減る」は
     ボットで2年まわすまで見つからなかった。お金が動く式は、数えて見張る */
  {
    const page = await browser.newPage({ reducedMotion: 'reduce', viewport: { width: 1280, height: 900 } });
    const errs = [];
    page.on('pageerror', e => errs.push(e.message));
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(900);

    /* 同じ区間の複製：別の行き先（青森）を1本置いてから、種子島を1本ずつ足す。
       直す前は、複製を足すたびに関係ない福岡⇄青森の需要が削れていた（400→244） */
    const dup = await page.evaluate(() => {
      document.querySelectorAll('.title-screen,#tutorial,.tut-restore').forEach(e => e.style.display = 'none');
      state.selectedBase = '福岡'; startGame(); state.cash = 9e9;
      state.weather = null;                               /* 天気で数字が揺れないように */
      const all = [0, 1, 2, 3, 4, 5, 6], out = [];
      const mk = (to, band) => {
        leasePlaneById('Q400');
        const pl = state.planes[state.planes.length - 1];
        state.draft = { stops: [to], park: state.base, frequency: 7, fare: '普通', timeBand: DEP_SLOTS[band].k,
                        season: 'all', days: all, trips: 1, planeId: null, pick: null };
        createRoute();
        const r = state.routes[state.routes.length - 1];
        assignRoute(pl.id, r.id); r.matWeeks = 16; return r;
      };
      const ao = mk('青森', 4);
      for (let n = 1; n <= 6; n++) {
        mk('種子島', (n - 1) * 2);
        invalidateInf();
        const dem = state.routes.filter(x => x !== ao && flying(x)).reduce((s, x) => s + estimateOperation(x).demand, 0);
        out.push({ n, dem: Math.round(dem), other: Math.round(estimateOperation(ao).demand) });
      }
      return out;
    });
    check('お金　同じ区間に6本並べても、その区間の需要の合計は1本のときの1.5倍まで',
      dup[5].dem <= dup[0].dem * 1.5, `1本 ${dup[0].dem}名/便 → 6本の合計 ${dup[5].dem}名/便`);
    check('お金　同じ区間の複製は、ほかの行き先の客を薄めない',
      Math.abs(dup[5].other - dup[0].other) <= dup[0].other * 0.05, `福岡⇄青森 ${dup.map(x => x.other).join(' → ')}`);

    /* できごと：3年まわして、出た札の週と場所を記録する。乱数は固定 */
    const ev = await page.evaluate(() => {
      let seed = 777; Math.random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
      resetGame();
      state.selectedBase = '仙台'; startGame(); state.cash = 3e9;
      const all = [0, 1, 2, 3, 4, 5, 6];
      ['新千歳', '青森', '那覇', '羽田'].forEach((d, i) => {
        leasePlaneById('Q400');
        state.draft = { stops: [d], park: state.base, frequency: 7, fare: '普通', timeBand: DEP_SLOTS[2].k,
                        season: 'all', days: all, trips: 1, planeId: null, pick: null };
        createRoute(); assignRoute(state.planes[i].id, state.routes[state.routes.length - 1].id);
      });
      const fired = [], acct = [];
      window.showEventCard = e => { fired.push({ t: e.title, woy: weekOfYear(state.week), wx: state.weather && state.weather.id, e }); };
      for (let w = 0; w < 156; w++) {
        invalidateInf();
        const c0 = state.cash; settleWeek();
        acct.push(Math.round(state.cash - c0) - state.lastWeekReport.net);
        maybeEvent();
      }
      /* 祭りの増し分は、その週の見込みにだけ入る */
      const r = state.routes.find(x => routeStops(x)[0] === '青森'), pl = state.planes.find(p => p.id === r.aircraftId);
      state.evBoost = [{ aps: ['青森'], mult: 1.3, from: state.week, to: state.week }];
      invalidateInf();
      const now = estimateOperation(r).demand;
      weekOverride = state.week + 1; const next = estimateOperation(r).demand; weekOverride = null;
      state.evBoost = []; invalidateInf();
      const base = estimateOperation(r).demand;
      weekOverride = state.week + 1; const baseNext = estimateOperation(r).demand; weekOverride = null;   /* 次の週は季節の波・祭りで変わるので、同じ週どうしで比べる */
      return {
        n: fired.length, titles: [...new Set(fired.map(f => f.t))].length,
        acctOff: acct.filter(x => x !== 0).length,
        badSakura: fired.filter(f => /^桜/.test(f.t) && !(f.woy >= 51 || f.woy <= 6)).map(f => f.woy),
        badFest: fired.filter(f => /祭|まつり|どんたく|くんち|おどり/.test(f.t))
                      .filter(f => !FESTIVALS.some(x => f.t.startsWith(x.name) && x.woy.includes(f.woy))).map(f => f.t + '@' + f.woy),
        badWx: fired.filter(f => /台風で欠航|大雪で空港/.test(f.t)).filter(f => !(f.wx === 'typhoon' || f.wx === 'snow')).length,
        boost: { base: Math.round(base), now: Math.round(now), next: Math.round(next), baseNext: Math.round(baseNext) }
      };
    });
    check('お金　3年まわして、毎週の決算と資金の動きが一致する', ev.acctOff === 0, ev.acctOff + '週ずれ');
    check('できごと　3年で何種類も出る', ev.n >= 30 && ev.titles >= 10, `${ev.n}回・${ev.titles}種類`);
    check('できごと　桜は春（南は3月末〜、北海道は5月上旬まで）にだけ出る', ev.badSakura.length === 0, ev.badSakura.join(','));
    check('できごと　祭りはその週・その空港でだけ出る', ev.badFest.length === 0, ev.badFest.join(' / '));
    check('できごと　振替の札は台風・大雪の週にだけ出る', ev.badWx === 0, ev.badWx + '回');
    check('できごと　需要の増し分はその週だけ効く',
      ev.boost.now > ev.boost.base * 1.2 && Math.abs(ev.boost.next - ev.boost.baseNext) <= ev.boost.baseNext * 0.05,
      `ふだん ${ev.boost.base} → 祭りの週 ${ev.boost.now} → 次の週 ${ev.boost.next}（増し分なしの次の週 ${ev.boost.baseNext}）`);
    /* 拠点は第5まで。開くほど高く、どの拠点も夜間×2・駐機地に選べる */
    const bases = await page.evaluate(() => {
      resetGame();
      state.selectedBase = '仙台'; startGame(); state.cash = 1e11;
      state.week = 52 * 15 + 1;                          /* 16年目：ふつうの上限 240+185×16=3,200席 */
      for (let i = 0; i < 16; i++) leasePlaneById('A320'); /* 180席×16＝2,880席。第5拠点の条件（2,800席）を満たす */
      const want = ['福岡', '伊丹', '新千歳', '那覇', '中部'], paid = [];
      want.forEach(n => { const c0 = state.cash; openSecondBase(n); paid.push(Math.round((c0 - state.cash) / 1e8)); });
      return { paid, subs: subBases(), nights: subBases().map(nightRate) };
    });
    check('拠点　第2〜第5まで開け、開くほど高い', bases.subs.length === 4 && bases.paid.slice(0, 4).every((v, i, a) => i === 0 || v > a[i - 1]) && bases.paid[4] === 0,
      `${bases.subs.join('・')}（${bases.paid.join('億・')}億）`);
    check('拠点　どの拠点も夜間格納は×2', bases.nights.every(x => x === 2), bases.nights.join(','));

    /* 日本一のあと：記録が出て、やりこみ目標が順に出る（拠点は上で4つ開いてある） */
    const after = await page.evaluate(() => {
      state.won = true; state.extra = 0;
      state.clearLog = [{ n: '第1章　就航', week: 2 }, { n: '最終章　日本一', week: 180 }];
      showChapterClear({ n: '最終章　日本一', g: '全国ランキング1位' });
      const m = document.getElementById('chapterModal'), win = m ? m.textContent : '';
      if (m) m.remove();
      const bar1 = chapterBarHtml();
      state.extra = 1;
      const keep = EXTRA_GOALS[1].done; EXTRA_GOALS[1].done = () => true;   /* ②を満たしたことにする */
      const got = checkChapter();
      EXTRA_GOALS[1].done = keep;
      if (got) showChapterClear(got);
      const m2 = document.getElementById('chapterModal'), txt2 = m2 ? m2.textContent : '';
      if (m2) m2.remove();
      return { win, bar1, got: got && got.n, extra: state.extra, txt2, bar2: chapterBarHtml() };
    });
    check('日本一のあと　記録と、次のやりこみが出る',
      /第180週/.test(after.win) && /やりこみ①/.test(after.win) && /やりこみ①/.test(after.bar1),
      after.win.replace(/\s+/g, ' ').slice(0, 80));
    check('日本一のあと　やりこみを達成すると次へ進む',
      /やりこみ②/.test(after.got || '') && after.extra === 2 && /やりこみ達成/.test(after.txt2) && /やりこみ③/.test(after.bar2),
      `${after.got} → 帯は ${(after.bar2.match(/やりこみ[^<]*/) || [''])[0]}`);

    /* 持てる座席の上限（2026-11-29） */
    const seats = await page.evaluate(() => {
      const out = {};
      Object.keys(difficulties).forEach(k => {
        resetGame();
        state.selectedBase = '福岡'; startGame(); state.difficulty = k; state.cash = 1e12;
        let n = 0; while (n < 200) { const before = state.planes.length; leasePlaneById('Q400'); if (state.planes.length === before) break; n++; }
        const first = fleetSeats(), cap1 = seatCap();
        state.week = 53;                                     /* 2年目の4月 */
        const cap2 = seatCap();
        returnLease(state.planes[0].id);
        const back = seatRoom();
        out[k] = { n, first, cap1, cap2, back };
      });
      /* 高密度に変えて席を増やす抜け道 */
      resetGame(); state.selectedBase = '福岡'; startGame(); state.difficulty = 'hard'; state.cash = 1e12;
      ['Q400', 'BN2'].forEach(t => { while (true) { const b = state.planes.length; leasePlaneById(t); if (state.planes.length === b) break; } });
      out.room = seatRoom();                               /* 9席の BN-2 でも埋まらないところまで詰めた */
      const p = state.planes[0];
      state.fleetSetup = p.id; state.fleetDraft = { density: 'high', equip: [], svcItems: svcItemsOf(p).slice() };
      commitFleetSetup();
      out.dense = p.density || 'std';
      state.fleetSetup = null; state.fleetDraft = null;
      return out;
    });
    check('座席　1年目に持てる座席は イージー2920・ふつう1200・むずかしい650',
      seats.easy.cap1 === 2920 && seats.normal.cap1 === 1200 && seats.hard.cap1 === 650 &&
      ['easy', 'normal', 'hard'].every(k => seats[k].first <= seats[k].cap1),
      ['easy', 'normal', 'hard'].map(k => `${k} ${seats[k].first}/${seats[k].cap1}席（Q400 ${seats[k].n}機）`).join('・'));
    check('座席　毎年4月に増え、返すと空く',
      ['easy', 'normal', 'hard'].every(k => seats[k].cap2 > seats[k].cap1 && seats[k].back >= 74),
      ['easy', 'normal', 'hard'].map(k => `${k} 2年目 ${seats[k].cap2}席`).join('・'));
    check('座席　高密度に変えて上限を超えることはできない', seats.dense === 'std', `空き${seats.room}席で Q400 を高密度に → 仕様 ${seats.dense}`);

    /* 仲間にできるのは、自社の路線（傘下を除く）より小さい会社だけ */
    const mg = await page.evaluate(() => {
      resetGame(); state.selectedBase = '福岡'; startGame(); state.difficulty = 'normal'; state.cash = 1e12;
      const big = 'Peach';
      state.alliances = { [big]: 'member' };                /* 大きな傘下を持たせる */
      const organic = ownOrganicWeight(), withSub = ownWeight();
      const next = Object.keys(rivals).filter(c => c !== big && !['JAL', 'ANA'].includes(c) && carrierWeight(c) > organic && carrierWeight(c) < withSub)[0];
      state.lastMergeWeek = -9999;
      const why = next ? memberBlockedWhy(next) : 'なし';
      state.lastMergeWeek = state.week;
      const wait = memberBlockedWhy('天草エア');
      state.alliances = {};
      return { organic, withSub, next, why, wait, gap: mergeCooldown() };
    });
    check('買収　傘下を足しても、自社の路線の115%より大きい会社は仲間にできない', !!mg.next && /自社の路線の115%より大きい/.test(mg.why || ''),
      `${mg.next}：${mg.why}`);
    /* 2026-12-06：格上の買収。自社の路線より少し大きい会社は割増で取れる */
    const up = await page.evaluate(() => {
      resetGame(); state.selectedBase = '福岡'; startGame(); state.difficulty = 'normal'; state.cash = 1e12; state.lastMergeWeek = -9999;
      const c = 'IBEX', w = carrierWeight(c);
      const res = [];
      for (const r of [0.95, 1.05, 1.10, 1.20]) { window.ownOrganicWeight = () => w / r;
        res.push({ r, why: memberBlockedWhy(c), prem: mergePremium(c), cost: memberCost(c), base: carrierValue(c) }); }
      return res;
    });
    check('買収　自社の路線より少し大きい会社（115%まで）は割増で仲間にできる',
      !up[0].why && up[0].prem === 0 && up[0].cost === up[0].base
      && !up[1].why && Math.abs(up[1].prem - 0.2) < 0.01 && !up[2].why && Math.abs(up[2].prem - 0.4) < 0.01 && !!up[3].why,
      up.map(x => `${Math.round(x.r * 100)}%：${x.why ? '不可' : '割増+' + Math.round(x.prem * 100) + '%'}`).join('・'));
    check('買収　次の買収まで、ふつうは2年半（130週）あく', mg.gap === 130 && /あと130週/.test(mg.wait || ''), mg.wait);
    /* 2026-12-08：買収は機材の帳簿価格（PBR 1倍）。仲間の機材は自社の資産・借入の担保になる */
    const pbr = await page.evaluate(() => {
      resetGame(); state.selectedBase = '福岡'; startGame(); state.cash = 1e12; state.lastMergeWeek = -9999; state.alliances = {};
      const c = 'スカイマーク', n = carrierFleetN(c), v = carrierValue(c), price = aircraftCatalog[carrierPlane(c)].cost;
      const a0 = tangibleAssets(), l0 = loanLimit();
      state.alliances[c] = 'member';
      return { n, v, price, da: tangibleAssets() - a0, dl: loanLimit() - l0, prof: carrierWeeklyProfit(c) };
    });
    /* 2026-12-08：仲間の機材を担保に借りていても、担保割れにならない範囲なら自社機を売れる */
    const sellOk = await page.evaluate(() => {
      resetGame(); state.selectedBase = '福岡'; startGame(); state.cash = 1e12; state.alliances = { 'スカイマーク': 'member' };
      const t = Object.keys(aircraftCatalog).find(k => aircraftCatalog[k].cost > 5e8 && !seatGuard(k)); buyPlaneById(t);
      const p = state.planes[state.planes.length - 1];
      state.loan = Math.round(membersBook() * 0.7) - 1e8;   /* 仲間の担保ぶんまで借りている */
      const n0 = state.planes.length; sellPlane(p.id); return { sold: state.planes.length === n0 - 1, loan: state.loan, limit: loanLimit() };
    });
    check('借入　仲間の機材の担保で借りていても、担保割れしない範囲なら自社機を売れる', sellOk.sold, JSON.stringify(sellOk));
    check('買収　会社の値打ちは機数×機体の値段×0.5（PBR 1倍）。仲間にすると機材が資産と担保（7割）に入る',
      pbr.n >= 20 && pbr.n <= 45 && pbr.v === Math.round(pbr.n * pbr.price * 0.5) && pbr.da === pbr.v && Math.abs(pbr.dl - pbr.v * 0.7) <= 1
      && Math.abs(pbr.prof - pbr.v * 0.05 / 52) <= 1,
      `スカイマーク ${pbr.n}機・${Math.round(pbr.v / 1e8)}億・毎週 ${Math.round(pbr.prof / 1e6)}M`);

    /* 便を1本も飛ばしていない会社は仲間にできない（0円で第4章が素通りになっていた） */
    const empty = await page.evaluate(() => {
      const c = 'トキエア';
      const keep = rivalRoutes.slice();
      rivalRoutes.splice(0, rivalRoutes.length, ...keep.filter(r => r.carrier !== c));
      const why = memberBlockedWhy(c), cost = memberCost(c);
      rivalRoutes.splice(0, rivalRoutes.length, ...keep);
      return { why, cost };
    });
    const noRegion = await page.evaluate(() => Object.keys(airports).filter(n => !REGION_OF[n]));
    check('地方　すべての空港が地方の表に載っている（載っていないと関東あつかい）', noRegion.length === 0, noRegion.join('・'));
    check('買収　1便も飛ばしていない会社は、0円で仲間にできない', !!empty.why, empty.why || `${empty.cost}円で買えてしまう`);

    /* 幹線の奪い合い（2026-11-29） */
    const war = await page.evaluate(() => {
      let sd = 99; Math.random = () => { sd = (sd * 1103515245 + 12345) % 2147483648; return sd / 2147483648; };
      resetGame(); state.selectedBase = '新千歳'; startGame(); state.difficulty = 'easy'; state.cash = 1e12; state.weather = null;
      const keepCap = seatCap; seatCap = () => 1e9;
      window.showEventCard = () => {};
      const all = [0, 1, 2, 3, 4, 5, 6];
      const put = (to, n) => { state.routes = []; state.planes = [];
        for (let i = 0; i < n; i++) { leasePlaneById('A320');
          state.routes.push({ id: 'cw' + i, from: state.base, stops: [to], park: state.base, frequency: 7, fare: '普通',
            timeBand: DEP_SLOTS[i % 16].k, days: all, trips: 1, season: 'all', matWeeks: 16, aircraftId: state.planes[i].id }); }
        invalidateInf(); };
      const net = () => state.routes.reduce((s2, r) => s2 + weeklyEstimate(r, state.planes.find(q => q.id === r.aircraftId)).net, 0);
      put('羽田', 1); const smallTrunk = net();
      /* 細い区間（他社8便以下）では、Sカーブを使わない */
      const thinW = trunkWeight(4), fullW = trunkWeight(30);
      /* 新千歳—福岡に1日12便を2年張り続ける */
      put('福岡', 12);
      const k = key('新千歳', '福岡');
      const jal0 = carrierScores()['JAL'], jalLeg0 = routeCompetitors('新千歳', '福岡').filter(r => r.carrier === 'JAL').reduce((s2, r) => s2 + r.frequency, 0);
      let worst = 0, acc = 0, boostSeen = false, scoreDuringBoost = null, wonWeek = null;
      for (let w = 1; w <= 130; w++) { invalidateInf(); settleWeek();
        acc += state.lastWeekReport.rows.reduce((s2, x) => s2 + x.net, 0); worst = Math.min(worst, acc);
        if (!boostSeen && Object.keys(state.rivalCut).some(c => c.endsWith('|' + k) && state.rivalCut[c] < 0)) {
          boostSeen = true; scoreDuringBoost = carrierScores()['JAL']; }
        const wr = state.trunkWar[k]; if (wr && wr.won && !wonWeek) wonWeek = w; }
      const left = routeCompetitors('新千歳', '福岡').length, jal1 = carrierScores()['JAL'];
      const won = state.trunkWar[k] || {}, bonus = state.seatBonus || 0, cutSeats0 = won.cutSeats || 0, wonBonus0 = won.seatBonus || 0;
      const jalLeg1 = routeCompetitors('新千歳', '福岡').filter(r => r.carrier === 'JAL').reduce((s2, r) => s2 + r.frequency, 0);
      /* 降りると、大手が少しずつ戻ってくる */
      state.routes = []; invalidateInf();
      for (let w = 0; w < 30; w++) { invalidateInf(); settleWeek(); }
      const back = routeCompetitors('新千歳', '福岡').reduce((s2, r) => s2 + r.frequency, 0);
      const bonusAfter = state.seatBonus || 0;
      seatCap = keepCap;
      return { smallTrunk, thinW, fullW, worst, wonWeek, left, jal0, jal1, jalLeg0, jalLeg1, scoreDuringBoost, back, bonus, wonBonus: wonBonus0, cutSeats: cutSeats0, bonusAfter };
    });
    check('幹線　1日1便で大きな幹線に入ると赤字', war.smallTrunk < 0, `新千歳—羽田 1便 ${Math.round(war.smallTrunk / 1e6)}M/週`);
    check('幹線　他社8便以下の区間にはSカーブが効かない', war.thinW === 0 && war.fullW === 1, `4便 ${war.thinW}・30便 ${war.fullW}`);
    check('幹線　赤字に耐えて張り続けると、大手が撤退して奪える',
      war.worst < 0 && war.wonWeek && war.left === 0, `最大の累計赤字 ${Math.round(war.worst / 1e8)}億・奪取 第${war.wonWeek}週`);
    check('幹線　対抗増便は順位表に数えない', war.scoreDuringBoost === war.jal0,
      `JAL 開始 ${war.jal0} → 対抗増便中 ${war.scoreDuringBoost}`);
    check('幹線　奪った区間の大手の便は0になる（順位表は便数で数える）', war.jalLeg0 > 0 && war.jalLeg1 === 0,
      `JAL 新千歳—福岡 1日${war.jalLeg0}便 → ${war.jalLeg1}便`);
    check('幹線　奪い取ると、その区間の機体の座席ぶん枠が増える（減便のたびの上乗せも足す）', war.wonBonus > 0 && war.cutSeats > 0 && war.bonus === war.wonBonus + war.cutSeats,
      `座席の枠 +${war.bonus}席（奪取 ${war.wonBonus}・減便ぶん ${war.cutSeats}）`);
    check('幹線　降りて大手の便が戻ると、減便でもらった枠も返す', war.bonusAfter < war.bonus && war.bonusAfter >= war.wonBonus, `${war.bonus} → ${war.bonusAfter}席`);
    check('幹線　降りると大手が戻ってくる', war.back > 0, `30週後 他社 1日${war.back}便`);

    /* ホテルと業務提携（2026-11-30） */
    const biz = await page.evaluate(() => {
      resetGame(); state.selectedBase = '福岡'; startGame(); state.difficulty = 'normal'; state.cash = 1e12; state.weather = null;
      state.chapter = 2;                                   /* ホテル・提携は第3章から（2026-12-01） */
      const keepCap = seatCap; seatCap = () => 1e9;
      const all = [0, 1, 2, 3, 4, 5, 6];
      const mk = (to, ty, band, mat) => { leasePlaneById(ty); const pl = state.planes[state.planes.length - 1];
        const r = { id: 'b' + state.routes.length, from: state.base, stops: [to], park: state.base, frequency: 7, fare: '普通',
          timeBand: DEP_SLOTS[band].k, days: all, trips: 1, season: 'all', matWeeks: mat, aircraftId: pl.id };
        state.routes.push(r); return r; };
      const full = mk('宮古', 'A320', 4, 16), biz1 = mk('仙台', 'E175', 6, 16), thin = mk('対馬', 'A320', 0, 0);
      state.fleetSetup = null; invalidateInf();
      const resort = hotelWeek('宮古').net, city = hotelWeek('仙台').net;
      const c0 = state.cash; buildHotel('宮古'); const paid = c0 - state.cash;
      const v = Math.round(hotelValue('宮古') * HOTEL.sellK), c1 = state.cash; sellHotel('宮古'); const back = state.cash - c1;
      const wk = r => { invalidateInf(); return weeklyEstimate(r, state.planes.find(q => q.id === r.aircraftId)); };
      const tr = r => { const a = wk(r); state.deals = [{ id: 't', kind: 'travel', target: r.id, start: 1, end: 999 }]; const b2 = wk(r); state.deals = [];
        return { load0: a.perDay.load, load1: b2.perDay.load, d: Math.round(b2.net - a.net) }; };
      const tFull = tr(full), tThin = tr(thin);
      /* 就航支援：対馬線で結んで2週受け取り、機体を外すと返還 */
      signDeal('town', thin.id); const d = state.deals[0];
      for (let w = 0; w < 2; w++) { invalidateInf(); settleWeek(); }
      const got = d.got || 0;
      thin.aircraftId = null; const cash0 = state.cash; invalidateInf(); settleWeek();
      const repaid = d.end <= state.week && (state.lastWeekReport.deals || 0) < 0;
      /* 選ぶ札にメリットとデメリット */
      state.panelView = 'promo'; openListWin({ k: 'biz', id: 'deal' });
      const dealPC = { pro: document.querySelectorAll('#listWin .pc-pro').length, con: document.querySelectorAll('#listWin .pc-con').length };
      thin.aircraftId = state.planes[2].id; openListWin({ k: 'biz', id: 'hotel' });
      const hotelPC = { pro: document.querySelectorAll('#listWin .pc-pro').length, con: document.querySelectorAll('#listWin .pc-con').length };
      closeListWin(); seatCap = keepCap;
      return { resort, city, paid, v, back, tFull, tThin, got, repaid, dealPC, hotelPC };
    });
    const lock = await page.evaluate(() => {
      resetGame(); state.selectedBase = '福岡'; startGame(); state.cash = 1e12;
      const n0 = Object.keys(state.hotels || {}).length; buildHotel('福岡'); signDeal('card');
      return { hotel: Object.keys(state.hotels || {}).length - n0, deals: (state.deals || []).length, locked: bizLocked() };
    });
    check('ホテル・提携　第1章では建てられない・結べない（第3章から）', lock.locked && lock.hotel === 0 && lock.deals === 0,
      `ホテル ${lock.hotel}・提携 ${lock.deals}`);
    check('ホテル　観光地のほうがビジネス都市より稼ぐ', biz.resort > biz.city, `宮古 ${Math.round(biz.resort / 1e6)}M/週・仙台 ${Math.round(biz.city / 1e6)}M/週`);
    check('ホテル　建てると建設費、売ると値打ちの6割が戻る', biz.paid === 1200000000 && biz.back === biz.v && biz.v < biz.paid,
      `建設 ${biz.paid / 1e8}億・売却 ${(biz.back / 1e8).toFixed(1)}億`);
    check('提携　旅行会社は満席の路線では損、空席の多い路線では得', biz.tFull.d < 0 && biz.tThin.d > 0,
      `満席 ${biz.tFull.load0}%→${biz.tFull.load1}%（${Math.round(biz.tFull.d / 1e6)}M）・空席 ${biz.tThin.load0}%→${biz.tThin.load1}%（+${Math.round(biz.tThin.d / 1e6)}M）`);
    check('提携　就航支援の路線を止めると補助金を返す', biz.got > 0 && biz.repaid, `受け取り ${Math.round(biz.got / 1e6)}M → 返還 ${biz.repaid ? 'あり' : 'なし'}`);
    check('提携・ホテル　選ぶ札にメリットとデメリットが出る', biz.dealPC.pro >= 4 && biz.dealPC.con === biz.dealPC.pro && biz.hotelPC.pro >= 1 && biz.hotelPC.con === biz.hotelPC.pro,
      `提携 ${biz.dealPC.pro}枚・ホテル ${biz.hotelPC.pro}枚`);

    /* 企画の充実（2026-12-22）：ホテルの手・社債と預金・株の手続き・コンサル */
    const plan = await page.evaluate(() => {
      const o = {};
      resetGame(); state.selectedBase = '福岡'; startGame(); state.difficulty = 'normal'; state.cash = 3e11; state.weather = null; state.chapter = 2;
      const keep = seatCap; seatCap = () => 1e9; const all = [0, 1, 2, 3, 4, 5, 6];
      ['宮古', '石垣', '仙台', '小松', '松山', '高知'].forEach((to, i) => { leasePlaneById(i < 2 ? 'A320' : 'E175'); const pl = state.planes[state.planes.length - 1];
        state.routes.push({ id: 'p' + i, from: '福岡', stops: [to], park: '福岡', frequency: 7, fare: '普通', timeBand: DEP_SLOTS[i * 2].k, days: all, trips: 1, season: 'all', matWeeks: 16, aircraftId: pl.id }); });
      state.fleetSetup = null; invalidateInf();
      /* 使わなければ何も動かない */
      o.idle = consultSave() === 0 && staffSat() === 0 && ownProcMood() === 0 && financeWeek(1e9).net === 0 && consultWeek(1e9).fee === 0;
      /* ホテル：満室なら高く・増築が得、空いていれば安くが得 */
      buildHotel('宮古'); const ha = hotelArrivals, ra = rivalArrivalsLeisure; rivalArrivalsLeisure = () => 0;
      const best = g => { hotelArrivals = () => g; return ['low', 'std', 'high'].map(f => [f, hotelWeek('宮古', { fee: f }).net]).sort((a, b) => b[1] - a[1])[0][0]; };
      o.feeFull = best(6000); o.roomFull = hotelWeek('宮古', { rooms: 250 }).net > hotelWeek('宮古').net; o.feeEmpty = best(800); o.roomEmpty = hotelWeek('宮古', { rooms: 250 }).net < hotelWeek('宮古').net;
      hotelArrivals = ha; rivalArrivalsLeisure = ra;
      const w0 = netWorth(); upgradeHotel('宮古', 'room'); upgradeHotel('宮古', 'lv'); o.hotel = state.hotels['宮古'].rooms === 250 && !!state.hotels['宮古'].lv && Math.abs(netWorth() - w0) < 10;
      /* 社債：借りても純資産は同じ。利息は銀行より安い。満期に全額を返す。預金も同じ */
      o.noBond = creditRating().v === 0; for (let i = 0; i < 12; i++) state.history.push({ week: i, net: 1, cash: 1 });
      const w1 = netWorth(); issueBond(5e9, 3); makeDeposit(2e9, 1); o.worth = netWorth() === w1 && bondTotal() === 5e9 && depositTotal() === 2e9;
      o.rate = state.bonds[0].rate < loanRate() * 52 && DEPOSIT[3] < RATINGS[4].rate;
      const sh = state.week; state.week = state.bonds[0].end; const c1 = state.cash, f = financeWeek(0); o.back = state.cash - c1 === -5e9 + 2e9 && f.net === Math.round(2e9 * .012) && !state.bonds.length && !state.deposits.length; state.week = sh;
      issueBond(1e15, 3); o.cap = bondTotal() === 0;
      makeDeposit(1e9, 3); { const c = state.cash; state.cash = -5e8; coverByDeposit([]); o.cover = state.cash === 5e8 && !state.deposits.length; state.cash = c; }
      /* 株の手続き */
      state.listed = true; state.shareUnits = 10000; state.floatUnits = 4000; state.ipoWeek = 1; state.week = 54;
      state.yearbook = [{ fy: 1, net: 1e9, routes: 6 }]; state.trust = 0;
      moveMarketTier(); o.tier = state.mktTier === 1 && ownProcMood() > 0;
      state.floatUnits = 2000; for (let i = 0; i < 26; i++) financeWeek(0); o.drop = state.mktTier === 0; state.floatUnits = 4000;
      makePledge('profit'); state.yearbook.push({ fy: 2, net: 2e9 }); judgePledge(); const t1 = state.trust; makePledge('profit'); state.yearbook.push({ fy: 3, net: 1 }); judgePledge(); o.pledge = t1 > 0 && state.trust < 0 && !state.pledge;
      setEsop(true); o.esop = staffSat() === ESOP.sat; setEsop(false); state.listed = false; state.shareUnits = 0; state.floatUnits = 0;
      /* コンサル：効き目は徐々に出て、1社だけ、終わると薄れ、しばらく頼めない */
      const oh0 = overheadWeekly(1e9); hireConsult('cost'); hireConsult('fin'); o.one = state.consult.k === 'cost'; const oh1 = overheadWeekly(1e9);
      state.week += 13; const oh2 = overheadWeekly(1e9); state.week += 12; consultWeek(1e9); state.week++; const oh3 = overheadWeekly(1e9); hireConsult('cost'); o.rest = !state.consult; state.week += 52; const oh4 = overheadWeekly(1e9);
      o.cost = oh1 === oh0 && oh2 < oh0 * .9 && oh3 < oh0 * .9 && oh4 === oh0;
      hireConsult('route'); o.diag = !!state.consultRep && state.consultRep.spill.length + state.consultRep.empty.length > 0; endConsult();
      /* 1年まわして落ちない・画面がはみ出さない */
      state.listed = true; state.shareUnits = 10000; state.floatUnits = 4000; state.ipoWeek = 1; hireConsult('service'); setEsop(true); makeDeposit(1e9, 1);
      for (let i = 0; i < 30; i++) { invalidateInf(); settleWeek(); } o.run = isFinite(state.cash) && state.lastWeekReport.finx < 0 && !state.consult;
      o.over = [];
      [['bank', 'loan'], ['bank', 'bond'], ['bank', 'dep'], ['own', 'main'], ['own', 'proc'], ['hotel'], ['consult']].forEach(([k, t]) => { state.panelView = 'promo'; if (t) state[k === 'bank' ? 'bankTab' : 'ownTab'] = t; openListWin({ k: 'biz', id: k });
        const B = document.querySelector('#listWin .pg-box').getBoundingClientRect(), n = [...document.querySelectorAll('#listWin .fw-in *')].filter(e => { const c = e.getBoundingClientRect(); return c.left >= B.left && c.left < B.right - 4 && c.right > B.right + 2; }).length; if (n || document.querySelectorAll('#listWin .fw-in *').length < 5) o.over.push(k + (t || '') + n); }); closeListWin();
      seatCap = keep; return o;
    });
    check('企画の充実　使わなければ数字は動かない', plan.idle, '');
    check('ホテルの手　満室なら高く・増築、空いていれば安くが得', plan.feeFull === 'high' && plan.feeEmpty === 'low' && plan.roomFull && plan.roomEmpty && plan.hotel, JSON.stringify([plan.feeFull, plan.feeEmpty, plan.roomFull, plan.roomEmpty, plan.hotel]));
    check('社債と預金　純資産は変わらず、満期に戻り、枠を超えられない', plan.noBond && plan.worth && plan.rate && plan.back && plan.cap && plan.cover, JSON.stringify([plan.noBond, plan.worth, plan.rate, plan.back, plan.cap, plan.cover]));
    check('株の手続き　市場の変更と降格・公約・持株会', plan.tier && plan.drop && plan.pledge && plan.esop, JSON.stringify([plan.tier, plan.drop, plan.pledge, plan.esop]));
    check('コンサル　徐々に効き、1社だけ、終わると薄れる', plan.one && plan.cost && plan.rest && plan.diag, JSON.stringify([plan.one, plan.cost, plan.rest, plan.diag]));
    check('企画の充実　半年まわしても落ちず、欄からはみ出さない', plan.run && plan.over.length === 0, JSON.stringify([plan.run, plan.over]));

    /* 後半の重さ（2026-11-30）。機体50機・路線100本で、決算5.6秒・会社タブ0.9秒だった */
    const perf = await page.evaluate(() => {
      resetGame(); state.selectedBase = '福岡'; startGame(); state.cash = 5e11;
      const keepCap = seatCap; seatCap = () => 1e9; window.showEventCard = () => {};
      const all = [0, 1, 2, 3, 4, 5, 6];
      const dests = Object.keys(airports).filter(d => d !== '福岡' && distanceKm('福岡', d) < 2000 && parseRunway(d) >= 1500).slice(0, 50);
      dests.forEach((d, i) => { leasePlaneById('A320'); const pl = state.planes[state.planes.length - 1];
        for (const b of [2, 8]) state.routes.push({ id: 'pf' + i + '_' + b, from: '福岡', stops: [d], park: '福岡', frequency: 7, fare: '普通',
          timeBand: DEP_SLOTS[b].k, days: all, trips: 1, season: 'all', matWeeks: 16, aircraftId: pl.id }); });
      state.fleetSetup = null;
      const t = f => { const a = performance.now(); f(); return Math.round(performance.now() - a); };
      t(() => render());
      const out = { routes: state.routes.length, settle: t(() => { invalidateInf(); settleWeek(); }) };
      ['fleet', 'routes', 'company'].forEach(v => { state.panelView = v; out[v] = t(() => render()); });
      seatCap = keepCap;
      return out;
    });
    check('重さ　路線100本でも決算は1.5秒以内', perf.settle < 1500, `決算 ${perf.settle}ms（路線${perf.routes}本）`);
    check('重さ　路線100本でもタブの描画は0.5秒以内', perf.fleet < 500 && perf.routes < 500 && perf.company < 500,
      `機材 ${perf.fleet}ms・航路 ${perf.routes}ms・会社 ${perf.company}ms`);

    /* はじめての1年（2026-11-30）。できごとを入れ替えたら、5通り中1〜2回が運で赤字になっていた。
       選ぶ札は全部「断る」（いちばん厳しい遊び方）で、案内どおりの形を1年まわす */
    const tut = [];
    for (const seed of [1, 3, 5, 8, 9]) {
      tut.push(await page.evaluate(seed => {
        let sd = seed * 7919; Math.random = () => { sd = (sd * 1103515245 + 12345) % 2147483648; return sd / 2147483648; };
        window.showTutorialBrief = () => {};
        window.showEventCard = ev => { if (ev.options) ev.options[ev.options.length - 1].run(); else if (ev.run) ev.run(); };
        startTutorial(); document.querySelectorAll('.event-modal').forEach(e => e.remove());
        state.selectedBase = TUTORIAL.base; startGame(); state.cash = TUTORIAL.cash;
        buyPlaneById(TUTORIAL.plane); state.fleetSetup = null; const pl = state.planes[0];
        TUTORIAL.routes.forEach((rt, i) => {
          state.draft = { stops: [rt.to], park: state.base, frequency: rt.days.length, fare: '普通', timeBand: DEP_SLOTS[2 + i * 4].k,
            season: 'all', days: rt.days, trips: 1, planeId: null, pick: null };
          createRoute(); assignRoute(pl.id, state.routes[state.routes.length - 1].id); });
        try { tutFillRest(); } catch (e) {}
        state.tutorial.done = true;
        let res = null; for (let w = 0; w < 60 && !res; w++) { invalidateInf(); settleWeek(); maybeEvent(); res = checkTutorial(); }
        return res ? Math.round(res.sum / 1e5) / 10 : null;
      }, seed));
    }
    check('案内　はじめての1年は、運が悪くてもクリアできる（全部断る・5通り）', tut.every(x => x != null && x > 0),
      tut.map(x => (x == null ? '判定なし' : (x > 0 ? '+' : '') + x + 'M')).join(' / '));

    /* はじめての場面の札（2026-11-30） */
    const tips = await page.evaluate(() => {
      const shown = () => { const m = document.getElementById('tipModal'); const t = m ? m.querySelector('h3').textContent : null; if (m) m.remove(); return t; };
      resetGame(); state.selectedBase = '福岡'; startGame(); state.difficulty = 'hard'; state.cash = 1e11;
      document.querySelectorAll('.event-modal').forEach(e => e.remove());
      /* 買い物窓を開いただけでは出ない（大型機が枠に入らなくても） */
      state.shopOpen = true; state.shopTab = 'air'; render(); const onShop = shown(); state.shopOpen = false; render();
      /* 幹線を行き先に選ぶと出る */
      state.draftOpen = true; state.draft = { stops: [], park: state.base, frequency: 7, fare: '普通', timeBand: 2, season: 'all', days: [0,1,2,3,4,5,6], trips: 1, planeId: null, pick: 'to' };
      toggleDraftStop('羽田');
      return new Promise(res => setTimeout(() => {
        const trunk = shown();
        /* 枠いっぱいで借りようとすると出る */
        while (true) { const n = state.planes.length; leasePlaneById('Q400'); if (state.planes.length === n) break; }
        setTimeout(() => {
          const seat = shown();
          /* 2度目は出ない */
          leasePlaneById('Q400');
          setTimeout(() => {
            const again = shown();
            /* はじめての1年の最中は出ない */
            window.showTutorialBrief = () => {}; startTutorial(); document.querySelectorAll('.event-modal').forEach(e => e.remove());
            const inTut = tipOnce('war') ? 'war' : null;
            const m = document.getElementById('tipModal'); if (m) m.remove();
            res({ onShop, trunk, seat, again, inTut });
          }, 120);
        }, 120);
      }, 120));
    });
    check('案内　買い物窓を開いただけでは札は出ない', tips.onShop === null, tips.onShop || '');
    check('案内　幹線を行き先に選ぶと「幹線は大手の本丸」', /幹線/.test(tips.trunk || ''), tips.trunk || '出ない');
    check('案内　座席の枠で止められると「座席には上限」、2度目は出ない', /座席/.test(tips.seat || '') && tips.again === null,
      `${tips.seat || '出ない'} → 2度目 ${tips.again || 'なし'}`);
    check('案内　はじめての1年の最中は札を出さない', tips.inTut === null, tips.inTut || '');

    /* 外泊の重さ（2026-11-30）。企画書：小型機の外泊が日利の1〜2割を食う。直す前は4.5%だった */
    const night = await page.evaluate(() => {
      resetGame(); state.selectedBase = '仙台'; startGame(); state.difficulty = 'normal'; state.cash = 1e11; state.weather = null;
      const pl = { type: 'Q400', density: 'std', service: 'std', id: 'n' }, all = [0, 1, 2, 3, 4, 5, 6];
      const r = { id: 'n', from: '仙台', stops: ['高知'], park: '仙台', frequency: 7, fare: '普通', timeBand: DEP_SLOTS[2].k, days: all, trips: 1, season: 'all', matWeeks: 16 };
      const home = weeklyEstimate(r, pl).net;
      const diff = (nightCost(pl, '高知') - nightCost(pl, '仙台')) * 7;
      return Math.round(diff / (home + nightCost(pl, '仙台') * 7) * 100);
    });
    check('拠点　小型機の外泊は、本社に帰す場合の利益の1〜2割を食う', night >= 10 && night <= 20, `Q400 仙台⇄高知：外泊で利益の${night}%`);

    /* パイロット養成所（2026-12-01）：次の4月から毎年の枠が5割増え、拡張は養成所が要る */
    const acad = await page.evaluate(() => {
      resetGame(); state.selectedBase = '福岡'; startGame(); state.difficulty = 'normal'; state.cash = 1e12;
      state.week = 30; const c0 = seatCap();
      buyUpgrade('facility', 'academy2'); const blocked = (state.facilities || []).includes('academy2');
      buyUpgrade('facility', 'academy1');
      const same = seatCap();
      state.week = 30 + 52; const next = seatCap();
      state.week = 30 + 104; const after2 = seatCap();
      return { c0, same, next, after2, blocked, y: difficultyOf().seatYear };
    });
    check('施設　パイロット養成所は次の4月から毎年の枠を5割増やす（拡張は養成所が要る）',
      !acad.blocked && acad.same === acad.c0 && Math.abs(acad.next - acad.c0 - acad.y * 1.5) <= 1 && Math.abs(acad.after2 - acad.next - acad.y * 1.5) <= 1,
      `枠 ${acad.c0} → 買った年 ${acad.same} → 翌年 ${acad.next} → 翌々年 ${acad.after2}（毎年の枠 ${acad.y}）`);

    /* 日本一のトロフィー（2026-12-01）：イージー銅・ふつう銀・むずかしい金。セーブとは別に残る */
    const tro = await page.evaluate(() => {
      localStorage.removeItem(TROPHY_KEY);
      resetGame(); state.selectedBase = '福岡'; startGame(); state.difficulty = 'hard';
      const first = awardTrophy(), again = awardTrophy();
      resetGame();                                         /* セーブを消しても残る */
      const kept = !!loadTrophies().hard;
      window.showTutorialBrief = () => {}; startTutorial(); document.querySelectorAll('.event-modal').forEach(e => e.remove());
      const inTut = awardTrophy();
      refreshTitle();
      const shelf = { cells: document.querySelectorAll('#tsTrophy .tr-cell').length, on: document.querySelectorAll('#tsTrophy .tr-cell.on').length };
      localStorage.removeItem(TROPHY_KEY);
      return { first: first && first.t.n, fresh: first && first.fresh, againFresh: again && again.fresh, kept, inTut, shelf };
    });
    check('トロフィー　むずかしいで日本一になると金、2度目は「もう持っている」',
      tro.first === '金' && tro.fresh === true && tro.againFresh === false, `${tro.first}・2度目 ${tro.againFresh ? '新しく' : 'もう持っている'}`);
    check('トロフィー　セーブを消しても残り、タイトルの棚に出る（はじめての1年では出ない）',
      tro.kept && tro.inTut === null && tro.shelf.cells === 3 && tro.shelf.on === 1, `棚 ${tro.shelf.on}/${tro.shelf.cells}`);

    /* 年鑑と節目（2026-12-01） */
    const book = await page.evaluate(() => {
      resetGame(); state.selectedBase = '福岡'; startGame(); state.difficulty = 'easy'; state.cash = 1e11; window.showEventCard = () => {};
      const all = [0, 1, 2, 3, 4, 5, 6];
      for (let i = 0; i < 10; i++) { leasePlaneById('Q400'); const pl = state.planes[state.planes.length - 1];
        state.routes.push({ id: 'yb' + i, from: '福岡', stops: [['宮古','対馬','奄美','種子島','福江','屋久島','石垣','徳之島','壱岐','天草'][i] || '宮古'], park: '福岡',
          frequency: 7, fare: '普通', timeBand: DEP_SLOTS[i % 16].k, days: all, trips: 1, season: 'all', matWeeks: 16, aircraftId: pl.id }); }
      state.fleetSetup = null; openSecondBase('那覇');
      let ms = [];
      for (let w = 0; w < 53; w++) { invalidateInf(); settleWeek(); if (state._newMilestones) ms = ms.concat(state._newMilestones.map(m => m.id)); }
      celebrate([{ ic: '🛫', t: '路線10本' }]); const banner = !!document.getElementById('celebrate');
      const b0 = state.yearbook[0] || {};
      return { books: state.yearbook.length, ev: (b0.events || []).map(e => e.t), ms, banner, pax: state.paxTotal };
    });
    check('年鑑　年度末に1年ぶんが綴じられ、出来事が残る', book.books === 1 && book.ev.some(t => /拠点/.test(t)) && book.ev.some(t => /路線10本/.test(t)),
      `${book.books}冊・出来事 ${book.ev.join('・')}`);
    check('節目　届いた週に1度だけ祝う（帯は閉じなくていい）', book.ms.filter(x => x === 'r10').length === 1 && book.banner,
      `届いた節目 ${book.ms.join(',')}`);

    /* モーショングラフィックス（2026-12-22）。check.js は「動きを減らす」で開くので、ふだんは出ない */
    const mgr = await page.evaluate(() => {
      const o = { quiet: !mgOn() && !document.getElementById('mgLayer') };
      resetGame(); state.selectedBase = '福岡'; startGame(); o.quiet = o.quiet && !mgNow;
      mgSet(true); const snap = () => JSON.stringify([state.cash, state.week, state.planes.length, state.routes.length]), s0 = snap(); o.kinds = [];
      mgOpening(); o.kinds.push(mgNow && mgNow.kind); mgStop();
      mgBaseOpen(); o.kinds.push(mgNow && mgNow.kind); mgStop();
      showChapterClear({ n: '第1章　就航', g: '' }); o.kinds.push(mgNow && mgNow.kind);
      o.under = !!document.getElementById('chapterModal');           /* 札は映像の下に先に出来ている */
      document.getElementById('mgLayer').click(); o.skip = !mgNow && !document.getElementById('mgLayer') && !!document.getElementById('chapterModal');
      document.getElementById('chapterModal').remove();
      mgChapter({ n: '最終章　日本一' }, true); o.kinds.push(mgNow && mgNow.kind);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); o.key = !mgNow;
      /* どの場面も、最後のコマでは画面が抜けきっている（下が見えないまま消えない） */
      const c = document.createElement('canvas'); c.width = 390; c.height = 844; const g = c.getContext('2d'); o.left = [];
      [['open', {}], ['base', { base: '福岡', air: 'あ', x: 195, y: 380 }], ['chap', { no: '第1章', name: '就航', sub: '章クリア' }], ['top', mgTopData()]].forEach(([k, d]) => {
        mgFrame(k, d, MG_SEC[k] * .4, g, 390, 844); const mid = g.getImageData(195, 60, 1, 1).data[3];
        mgFrame(k, d, MG_SEC[k], g, 390, 844); const px = g.getImageData(0, 0, 390, 844).data; let n = 0; for (let i = 3; i < px.length; i += 4) if (px[i]) n++;
        o.left.push(mid === 255 ? n : -1); });
      o.same = s0 === snap(); mgSet(false); mgBaseOpen(); o.off = !mgNow; localStorage.removeItem(MG_KEY);
      return o;
    });
    check('映像　起動時・開業・章・日本一で出て、押せば飛ばせて、設定で消える（ゲームの状態は変えない）',
      mgr.quiet && mgr.kinds.join() === 'open,base,chap,top' && mgr.under && mgr.skip && mgr.key && mgr.off && mgr.same && mgr.left.every(n => n === 0),
      JSON.stringify(mgr));

    /* 地図で戦況と空白（2026-12-01） */
    const mapv = await page.evaluate(() => {
      resetGame(); state.selectedBase = '新千歳'; startGame(); state.cash = 1e11;
      state.trunkWar = { [key('新千歳', '羽田')]: { fare: 1, pain: {}, cuts: {}, won: 5, share: 1 }, [key('新千歳', '福岡')]: { fare: 0.7, pain: {}, cuts: {}, share: 0.15 } };
      state.panelView = 'airport'; state.selected = '旭川'; render();
      const r = { war: document.querySelectorAll('.war-leg').length, won: document.querySelectorAll('.won-leg').length, blank: document.querySelectorAll('.blank-leg').length };
      state.trunkWar = {}; return r;
    });
    check('地図　奪い合いは赤、奪い取った区間は金、選んだ空港から近くの空白へ点線', mapv.war === 1 && mapv.won === 1 && mapv.blank > 0 && mapv.blank <= 12,
      `奪い合い ${mapv.war}・奪取 ${mapv.won}・空白 ${mapv.blank}`);

    /* 国際線（2026-12-01） */
    const intl = await page.evaluate(() => {
      resetGame(); state.selectedBase = '福岡'; startGame(); state.difficulty = 'easy'; state.cash = 1e12; window.showEventCard = () => {};
      leasePlaneById('Q400'); leasePlaneById('A320'); state.fleetSetup = null;
      const q = state.planes[0], a = state.planes[1];
      const noBranch = (startIntlRoute('ソウル', '福岡', a.id), intlRouteCount());
      openIntlBranch('ソウル'); openIntlBranch('ホノルル');
      const notS = (startIntlRoute('ソウル', '仙台', a.id), intlRouteCount());
      const small = (startIntlRoute('ソウル', '福岡', q.id), intlRouteCount());
      const far = (startIntlRoute('ホノルル', '福岡', a.id), intlRouteCount());
      const self0 = carrierScores()['自社'];
      const noFrame = (startIntlRoute('ソウル', '福岡', a.id), intlRouteCount());
      buyIntlTraining();
      startIntlRoute('ソウル', '福岡', a.id); const ok = intlRouteCount() - noFrame;
      const self1 = carrierScores()['自社'];
      state.routes.push({ id: 'dom', from: '福岡', stops: ['対馬'], park: '福岡', frequency: 7, fare: '普通', timeBand: DEP_SLOTS[2].k, days: [0,1,2,3,4,5,6], trips: 1, season: 'all', matWeeks: 0 });
      assignRoute(a.id, 'dom'); const blocked = !state.routes.find(r => r.id === 'dom').aircraftId;
      const aw0 = intlAware('ソウル');
      for (let w = 0; w < 4; w++) { invalidateInf(); settleWeek(); }
      return { noBranch, notS, small, far, noFrame, ok, self0, self1, blocked, aw0, aw1: intlAware('ソウル'), rep: state.lastWeekReport.intl };
    });
    check('国際線　支店・Sランクの空港・150席以上・航続距離がそろわないと就航できない',
      intl.noBranch === 0 && intl.notS === 0 && intl.small === 0 && intl.far === 0 && intl.noFrame === 0 && intl.ok === 1,
      `支店なし${intl.noBranch}・Sでない${intl.notS}・小型機${intl.small}・航続不足${intl.far}・枠なし${intl.noFrame} → そろえて${intl.ok}`);
    check('国際線　国内の順位表には数えず、決算に出て、現地の知名度が育つ',
      intl.self0 === intl.self1 && intl.rep !== undefined && intl.rep !== 0 && intl.aw1 > intl.aw0,
      `自社の点数 ${intl.self0}→${intl.self1}・決算 ${Math.round((intl.rep || 0) / 1e6)}M・知名度 ${intl.aw0}→${intl.aw1}`);
    check('国際線　国際線の機体は国内線に載せられない', intl.blocked, '');
    const lh = await page.evaluate(() => {
      resetGame(); state.selectedBase = '羽田'; startGame(); state.cash = 1e12; window.showEventCard = () => {};
      const n = Object.keys(INTL_CITIES).length;
      const nyA320 = intlPlaneOk({ type: 'A320', density: 'std', service: 'std' }, intlKm('羽田', 'ニューヨーク'));
      const nyA350 = intlPlaneOk({ type: 'A350', density: 'std', service: 'std' }, intlKm('羽田', 'ニューヨーク'));
      openIntlBranch('ニューヨーク'); buyIntlTraining(); leaseIntlPlane('ニューヨーク', '羽田', 'A350');
      const r = state.intlRoutes[0];
      return { n, nyA320, nyA350, freqNY: r ? r.freq : 0, freqSeoul: intlMaxFreq('羽田', 'ソウル', 'A320') };
    });
    check('国際線　24都市・欧米は大型機で、1機では週4往復ほど（近距離は毎日）',
      lh.n === 24 && !lh.nyA320 && lh.nyA350 && lh.freqNY >= 3 && lh.freqNY < 7 && lh.freqSeoul === 7, JSON.stringify(lh));

    /* 2026-12-06：法人税・配当の方針・株主優待・株式交換 */
    const fin = await page.evaluate(() => {
      resetGame(); state.selectedBase = '福岡'; startGame(); state.cash = 1e12; window.showEventCard = () => {}; state.tutorialRun = false;
      const fy = fiscalYear(state.week);
      /* 利益100億・投資20億 → 24億 */
      state.yTaxGross = 100e8; state.yTaxCut = 20e8; state.taxLoss = [];
      const t1 = payCorpTax(fy);
      /* 赤字10億は繰り越し、翌年の黒字30億から引く → 6億 */
      state.yTaxGross = -10e8; state.yTaxCut = 0; const t2 = payCorpTax(fy + 1), carry = taxCarry();
      state.yTaxGross = 30e8; state.yTaxCut = 0; const t3 = payCorpTax(fy + 2);
      /* 機体を買うと、その代金が引ける */
      state.yTaxCut = 0; const t = Object.keys(aircraftCatalog).find(k => aircraftCatalog[k].cost > 0 && !seatGuard(k));
      buyPlaneById(t); const cutPlane = state.yTaxCut, price = aircraftCatalog[t].cost;
      /* 株を買っても引けない */
      const c0 = state.yTaxCut; buyStock(Object.keys(stockCatalog)[0], 1); const cutStock = state.yTaxCut - c0;
      /* 年度末の決算で実際に引かれる */
      state.yTaxGross = 0; state.yTaxCut = 0; state.taxLoss = []; state.lastTax = null;
      while (weekOfYear(state.week) !== 52) { state.yTaxGross += 1e8; state.week++; }
      const before = { g: state.yTaxGross }; settleWeek(); const paid = state.lastTax;
      /* 上場・優待・配当 */
      const unlisted = { perk: perkDemandMult(), cost: perkWeekCost(1e9) };
      state.shareUnits = IPO_UNITS; state.floatUnits = IPO_UNITS * 0.3; state.listed = true; state.ownMood = 1; state.ownMood0 = 1;
      state.ownPerk = 2; const perkOn = { mult: perkDemandMult(), cost: perkWeekCost(1e9) };
      state.floatUnits = IPO_UNITS * 0.15; const perkHalf = perkDemandMult();
      state.ownPerk = 0; const perkOff = perkDemandMult();
      state.floatUnits = IPO_UNITS * 0.3;
      state.divPayout = 0; const div0 = ownDividend(10e8); state.divPayout = 0.7; const div7 = ownDividend(10e8);
      state.floatUnits = IPO_UNITS * 0.6; state.divPayout = 0; const divAct = ownDividend(10e8), actBlock = activist();
      /* 株式交換：代金の半分を株で */
      state.floatUnits = IPO_UNITS * 0.3; state.divPayout = 0.5; state.lastMergeWeek = -9999; state.alliances = {};
      const tgt = Object.keys(rivals).filter(c => !['JAL', 'ANA'].includes(c) && carrierFreq(c) > 0).sort((a, b) => carrierWeight(a) - carrierWeight(b))[0];
      window.ownOrganicWeight = () => 1e9;
      const cost = memberCost(tgt), plan = swapPlan(cost), cash0 = state.cash, fl0 = state.floatUnits;
      allianceAction(tgt, 'swap');
      return { t1, t2, t3, carry, cutPlane, price, cutStock, paidTax: paid && paid.tax, gross: before.g, unlisted, perkOn, perkHalf, perkOff, div0, div7, divAct, actBlock,
        swap: { member: state.alliances[tgt] === 'member', cashUsed: Math.round(cash0 - state.cash), planCash: plan.cash, cost, addUnits: state.floatUnits - fl0, units: plan.units } };
    });
    check('税金　利益から投資を引いた額に50億円まで15%・超えたぶん30%・赤字は繰り越して翌年の黒字から引く',
      fin.t1 === 16.5e8 && fin.t2 === 0 && fin.carry === 10e8 && fin.t3 === 3e8, `${fin.t1 / 1e8}億・赤字の年 ${fin.t2}・繰越 ${fin.carry / 1e8}億・翌年 ${fin.t3 / 1e8}億`);
    check('税金　機体の代金は引ける・株は引けない・年度末の決算で納める',
      fin.cutPlane === fin.price && fin.cutStock === 0 && Math.abs(fin.paidTax - (Math.min(fin.gross, 50e8) * 0.15 + Math.max(0, fin.gross - 50e8) * 0.3)) < fin.gross * 0.02,
      `機体 ${fin.cutPlane / 1e8}億/${fin.price / 1e8}億・株 ${fin.cutStock}・納税 ${Math.round(fin.paidTax / 1e8)}億（決算の合計 ${Math.round(fin.gross / 1e8)}億）`);
    check('株主優待　上場して市場に株があるときだけ・持ち分30%で満額・需要が上がり売上の一部がかかる',
      fin.unlisted.perk === 1 && fin.unlisted.cost === 0 && Math.abs(fin.perkOn.mult - 1.05) < 1e-9 && fin.perkOn.cost === 35e6
      && Math.abs(fin.perkHalf - 1.025) < 1e-9 && fin.perkOff === 1, JSON.stringify({ on: fin.perkOn, half: fin.perkHalf }));
    check('配当の方針　0%なら配らない・70%は多く配る・市場の持ち分が過半数だと50%未満にできない',
      fin.div0 === 0 && fin.div7 === Math.round(10e8 * 0.3 * 0.7) && fin.actBlock && fin.divAct === Math.round(10e8 * 0.6 * 0.5),
      `0%→${fin.div0}・70%→${fin.div7 / 1e6}M・過半数で0%→${fin.divAct / 1e6}M`);
    check('株式交換　代金の半分までを自社株で払い、現金はそのぶん少なくて済む',
      fin.swap.member && fin.swap.cashUsed === fin.swap.planCash && fin.swap.cashUsed >= fin.swap.cost * 0.5 && fin.swap.cashUsed < fin.swap.cost && fin.swap.addUnits === fin.swap.units,
      `代金 ${Math.round(fin.swap.cost / 1e8)}億 → 現金 ${Math.round(fin.swap.cashUsed / 1e8)}億＋株 ${fin.swap.units}単元`);

    /* 2026-12-09：自社の株価は上場前から出る・売上と資産で上がる・公開価格＝想定株価×1.2 */
    const op = await page.evaluate(() => {
      resetGame(); state.selectedBase = '福岡'; startGame(); ensureStockPx();
      const h0 = (state.ownHist || []).length;
      for (let i = 0; i < 4; i++) settleWeek();
      const h1 = state.ownHist.length, listed = isListed();
      state.ownMood = 1; state.ownRevAvg = 1e8; const pLow = ownPx();
      state.ownRevAvg = 3e8; const pRev = ownPx();
      state.cash += 50e8; const pCash = ownPx();
      const want = ownIpoPx(); const sub = document.body.innerHTML;
      state.history = Array.from({ length: 12 }, () => ({ net: 1e8 })); state.worth0 = 1;
      const keepR = window.ipoReady, keepT = window.tutBlockMoney;
      window.ipoReady = () => ({ ok: true }); window.tutBlockMoney = () => null; const r = { ok: true };
      doIPO(0.3); const ipoPx = state.ipoPx; window.ipoReady = keepR; window.tutBlockMoney = keepT;
      return { h0, h1, listed, pLow, pRev, pCash, want, ipoOk: r.ok, ipoPx, histKept: state.ownHist.length > h1 };
    });
    check('自社株価　上場前から想定株価を毎週記録し、売上と資産が増えると上がる・公開価格＝想定株価×1.2',
      !op.listed && op.h1 >= op.h0 + 4 && op.pRev > op.pLow * 1.2 && op.pCash > op.pRev && op.ipoPx === op.want && op.histKept,
      `記録 ${op.h0}→${op.h1}週・売上 年52億→156億で ${op.pLow}→${op.pRev}円・資金+50億で ${op.pCash}円・公開価格 ${op.ipoPx}（想定×1.2＝${op.want}）`);

    /* 2026-12-09：株価ボード（全銘柄の前週比・騰落・ミニチャート、行で大きなチャートを切りかえ） */
    const bd = await page.evaluate(() => {
      resetGame(); state.selectedBase = '福岡'; startGame(); ensureStockPx();
      for (let i = 0; i < 6; i++) settleWeek();
      state.finTab = 'board'; state.boardPick = null;
      const d = document.createElement('div'); d.innerHTML = stockHtml();
      const rows = d.querySelectorAll('.brd-row[data-pick]').length, n = 2 + Object.keys(rivals).filter(c => carrierTradable(c)).length + Object.keys(stockCatalog).length;
      const t0 = d.querySelector('.brd-ttl b').textContent;
      state.boardPick = 'c:ANA'; d.innerHTML = stockHtml(); const t1 = d.querySelector('.brd-ttl b').textContent;
      return { rows, n, t0, t1, svg: !!d.querySelector('.brd-chart svg polyline'), minis: d.querySelectorAll('.brd-sp svg').length };
    });
    check('株価ボード　全銘柄（市場平均・自社・航空会社・取引先）を並べ、選んだ銘柄の大きなチャートを出す',
      bd.rows === bd.n && /市場平均/.test(bd.t0) && /ANA/.test(bd.t1) && bd.svg && bd.minis === bd.n,
      `${bd.rows}銘柄・チャート ${bd.t0} → ${bd.t1}`);

    /* 2026-12-20：他社の旅客を空港ごとに足すと、2024年度の実数（発着合計）の比になる */
    const cal = await page.evaluate(() => {
      resetGame(); state.selectedBase = '福岡'; startGame();
      const s = {}; rivalRoutes.forEach(r => { const x = r.frequency * paxPerFreq(r.carrier, r.from, r.to); [r.from, r.to].forEach(a => s[a] = (s[a] || 0) + x); });
      const T = Object.keys(REAL_PAX_2024).reduce((t, a) => t + (s[a] || 0), 0), R = Object.values(REAL_PAX_2024).reduce((a, b) => a + b, 0);
      const ratio = Object.keys(REAL_PAX_2024).map(a => [a, (s[a] || 0) / T / (REAL_PAX_2024[a] / R)]);
      const all = rivalRoutesBase.reduce((t, r) => t + r.frequency, 0) * 470, now = rivalRoutesBase.reduce((t, r) => t + r.frequency * paxPerFreq(r.carrier, r.from, r.to), 0);
      return { worst: ratio.reduce((w, x) => Math.abs(x[1] - 1) > Math.abs(w[1] - 1) ? x : w, ['', 1]), sameTotal: Math.abs(now / all - 1) < 0.01, okadama: paxPerFreq('ANA', '羽田', '丘珠'), avgAna: paxFit().avg['ANA'], haneda: paxPerFreq('ANA', '羽田', '新千歳'), saga: paxPerFreq('ANA', '羽田', '佐賀') };
    });
    check('他社の規模　空港ごとの旅客が2024年度の実数の比に合い、全体の合計は変わらない',
      Math.abs(cal.worst[1] - 1) < 0.03 && cal.sameTotal && cal.haneda > cal.saga && cal.okadama <= cal.avgAna + 1e-6,
      `いちばんずれた空港 ${cal.worst[0]} ${cal.worst[1].toFixed(3)}倍・1便あたり 羽田—新千歳 ${Math.round(cal.haneda)}人／羽田—佐賀 ${Math.round(cal.saga)}人・新しく開いた便は ${Math.round(cal.okadama)}人まで（ANAの平均）`);

    /* 2026-12-10：参入した他社は、自社の搭乗率が80%を切るか採算が合わなくなれば8週ごとに1便ずつ引く（居座らない） */
    const wd = await page.evaluate(() => {
      resetGame(); state.selectedBase = '福岡'; startGame(); state.cash = 9e9;
      leasePlaneById('Q400'); state.fleetSetup = null; state.shopOpen = false;
      state.draft = { stops: ['宮崎'], park: state.base, frequency: 1, fare: '普通', timeBand: 2, season: 'all', days: [0], trips: 1, planeId: null, pick: null };
      createRoute(); assignRoute(state.planes[0].id, state.routes[0].id);
      const r = state.routes[0], load = weeklyEstimate(r, state.planes[0]).perDay.legRows[0].load;
      state.rivalAdds = [{ carrier: 'ANA', from: '福岡', to: '宮崎', frequency: 3 }];
      state.week = 16; rivalReact(); const f1 = (state.rivalAdds.find(a => a.carrier === 'ANA' && !a.counter) || {}).frequency || 0;
      state.week = 17; rivalReact(); const f2 = (state.rivalAdds.find(a => a.carrier === 'ANA' && !a.counter) || {}).frequency || 0;
      return { load, f1, f2 };
    });
    check('他社の参入　自社の搭乗率が80%を切った区間からは8週ごとに1便ずつ引く',
      wd.load < 80 && wd.f1 === 2 && wd.f2 === 2, `自社の搭乗率 ${wd.load}%・参入 3便 → ${wd.f1}便（8週目）→ ${wd.f2}便（翌週は動かない）`);

    /* 2026-12-10：大手の反撃（3位以内・大手の55%に迫ると、いちばん客の多い区間に1日2便を1年） */
    const ct = await page.evaluate(() => {
      resetGame(); state.selectedBase = '福岡'; startGame(); state.cash = 9e9; state.earnSeed = 7;
      leasePlaneById('Q400'); state.fleetSetup = null; state.shopOpen = false;
      state.draft = { stops: ['宮崎'], park: state.base, frequency: 7, fare: '普通', timeBand: 2, season: 'all', days: [0,1,2,3,4,5,6], trips: 1, planeId: null, pick: null };
      createRoute(); assignRoute(state.planes[0].id, state.routes[0].id);
      const keep = window.carrierScores; state.rivalAdds = [];
      window.carrierScores = () => ({ '自社': 60, ANA: 100, JAL: 90, IBEX: 5 });
      let w = 6; for (; w < 6 + 13 * 20 && !state.rivalAdds.some(a => a.counter); w += 13) { state.week = w; majorCounter(); }
      const got = state.rivalAdds.filter(a => a.counter).map(a => a.carrier + ':' + a.from + '-' + a.to + ':' + a.frequency);
      /* 大手の30%しかないときは反撃しない */
      state.rivalAdds = []; window.carrierScores = () => ({ '自社': 25, ANA: 100, JAL: 90, IBEX: 5 });
      for (let x = 6; x < 6 + 13 * 20; x += 13) { state.week = x; majorCounter(); }
      const small = state.rivalAdds.length;
      /* 1年たつと週1便ずつ引く */
      state.rivalAdds = [{ carrier: 'ANA', from: '福岡', to: '宮崎', frequency: 2, counter: true, until: 100 }];
      state.week = 100; majorCounter(); const f1 = state.rivalAdds[0].frequency; state.week = 101; majorCounter(); const left = state.rivalAdds.length;
      window.carrierScores = keep;
      return { got, small, f1, left };
    });
    check('大手の反撃　大手の55%に迫ると上位2社が自社の区間に1日2便をぶつけ、1年で引いていく・小さいうちは来ない',
      ct.got.length >= 1 && ct.got.every(x => /福岡-宮崎|宮崎-福岡/.test(x) && /:2$/.test(x)) && ct.small === 0 && ct.f1 === 1 && ct.left === 0,
      `反撃 ${ct.got.join('・')}・30%のときの反撃 ${ct.small}件・期限後 ${ct.f1}便→${ct.left}件`);

    /* 2026-12-10：経営評価（日本一の週に5つを採点・難易度ごとの最高を残す） */
    const gd = await page.evaluate(() => {
      localStorage.removeItem(TROPHY_KEY);
      resetGame(); state.selectedBase = '福岡'; startGame(); state.difficulty = 'normal';
      state.week = 52 * 15; state.gradeAcc = { rev: 1000e8, net: 300e8, loadRev: 1000e8 * 95, emerg: 0, dump: 0 }; state.loan = 0;
      const g1 = gradeNow(); const t1 = awardTrophy();
      state.gradeAcc.emerg = 3; state.loan = netWorth(); const g2 = gradeNow(); awardTrophy();
      const rec = loadTrophies().normal;
      const d = document.createElement('div'); d.innerHTML = gradeHtml(state._grade);
      localStorage.removeItem(TROPHY_KEY);
      return { g1: g1.score, gg1: g1.g, parts: g1.parts.map(x => x.k + x.v).join(' '), g2: g2.score, best: rec.grade, fresh: t1.fresh, rows: d.querySelectorAll('.cg-row').length };
    });
    check('経営評価　日本一の週に5つ（速さ・稼ぐ力・搭乗率・ブランド・財務）で採点し、難易度ごとの最高を残す',
      gd.rows === 5 && gd.g1 > gd.g2 && gd.best.score === gd.g1 && gd.fresh && ['S', 'A', 'B', 'C', 'D'].includes(gd.gg1),
      `目安どおり・借入なし ${gd.gg1} ${gd.g1}点（${gd.parts}）→ 借入が多く緊急借入3回 ${gd.g2}点・残った最高 ${gd.best.g}`);

    /* 2026-12-10：市場の空気（30年で数倍・7割下げもある）・専用の乱数・客足は景気だけ・全期間チャート */
    const mk = await page.evaluate(() => {
      resetGame(); state.selectedBase = '福岡'; startGame(); ensureStockPx(); mkt().s = 22;
      let calls = 0; const orig = Math.random; Math.random = () => { calls++; return orig(); };
      const c0 = calls; for (let i = 0; i < 100; i++) moveMarket(); const used = calls - c0; Math.random = orig;
      state.mkt = null; mkt().s = 22; let hi = 0, lo = 9, pk = 0, dd = 0;
      for (let i = 0; i < 52 * 30; i++) { moveMarket(); const f = mktFactor(); hi = Math.max(hi, f); lo = Math.min(lo, f); pk = Math.max(pk, f); dd = Math.max(dd, 1 - f / pk); }
      const dem0 = econDemandMult(); mkt().m = Math.log(2.5); const dem1 = econDemandMult();
      state.mkt = null; for (let w = 1; w <= 12; w++) { state.week = w; pushLongHist(); }
      state.finTab = 'board'; state.boardSpan = 'all'; state.boardPick = 'mkt';
      const d = document.createElement('div'); d.innerHTML = stockHtml();
      return { used, range: hi / lo, dd, dem0, dem1, long: (mkt().long.mkt || []).length, allOn: !!d.querySelector('.brd-spb.on[data-span="all"]'), title: d.querySelector('.brd-ttl b').textContent };
    });
    check('市場の空気　30年で数倍の幅・7割前後の下落もある・専用の乱数（ほかの展開を変えない）・客足は変えない・全期間チャート',
      mk.used === 0 && mk.range > 2 && mk.dd > 0.5 && mk.dem0 === mk.dem1 && mk.long === 3 && mk.allOn && /市場平均/.test(mk.title),
      `幅 ${mk.range.toFixed(1)}倍・最大下落 ${Math.round(mk.dd * 100)}%・Math.random ${mk.used}回・長い記録 ${mk.long}点`);

    /* 2026-12-09（5）：取得単価・含み損益・指値・決算発表 */
    const pw = await page.evaluate(() => {
      resetGame(); state.selectedBase = '福岡'; startGame(); ensureStockPx(); state.cash = 1e12;
      state.stockPx.resort = 1000; state.stockLot = 5; buyStock('resort', 5);
      state.stockPx.resort = 3000; buyStock('resort', 5);
      const avg = basisOf('s:resort') / (10 * STOCK_UNIT);
      state.stockPx.resort = 2500; const ur = unrealized('s:resort');
      const tg0 = state.yTaxGross; sellStock('resort', 5); const rz = state.realized, left = basisOf('s:resort') / (5 * STOCK_UNIT), taxed = state.yTaxGross - tg0;
      /* 指値：買いは下がったら・売りは上がったら・届かなければ残る */
      state.orders = []; state.stockPx.power = 5000; addOrder('s:power', 'buy', 0.9); addOrder('s:resort', 'sell', 1.2);
      const o0 = state.orders.length, pw0 = stockUnits('power');
      state.stockPx.power = 4400; state.stockPx.resort = 2600; const n1 = processOrders();
      const pw1 = stockUnits('power'), rs1 = stockUnits('resort'), o1 = state.orders.length;
      state.stockPx.resort = 3100; const n2 = processOrders(); const rs2 = stockUnits('resort'), o2 = state.orders.length;
      /* 決算：13週ごと・景気が上りなら上振れが多い */
      let sd = 77; Math.random = () => { sd = (sd * 1103515245 + 12345) % 2147483648; return sd / 2147483648; };
      state.earn = {}; state.earnSeed = 12345; state.week = 26; econ().dir = 1; let up = 0, all = 0;
      for (let i = 0; i < 6; i++) { runEarnings(); Object.values(state.earn).forEach(a => { const e = a[a.length - 1]; if (e.w === state.week) { all++; if (e.s > 0) up++; } }); }
      state.week = 27; const none = runEarnings().length;
      const pxB = stockPx('oil'); buyStock('oil', 20); const pxA = stockPx('oil');
      const c = Object.keys(rivals).find(x => carrierTradable(x)); state.carrierMood[c] = 0.25; state.cShares = { [c]: carrierMaxUnits() };
      const yieldBottom = carrierDividend(c) * 52 / (carrierPx(c) * STOCK_UNIT * carrierMaxUnits());
      return { avg, ur, rz, left, taxed, impact: pxA / pxB, yieldBottom, loanYr: LOAN_RATE * 52, o0, pw0, pw1, rs1, o1, n1: n1.length, rs2, o2, n2: n2.join(''), up, all, none };
    });
    check('株価ボード　取得単価は平均・含み損益・売ると確定損益（平均単価で）',
      pw.avg === 2010 && pw.ur === (2500 - 2010) * 1000 * 10 && pw.rz === Math.round((2500 * 0.995 - 2010) * 1000 * 5) && pw.left === 2010,
      `平均 ${pw.avg}円（まとめ買いの値上がり込み）・含み ${pw.ur}・確定 ${pw.rz}・残りの単価 ${pw.left}円`);
    check('株　売って確定した損益は法人税の対象・取引先株もまとめ買いで値が上がる・底値の配当利回りは借入の金利より低い',
      pw.taxed === pw.rz && Math.abs(pw.impact - 1.04) < 0.002 && pw.yieldBottom < pw.loanYr,
      `課税 ${pw.taxed}・20単元で ×${pw.impact.toFixed(3)}・人気0.25の利回り ${(pw.yieldBottom * 100).toFixed(1)}%（金利 ${(pw.loanYr * 100).toFixed(1)}%）`);
    check('株価ボード　指値は狙った値段に届いた週に約定し、届かなければ残る',
      pw.o0 === 2 && pw.pw1 === pw.pw0 + 5 && pw.rs1 === 5 && pw.o1 === 1 && pw.rs2 === 0 && pw.o2 === 0 && /約定/.test(pw.n2),
      `電力 ${pw.pw0}→${pw.pw1}単元・リゾート ${pw.rs1}→${pw.rs2}単元・残り注文 ${pw.o1}→${pw.o2}`);
    check('株価ボード　決算は13週ごと・景気が上りなら上振れが多い', pw.up / pw.all > 0.55 && pw.none === 0,
      `上振れ ${pw.up}/${pw.all}`);

    /* 2026-12-09：株式分割（値打ちは同じ・株価は1/k・人気が少し上がる・52週に1回・分割後5,000円以上） */
    const sp = await page.evaluate(() => {
      resetGame(); state.selectedBase = '福岡'; startGame(); ensureStockPx();
      state.shareUnits = IPO_UNITS; state.floatUnits = IPO_UNITS * 0.3; state.listed = true; state.ipoPx = 20000;
      state.ownMood = 1; state.ownMood0 = 1; state.ownRevAvg = 0; state.cash += 1500e8; state.ownHist = [20000, ownPx()];
      const px0 = ownPx(), fl0 = ownFloatRate(), fv0 = ownFairValue(), cap0 = px0 * STOCK_UNIT * state.shareUnits;
      splitShares(2);
      const px1 = ownPx(), cap1 = px1 * STOCK_UNIT * state.shareUnits, units1 = state.shareUnits, ipo1 = state.ipoPx, h1 = state.ownHist[1];
      const fv1 = ownFairValue(); splitShares(2); const blockedWait = state.shareUnits === units1;
      state.week += 60; state.cash = 1e8; const why5 = splitWhy(5);
      return { px0, px1, fl0, fl1: ownFloatRate(), fv0, fv1, cap0, cap1, units1, ipo1, h1, blockedWait, why5 };
    });
    check('株式分割　株数2倍・株価はほぼ半分（人気+3%）・持ち分と値打ちは同じ・グラフも割り戻す・52週に1回・分割後5,000円未満は不可',
      sp.units1 === 20000 && Math.abs(sp.px1 / sp.px0 - 0.515) < 0.01 && sp.fl0 === sp.fl1 && sp.fv0 === sp.fv1 && sp.ipo1 === 10000 && sp.blockedWait && /5,000円/.test(sp.why5),
      `${sp.px0}円→${sp.px1}円・時価総額 ${Math.round(sp.cap0 / 1e8)}億→${Math.round(sp.cap1 / 1e8)}億・公開価格 ${sp.ipo1}円・${sp.why5}`);

    /* 2026-12-09：景気の波・割安な株で買収を安く・資金不足で株を売る */
    const ec = await page.evaluate(() => {
      let sd = 4242; Math.random = () => { sd = (sd * 1103515245 + 12345) % 2147483648; return sd / 2147483648; };
      resetGame(); state.selectedBase = '福岡'; startGame(); state.econ = null; ensureStockPx();
      const lv = [], dirs = new Set(), r = [], pw = [];
      for (let w = 0; w < 520; w++) { moveEcon(); moveStockPrices(); const e = econ(); lv.push(e.lvl); dirs.add(e.dir); r.push(stockPx('resort')); pw.push(stockPx('power')); state.week++; }
      const span = a => Math.max(...a) / Math.min(...a);
      /* 不況で人気0.7のとき10%買っておくと、買収の総額（株代＋残り）が値打ちより安い */
      state.week = 1; state.alliances = {}; state.cShares = {}; state.cash = 1e12;
      const c = 'IBEX'; state.carrierMood[c] = 0.7; const v = carrierValue(c);
      const lots = Math.round(carrierMaxUnits() * 0.1), cost0 = memberCost(c);
      const cash0 = state.cash; buyCarrierStock(c, lots); const paidShares = cash0 - state.cash; const rest = memberCost(c);
      /* 人気0.45の底で一気に半分買い占めると、値が上がって値打ちの半分より高くつく */
      state.cShares = {}; const c2 = 'IBEX'; state.carrierMood[c2] = 0.45; const v2 = carrierValue(c2), cashB = state.cash;
      buyCarrierStock(c2, Math.round(carrierMaxUnits() * 0.5)); const bulk = cashB - state.cash, moodAfter = carrierMood(c2);
      const back = carrierTradeCost(c2, -Math.round(carrierMaxUnits() * 0.5));
      /* 資金がマイナス・借入の枠もない → 持ち株を売って埋め、倒産しない */
      resetGame(); state.selectedBase = '福岡'; startGame(); ensureStockPx(); state.cash = 1e12; buyStock('power', 20);
      const hold = stockUnits('power') * STOCK_UNIT * stockPx('power');
      state.loan = loanLimit(); state.cash = -Math.round(hold / 3); window.showEventCard = () => {};
      settleWeek();
      return { mn: Math.min(...lv), mx: Math.max(...lv), dirs: dirs.size, rSpan: span(r), pSpan: span(pw), v, cost0, total: paidShares + rest,
        v2, bulk, moodAfter, back, sold: stockUnits('power') < 20, over: !!state.gameOver, cash: state.cash, demandLow: (() => { state.econ = { lvl: 0.7, dir: -1, wk: 0, grow: 1, hist: [0.7] }; return econDemandMult(); })() };
    });
    check('景気　上りと下りをくり返し、景気に敏感な銘柄ほど大きく動く', ec.dirs === 2 && ec.mn >= 0.68 && ec.mx <= 1.32 && ec.mx - ec.mn > 0.3 && ec.rSpan > ec.pSpan * 1.5,
      `景気 ${ec.mn.toFixed(2)}〜${ec.mx.toFixed(2)}・リゾート ${ec.rSpan.toFixed(1)}倍・電力 ${ec.pSpan.toFixed(1)}倍`);
    check('景気　他社の株が割安（PBR 0.7）のときに買っておくと、買収の総額が値打ちより安く済む', ec.total < ec.cost0 && ec.total < ec.v,
      `値打ち ${Math.round(ec.v / 1e8)}億 → 株 10%＋残り ${Math.round(ec.total / 1e8)}億`);
    check('景気　一気に買い占めると値が上がり、割安でも値打ちの半分より高くつく・すぐ売っても得はしない', ec.bulk > ec.v2 * 0.5 && ec.moodAfter > 1.5 && ec.back <= ec.bulk,
      `半分 ${Math.round(ec.bulk / 1e8)}億（値打ちの半分 ${Math.round(ec.v2 / 2e8)}億）・人気 ${ec.moodAfter.toFixed(2)}・売り戻し ${Math.round(ec.back / 1e8)}億`);
    check('景気　資金がマイナスで借りきれないときは、倒産の前に持ち株を売る・不況は客足が少し落ちる', ec.sold && !ec.over && ec.cash >= 0 && Math.abs(ec.demandLow - 0.955) < 1e-9,
      `売った ${ec.sold}・倒産 ${ec.over}・資金 ${Math.round(ec.cash / 1e6)}M・不況の客足 ×${ec.demandLow}`);

    /* 2026-12-06：国際線の乗り継ぎ客。国際線を飛ばす空港の国内線の需要が上がる（1日1往復＝+3%、最大+15%） */
    const feed = await page.evaluate(() => {
      resetGame(); state.selectedBase = '羽田'; startGame(); state.cash = 1e12; window.showEventCard = () => {}; state.tutorialRun = false;
      const before = intlFeedMult('羽田', '新千歳'), other = () => intlFeedMult('福岡', '那覇');
      for (let i = 0; i < 8; i++) state.planes.push({ id: 'FX' + i, type: 'A320', density: 'std', service: 'std', boughtWeek: state.week, age0: 0 });
      state.intlRoutes = [{ id: 'f0', city: 'ソウル', from: '羽田', planeId: 'FX0', freq: 7 }];
      const one = intlFeedMult('羽田', '新千歳'), oneBack = intlFeedMult('新千歳', '羽田');
      state.intlRoutes = [0, 1, 2, 3, 4, 5, 6, 7].map(i => ({ id: 'f' + i, city: 'ソウル', from: '羽田', planeId: 'FX' + i, freq: 7 }));
      const many = intlFeedMult('羽田', '新千歳');
      state.planes[0].downUntil = state.week + 5; state.intlRoutes = [state.intlRoutes[0]];
      const down = intlFeedMult('羽田', '新千歳');
      return { before, one, oneBack, many, down, other: other() };
    });
    check('国際線　国際線を飛ばす空港の国内線に乗り継ぎ客（1日1往復で+3%・最大+15%・整備中は無し）',
      feed.before === 1 && Math.abs(feed.one - 1.03) < 1e-9 && feed.oneBack === feed.one && Math.abs(feed.many - 1.15) < 1e-9 && feed.down === 1 && feed.other === 1,
      JSON.stringify(feed));

    /* 2026-12-04：機体の番号の重なり・国際線の機体の見え方・国際線の枠 */
    const ids = await page.evaluate(() => {
      resetGame(); state.selectedBase = '福岡'; startGame(); state.cash = 1e12; window.showEventCard = () => {};
      ['ATR72', 'ATR72', 'ATR72'].forEach(t => { buyPlaneById(t); state.fleetSetup = null; });
      sellPlane(state.planes[0].id); leasePlaneById('ATR72'); state.fleetSetup = null;
      const uniq = new Set(state.planes.map(p => p.id)).size === state.planes.length;
      const n0 = state.planes.length; const lp = state.planes[state.planes.length - 1]; if (lp.leased) returnLease(lp.id); else sellPlane(lp.id); const one = n0 - state.planes.length;
      /* 古いセーブの重なりは読み込みで付け直す */
      state.planes.push(Object.assign({}, state.planes[0])); saveGame(); loadGame();
      const fixed = new Set(state.planes.map(p => p.id)).size === state.planes.length;
      return { uniq, one, fixed };
    });
    check('機体　番号が重ならない（売る・返すと2機消える、を防ぐ）・古いセーブの重なりも直す', ids.uniq && ids.one === 1 && ids.fixed,
      `新しい番号が重ならない ${ids.uniq}・1機売って減ったのは ${ids.one}機・読み込みで直る ${ids.fixed}`);
    const iv = await page.evaluate(() => {
      resetGame(); state.selectedBase = '福岡'; startGame(); state.cash = 1e12; state.week = 300; window.showEventCard = () => {};
      openIntlBranch('ソウル'); buyIntlTraining();
      const fs0 = fleetSeats(); leaseIntlPlane('ソウル', '福岡', 'A320C');
      const pl = state.planes.find(p => p.intlRoute);
      const notCounted = !!pl && fleetSeats() === fs0 && intlSeats() === cabinConfig(pl).effSeats;
      state.panelView = 'fleet'; render();
      const txt = document.body.innerText;
      const shown = !planeFree(pl) && /国際線/.test(txt) && planePL(pl).rev > 0 && planeWeeklyOutlook(pl).rev > 0;
      const w = intlWeek(state.intlRoutes[0], pl), nightIn = w.night > 0 && w.netN === w.net - w.night;
      /* 国内の枠を埋めてから運休すると、借りた機体は返す（国内の上限の抜け道にしない） */
      while (seatRoom() >= 74) { const n = state.planes.length; leasePlaneById('ATR72'); state.fleetSetup = null; if (state.planes.length === n) break; }
      const before = state.planes.length; stopIntlRoute(state.intlRoutes[0].id);
      const returned = state.planes.length === before - 1 && seatRoom() >= -74;
      return { notCounted, shown, nightIn, returned };
    });
    check('国際線　機体は国内の座席の枠に数えず、国際線の枠に入る', iv.notCounted, '');
    const age = await page.evaluate(() => {
      resetGame(); state.selectedBase = '福岡'; startGame(); state.cash = 1e11; window.showEventCard = () => {};
      buyPlaneById('CRJ7'); buyPlaneById('A320'); state.fleetSetup = null;
      const [u, n] = state.planes;
      const used = u.age0 === 8 && n.age0 === 0;
      const older = maintFactorOf({ type: 'CRJ7', age0: 25, boughtWeek: state.week }) > maintFactorOf({ type: 'CRJ7', age0: 5, boughtWeek: state.week }) * 1.5;
      /* 路線に載せて、重整備の週から欠航になるか */
      state.routes.push({ id: 'hv', from: '福岡', stops: ['宮崎'], park: '福岡', frequency: 7, fare: '普通', timeBand: DEP_SLOTS[2].k, days: [0,1,2,3,4,5,6], trips: 1, season: 'all', matWeeks: 8, aircraftId: u.id });
      state.week = u.nextHeavy; const c0 = state.cash; settleWeek();
      const paid = c0 - state.cash > 0, down = planeDown(u);
      settleWeek(); const row = (state.lastWeekReport.rows || []).find(r => r.id === 'hv');
      return { used, older, down, cancelled: !!row && row.rev === 0 && row.cancelled > 0, next: u.nextHeavy - state.week };
    });
    check('機体の古さ　中古は年数つきで届き、古いほど整備費が重い・機齢6年ごとに重整備で欠航',
      age.used && age.older && age.down && age.cancelled && age.next > 52 * 5, JSON.stringify(age));
    const bk = await page.evaluate(() => {
      resetGame(); state.selectedBase = '福岡'; startGame(); state.cash = 1e10; window.showEventCard = () => {};
      buyPlaneById('A320'); state.fleetSetup = null;
      state.cash = -3e8; settleWeek(); const saved = !state.gameOver && state.cash >= 0 && state.loan > 0;
      state.gameOver = false; state.cash = -1e12; settleWeek(); const over = !!state.gameOver;
      state.gameOver = false; return { saved, over };
    });
    check('倒産　資金が少し足りないだけなら借入枠から自動で借りる・借りきれないと倒産', bk.saved && bk.over, JSON.stringify(bk));
    await page.reload(); await page.waitForTimeout(800);   /* ほかの項目が showEventCard を差し替えているので元に戻す */
    const pop = await page.evaluate(() => {
      resetGame(); state.selectedBase = '福岡'; startGame();
      const ev = { ic: '⛽', title: '燃料価格が高騰', desc: 'テスト', good: false, kind: 'fuel' };
      showEventCard(Object.assign({}, ev)); const m1 = !!document.getElementById('eventModal'); document.getElementById('eventModal')?.remove();
      showEventCard(Object.assign({}, ev)); const m2 = !!document.getElementById('eventModal'), t2 = !!document.getElementById('evToast');
      const ch = { ic: '✈', title: 'チャーター', desc: 'x', kind: 'charter', options: [{ label: 'a', run() {} }] };
      showEventCard(ch); showEventCard(ch); const choice = !!document.getElementById('eventModal'); document.getElementById('eventModal')?.remove();
      /* 四半期：2年目の途中は通知、年度末は開く */
      window.showQuarterReport0 = showQuarterReport; for (let i = 0; i < 14 && !state.lastQuarterReport; i++) settleWeek(); document.getElementById('quarterModal')?.remove(); document.getElementById('evToast')?.remove();
      const qm = Object.assign({}, state.lastQuarterReport, { from: 53, to: 65 });
      state.week = 66; state.lastQuarterReport = qm; showQuarterReport(); const qMid = !!document.getElementById('quarterModal');
      state.lastQuarterReport = Object.assign({}, qm, { from: 92, to: 104 }); state.week = 105; showQuarterReport(); const qEnd = !!document.getElementById('quarterModal');
      document.getElementById('quarterModal')?.remove();
      return { m1, m2, t2, choice, qMid, qEnd };
    });
    check('ポップアップ　選ぶところのない札は2回目から通知に・選ぶ札は開く・四半期は年度末だけ開く',
      pop.m1 && !pop.m2 && pop.t2 && pop.choice && !pop.qMid && pop.qEnd, JSON.stringify(pop));
    const home = await page.evaluate(() => {
      const r = {};
      for (const b of ['旭川', '福岡']) { resetGame(); state.selectedBase = b; startGame(); state.tutorialRun = false;
        const d = Object.keys(airports).find(x => x !== b && geo[x] && distanceKm(b, x) > 300);
        r[b] = { tier: baseTier().k, home: homeMult(b, d), other: homeMult(d, '那覇' === d ? '石垣' : '那覇') }; }
      return r;
    });
    check('本社の格　小さな空港の本社は本社発着の需要に上乗せ・大きな空港は上乗せなし',
      home['旭川'].home > 1 && home['旭川'].other === 1 && home['福岡'].home === 1, JSON.stringify(home));
    check('国際線　機体は「待機中」でなく国際線として見え、収支に売上が出る', iv.shown, '');
    check('国際線　見込みに夜間格納を含める・運休して国内の枠を超える借り機は返す', iv.nightIn && iv.returned, `夜間格納 ${iv.nightIn}・返却 ${iv.returned}`);

    check('お金・できごと　コンソールのエラー', errs.length === 0, errs.slice(0, 3).join(' / '));
    await page.close();
  }

  /* ───── 1画面に収める（2026-12-22）：機材と航路は縦に伸ばさず、ページでめくる ───── */
  {
    const page = await browser.newPage({ reducedMotion: 'reduce', viewport: { width: 1280, height: 800 } });
    const errs = [];
    page.on('pageerror', e => errs.push(e.message));
    page.on('console', m => { if (m.type() === 'error' && !/ERR_|Failed to load resource/.test(m.text())) errs.push(m.text()); });
    await page.goto(url, { waitUntil: 'domcontentloaded' }); await page.waitForTimeout(700);
    await page.evaluate(() => {
      hideTitle(); window.showEventCard = () => {}; resetGame(); state.selectedBase = '福岡'; startGame(); state.cash = 1e12; state.tutorial.done = true; seatCap = () => 1e6;
      const dests = Object.keys(airports).filter(d => d !== '福岡' && distanceKm('福岡', d) < 2000 && parseRunway(d) >= 1500).slice(0, 40);
      dests.forEach((d, i) => { leasePlaneById('A320'); const pl = state.planes[state.planes.length - 1];
        state.routes.push({ id: 'fit' + i, from: '福岡', stops: [d], park: '福岡', frequency: 7, fare: '普通', timeBand: DEP_SLOTS[2].k,
          days: [0, 1, 2, 3, 4, 5, 6], trips: 1, season: 'all', matWeeks: 16, aircraftId: pl.id }); });
      state.fleetSetup = null; settleWeek(); state.suggestions = buildSuggestions();
      document.querySelectorAll('.event-modal').forEach(e => e.remove()); render();
    });
    const over = [], miss = [], nav = {};
    for (const [w, h] of [[1280, 800], [1366, 650], [390, 844], [375, 667]]) {
      await page.setViewportSize({ width: w, height: h }); await page.waitForTimeout(150);
      const r = await page.evaluate(() => {
        const out = { over: [], miss: [], nav: [] };
        const de = document.documentElement, big = e => e.scrollHeight - e.clientHeight > 1 || e.scrollWidth - e.clientWidth > 1;
        ['airport', 'fleet', 'routes', 'company', 'promo'].forEach(v => { state.panelView = v; render(); pinNav();
          if (innerWidth <= 900) out.nav.push(Math.round(document.querySelector('.map-actions').getBoundingClientRect().top));
          if (de.scrollHeight > innerHeight || big(byId('panel'))) out.over.push(v);
          if (v !== 'fleet' && v !== 'routes') return;
          /* 全ページをめくって、1件も欠けず重ならないか。行が箱からはみ出していないか */
          const key = v === 'fleet' ? 'fleet' : 'routes', at = v === 'fleet' ? 'lbplane' : 'lbroute', got = [];
          lbUi.page[key] = 0; fillPage(key);
          for (let i = 0; i < 99; i++) {
            const box = document.querySelector('#panel .pg-box'), b = box.getBoundingClientRect();
            box.querySelectorAll('.lb-row').forEach(e => { got.push(e.dataset[at]); if (e.getBoundingClientRect().bottom > b.bottom + 1) out.over.push(v + 'の行'); });
            const nx = document.querySelector('#panel [data-pgd="1"]'); if (!nx || nx.disabled) break; nx.click();
          }
          const want = v === 'fleet' ? state.planes.length : state.routes.length;
          if (got.length !== want || new Set(got).size !== want) out.miss.push(v + got.length + '/' + want);
        });
        /* いまの目標が見えているか（スマホは上の帯、PCは地図の札）。本社に「独占候補」と出ないか */
        const vis = e => { const c = e && e.getBoundingClientRect(); return !!c && c.width > 0 && c.left >= 0 && c.right <= innerWidth && c.top >= 0 && c.bottom <= innerHeight; };
        ['airport', 'fleet', 'routes', 'company', 'promo'].forEach(v => { state.panelView = v; render(); if (!vis(innerWidth <= 900 ? byId('goalStrip') : document.querySelector('.chapter-bar'))) out.over.push('目標が見えない' + v); });
        state.panelView = 'airport'; state.selected = state.base; render(); if (/独占候補/.test(byId('panel').textContent)) out.over.push('本社に独占候補');
        const body = k => { const e = document.querySelector('#listWin .lw-body'); if (!e || big(e)) out.over.push('窓' + k); };
        ['pl', 'cost', 'deep', 'plane', 'time', 'fare'].forEach(t => { openListWin({ k: 'route', id: lbUi.ids.route[1], tab: t }); body(t); });
        openListWin({ k: 'time' }); body('時刻表'); openListWin({ k: 'fare', tab: 'set' }); body('一括'); openListWin({ k: 'fare', tab: 'trade' }); body('どれが得か');
        openListWin({ k: 'plane', id: state.planes[0].id }); body('機体'); closeListWin();
        /* 会社：5枚の札と、記録の窓。どのページでも、文字が箱の下や右で切れないこと */
        const flow = (root, k) => { const o = root.id === 'panel' ? root : root.querySelector('.lw-body,.shop-body,.pd-list,.paged') || root;
          if (de.scrollHeight > innerHeight || big(o)) out.over.push('会社' + k);
          const bx = root.querySelector('.pg-box'), b = bx.getBoundingClientRect(); let last = 0;
          bx.querySelectorAll('*').forEach(e => { if (e.children.length) return;
            for (const c of e.getClientRects()) { if (!c.width) continue; last = Math.max(last, c.right);
              if (e.closest('option,[hidden]')) continue;
              if (c.bottom > b.bottom + 2 || (c.left >= b.left && c.left < b.right - 4 && c.right > b.right + 2)) out.over.push('会社' + k + '「' + (e.textContent || e.tagName).slice(0, 8) + '」'); } });
          const sel = root.querySelector('.pg-bar select');   /* 最後のページまでめくれば、最後の文字が見える */
          if (sel) { sel.value = String(sel.options.length - 1); sel.dispatchEvent(new Event('change')); const bb = root.querySelector('.pg-box').getBoundingClientRect(); let mx = -1e9;
            root.querySelectorAll('.pg-box *').forEach(e => { if (!e.children.length) for (const c of e.getClientRects()) if (c.width) mx = Math.max(mx, c.right); });
            if (mx > bb.right + 2) out.miss.push('会社' + k + 'の終わり'); } };
        state.panelView = 'company'; render();
        ['week', 'info', 'road', 'rank', 'rec'].forEach(t => { document.querySelector('[data-cotab="' + t + '"]').click(); flow(byId('panel'), t); });
        const names = document.querySelectorAll('#panel [data-rec]').length; if (names !== recordItems().length) out.miss.push('記録' + names);
        [...recordItems().map(x => x.k), 'name', 'sys'].forEach(k => { openListWin({ k: 'rec', id: k }); flow(byId('listWin'), k); }); closeListWin();
        /* 空港・企画と、買い物・図鑑・機体の設定・長いお知らせ */
        state.panelView = 'airport'; state.selected = '福岡'; render(); flow(byId('panel'), '空港');
        airportItems('福岡').forEach(x => { openListWin({ k: 'ap', id: x.k }); flow(byId('listWin'), '空港' + x.k); });
        promoItems().forEach(x => { openListWin({ k: 'biz', id: x.k }); flow(byId('listWin'), '企画' + x.k); }); closeListWin();
        ['air', 'equip', 'facility'].forEach(t => { state.shopTab = t; openShop(); flow(byId('shopModal'), '買い物' + t); closeShop(); }); state.shopTab = 'air';
        openFleetSetup(state.planes[0].id); flow(byId('fleetModal'), '設定'); closeFleetSetup(true);
        openPedia(); ['plane', 'airport', 'carrier'].forEach(t => { document.querySelector(`[data-pdtab="${t}"]`).click(); flow(byId('pedia'), '図鑑' + t); document.querySelectorAll('.pd-head')[3].click(); flow(byId('pedia'), '図鑑を開く' + t); }); byId('pedia').remove();
        state.panelView = 'company'; render();
        /* つくる欄：3枚の札と、機体えらびの窓 */
        state.panelView = 'routes'; render(); byId('makeRouteTop').click();
        const mk = k => { if (de.scrollHeight > innerHeight || big(byId('panel')) || big(document.querySelector('.dm-main'))) out.over.push('つくる' + k); };
        mk('1'); document.querySelector('.dp-card').click(); mk('1b'); byId('draftNext').click(); mk('2');
        if (document.querySelectorAll('.dm-main .slot-seg .seg-btn').length !== 16) out.miss.push('時刻のマス');
        byId('draftNext').click(); mk('3'); document.querySelector('.plane-slot').click();
        if (big(document.querySelector('#planeModal .pw-body')) || [...document.querySelectorAll('.pw-card')].some(big)) out.over.push('機体えらび');
        document.querySelector('.pw-use:not([disabled])').click(); mk('3b');
        if (byId('commitRoute').disabled) out.miss.push('就航ボタン');
        const n0 = state.routes.length; byId('commitRoute').click(); if (state.routes.length !== n0 + 1) out.miss.push('就航');
        deleteRoute(state.routes[n0].id);
        return out;
      });
      r.over.forEach(x => over.push(w + ':' + x)); r.miss.forEach(x => miss.push(w + ':' + x)); if (r.nav.length) nav[w] = r.nav;
    }
    check('1画面　5つのタブ・買い物・図鑑・設定・明細の窓が、PCでもスマホでも縦にも横にもはみ出さない', !over.length, [...new Set(over)].slice(0, 6).join(' / '));
    check('1画面　ページをめくると、全部の路線と機体が1回ずつ出る・つくる欄から就航できる', !miss.length, miss.join(' / '));
    check('1画面　スマホでタブを替えても、タブの帯の場所が動かない', Object.values(nav).every(a => new Set(a).size === 1), JSON.stringify(nav));
    const op = await page.evaluate(() => {
      state.routes = state.routes.slice(0, 3); state.routes.forEach((r, i) => { r.timeBand = DEP_SLOTS[2 + i * 2].k; });   /* 枠を詰めこまない、普通の会社で */
      state.panelView = 'routes'; render();
      const q = s => document.querySelector('#listWin ' + s), r = state.routes[0], o = {};
      const f = byId('lbRouteFilter'); f.value = 'loss'; f.dispatchEvent(new Event('change'));
      o.filter = lbUi.ids.route.length === routeRows().filter(x => x.wk && !x.rest && x.wk.net < 0).length; lbUi.rf = 'all'; render();
      document.querySelector('#panel .lb-row').click(); o.open = !!q('.lw-body');
      openListWin({ k: 'route', id: r.id, tab: 'fare' }); const f0 = fareOf(r); q('[data-redit="fare"][data-v="1000"]').click(); o.fare = fareOf(r) === f0 + 1000;
      q('[data-lwtab="plane"]').click(); const p0 = r.aircraftId; q('.pick-plane:not(.on):not([disabled])').click(); o.plane = !!r.aircraftId && r.aircraftId !== p0;
      q('.rp-off').click(); o.off = !r.aircraftId && !!q('.lw-body');
      const n = state.routes.length; q('.rt-del').click(); o.ask = state.routes.length === n; q('.rt-del').click(); o.del = state.routes.length === n - 1 && !byId('listWin');
      state.panelView = 'fleet'; render(); document.querySelector('#panel .lb-row').click(); q('.fl-setup').click(); o.setup = !!byId('fleetModal'); closeFleetSetup(true); closeListWin();
      return o;
    });
    check('1画面　窓の中の操作（運賃・機材の載せ替え・外す・撤退の2度押し・機体の設定）が効く', Object.values(op).every(Boolean), JSON.stringify(op));
    const co = await page.evaluate(() => {
      const o = {}, q = s => document.querySelector('#listWin ' + s); state.panelView = 'company'; lbUi.co = 'info'; render();
      document.querySelector('#panel [data-rec="name"]').click(); byId('coName').value = 'てすと航空'; q('#coRename').click(); o.name = airlineName() === 'てすと航空' && !byId('listWin');
      openListWin({ k: 'rec', id: 'res' }); q('[data-res]:not([disabled])').click(); o.res = (state.research || 'none') !== 'none' && !!byId('listWin');
      openListWin({ k: 'rec', id: 'sys' }); q('[data-money="oku"],[data-money]:not(.on)').click(); o.money = state.moneyFmt !== 'sen'; setMoneyFmt('sen');
      openListWin({ k: 'rec', id: 'plane_pl' }); const n = state.planes.length; q('.lease-return').click(); o.lease = state.planes.length === n - 1;
      const p = state.planes[0]; p.leased = false; p.paid = 1e9; render(); q('.plane-sell').click(); o.ask = state.planes.length === n - 1; q('.plane-sell[data-c="1"]').click(); o.sell = state.planes.length === n - 2;
      const id = lbUi.win.id; q('[data-lwstep="1"]').click(); o.step = lbUi.win.id !== id; closeListWin(); return o;
    });
    check('1画面　会社の窓の操作（社名・調査・表示・返却・売却の2度押し・次の記録へ）が効く', Object.values(co).every(Boolean), JSON.stringify(co));
    /* タイトルと、本社をえらぶ前の画面。長いお知らせは真ん中だけをめくる形になる */
    const ts = [];
    for (const [w, h] of [[1280, 800], [1366, 650], [390, 844], [375, 667]]) {
      await page.setViewportSize({ width: w, height: h }); await page.waitForTimeout(120);
      ts.push(...await page.evaluate(async () => { const o = [], t = byId('titleScreen'), n = innerWidth + ':';
        t.classList.remove('hidden'); if (t.scrollHeight > innerHeight) o.push(n + 'タイトル' + t.scrollHeight);
        document.querySelector('[data-t="config"]').click(); const c = byId('tsConfig').getBoundingClientRect(); if (c.top < 0 || c.bottom > innerHeight) o.push(n + '設定' + c.top); hideTitle();
        resetGame(); state.base = state.selectedBase = null; state.selected = '松山'; state.panelView = 'airport'; render();
        const b = byId('setBase'), r = b && b.getBoundingClientRect(); if (document.documentElement.scrollHeight > innerHeight || !r || r.bottom > innerHeight) o.push(n + '本社えらび');
        showTutorialBrief(); await null; const k = document.querySelector('#tutBrief .event-card').getBoundingClientRect(), g = byId('tutStart').getBoundingClientRect(); if (k.top < 0 || k.bottom > innerHeight || g.bottom > innerHeight) o.push(n + '案内の札');
        g.width && byId('tutStart').click(); if (byId('tutBrief')) o.push(n + 'はじめるが効かない'); return o; }));
    }
    check('1画面　タイトル・設定・本社えらび・案内の札が画面に収まる', !ts.length, ts.join(' / '));
    /* 2026-12-24：一覧→1件、株価ボードの戻り、Esc、お知らせの位置 */
    const hand = [];
    for (const [w, h] of [[1280, 800], [390, 844], [375, 667]]) {
      await page.setViewportSize({ width: w, height: h }); await page.waitForTimeout(80);
      hand.push(...await page.evaluate(() => { const o = [], N = innerWidth + ':', q = x => document.querySelector(x), nar = isNarrow();
        hideTitle(); document.querySelectorAll('.event-modal').forEach(e => e.remove()); state.base = state.selectedBase = '福岡'; state.tutorial.done = true; state.cash = 5e10; state.panelView = 'promo'; render();
        const see = (e, b) => { if (!e || !b) return false; const r = e.getBoundingClientRect(), c = b.getBoundingClientRect(); return r.width > 0 && r.left >= c.left - 2 && r.right <= c.right + 2 && r.top >= c.top - 2 && r.bottom <= c.bottom + 2; };
        if (nar) {
          const one = (k, box, act) => { const b = q(`${box} [data-one="${k}"]`); if (!b) return o.push(N + k + 'の一覧がない'); b.click();
            if (!see(q(`${box} .one-bar`), q(box + ' .pg-box')) || !q(`${box} ${act}`)) o.push(N + k + 'の1件が開かない');
            const f = q(`${box} .one-bar+*`).getClientRects()[0]; if (Math.abs(f.left - q(box + ' .one-bar').getBoundingClientRect().left) > 8) o.push(N + k + 'の1件が次のページへ落ちる');
            q(`${box} .one-bar button`).click(); if (q(`${box} .one-bar`)) o.push(N + k + 'の一覧へ戻れない'); };
          openShop(); one('shop', '#shopModal', '.buy-lease'); closeShop();
          openListWin({ k: 'biz', id: 'intl' }); one('intl', '#listWin', '.intl-branch');
          state.finTab = 'shares'; openListWin({ k: 'biz', id: 'stock' }); one('stk', '#listWin', '.stk-btn'); one('car', '#listWin', '.cst-btn');
        }
        state.finTab = 'board'; openListWin({ k: 'biz', id: 'stock' });
        const rs = [...document.querySelectorAll('.brd-row[data-pick]')], id = rs[rs.length - 1].dataset.pick; lbUi.page.rec = 99; fillPage('rec'); rs[rs.length - 1].click();
        const bk = q('.brd-back'); if (bk) { bk.click(); if (!see(q(`.brd-row[data-pick="${id}"]`), q('#listWin .pg-box'))) o.push(N + '株価ボードの一覧へ戻れない'); } else if (nar) o.push(N + '戻る釦がない');
        const esc = () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        esc(); if (byId('listWin')) o.push(N + 'Escで窓が閉じない'); openShop(); esc(); if (byId('shopModal')) o.push(N + 'Escで買い物が閉じない'); openPedia(); esc(); if (byId('pedia')) o.push(N + 'Escで図鑑が閉じない');
        const m = document.createElement('div'); m.className = 'event-modal'; document.body.append(m); openListWin({ k: 'biz', id: 'ad' }); esc(); if (!byId('listWin')) o.push(N + '答える札の下の窓まで閉じる'); m.remove(); closeListWin();
        notice('お知らせの場所を確かめる'); const t = byId('toast').getBoundingClientRect(), wk = byId('advanceWeekBtn').getBoundingClientRect(); if (wk.width && t.top < wk.bottom && t.bottom > wk.top && t.left < wk.right && t.right > wk.left) o.push(N + 'お知らせが決算の釦を隠す');
        return o; }));
    }
    check('操作　一覧→1件→一覧・株価ボードの戻り・Esc・お知らせの位置', !hand.length, hand.join(' / '));
    /* 2026-12-24：空白の一覧は答えを出さない・0機0路線の画面・無線は1つずつ */
    const st0 = [];
    for (const [w, h] of [[1366, 650], [390, 844], [375, 667]]) {
      await page.setViewportSize({ width: w, height: h }); await page.waitForTimeout(80);
      st0.push(...await page.evaluate(() => { const o = [], N = innerWidth + ':', q = x => document.querySelector(x);
        hideTitle(); resetGame(); document.querySelectorAll('.event-modal').forEach(e => e.remove()); state.base = state.selectedBase = state.selected = '福岡'; state.tutorial.done = true; state.scenario = null;
        for (const v of ['fleet', 'routes']) { state.panelView = v; render(); const b = q('#panel .pg-box').getBoundingClientRect(), l = q('#panel .pg-empty').lastElementChild.getBoundingClientRect();
          if (!q('#panel .fs-row.now') || l.bottom > b.bottom + 1) o.push(N + v + 'の最初の3歩' + Math.round(l.bottom - b.bottom)); }
        q('[data-fs="gaps"]').click(); const g = [...document.querySelectorAll('#listWin [data-apgo]')], km = g.map(e => distanceKm('福岡', e.dataset.apgo));
        if (g.length < 20 || km.some((x, i) => i && x < km[i - 1])) o.push(N + '空白が近い順に全部出ていない');
        if (/¥|搭乗|\/週/.test(q('#listWin .lw-body').textContent)) o.push(N + '空白に見込みの額が出ている'); closeListWin();
        q('[data-fs]') && (state.panelView = 'fleet', render(), q('[data-fs="shop"]').click()); if (!byId('shopModal')) o.push(N + '1歩目から買い物が開かない'); closeShop();
        leasePlaneById('BN2'); closeFleetSetup(true); state.shopOpen = false; state.suggestions = buildSuggestions(); const sg = state.suggestions.find(x => x.t === 'newroute');
        if (!sg || state.suggestions.some(x => /¥/.test(x.title + x.sub) && /線を開く|空白/.test(x.title + x.sub)) || Object.keys(airports).some(d => d.length > 1 && sg.title.includes(d))) o.push(N + '提案が行き先を名指しする');
        state.panelView = 'routes'; render(); openListWin({ k: 'sug' }); const nr = [...document.querySelectorAll('#listWin button')].find(b => b.dataset.i === String(state.suggestions.indexOf(sg))); if (nr) nr.click(); if (!nr || !state.draftOpen || byId('listWin') || state.routes.length) o.push(N + '提案から航路づくりが開かない'); state.draftOpen = false;
        radioClear(); ['full', 'rival', 'season', 'weather', 'world'].forEach(k => radio(k, {})); if (document.querySelectorAll('.radio-bubble').length !== 1) o.push(N + '無線が重なる'); radioClear();
        return o; }));
    }
    check('遊び始め　最初の3歩・空白は事実だけを近い順に・無線は1つずつ', !st0.length, st0.join(' / '));
    check('1画面　コンソールのエラー', errs.length === 0, errs.slice(0, 3).join(' / '));
    await page.close();
  }

  await browser.close();
  srv.close();

  /* ───── 結果 ───── */
  const ng = results.filter(r => !r.ok);
  console.log('');
  results.forEach(r => console.log(`  ${r.ok ? '✅' : '❌'} ${r.name}${r.detail ? '　… ' + r.detail : ''}`));
  console.log(`\n  ${results.length - ng.length} / ${results.length} 件 通過${ng.length ? `　（${ng.length}件が失敗）` : ''}\n`);
  process.exit(ng.length ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
