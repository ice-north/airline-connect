/* ───────────────────────────────────────────────────────────────
   エアラインコネクト　日本一までの年数を測るボット
   ───────────────────────────────────────────────────────────────
   使い方：  node prototype/sim.js [本社] [難易度] [年数] [乱数の種]
     例：    node prototype/sim.js 福岡 normal 18
   必要なもの： Node.js と playwright（check.js と同じ）

   2026-11-30 に足した。難易度ごとの目安（上手に遊んで イージー5年・ふつう15年・むずかしい30年で1位）
   に合わせるとき、ずっと作業用の一時フォルダにあるボットで測っていた。
   数字を動かしたら、誰でもこれで測り直せるようにリポジトリに置く。

   「上手に遊ぶ」の中身（強いボット）：
   ・座席あたりの稼ぎがいちばん良い機種を選び、黒字の行き先を時間帯ごとに積む
   ・増やすのは直近13週の合計が黒字のときだけ。直近26週の合計が赤字の路線は畳む
   ・拠点は座席の条件がそろい、半年分の固定費が残るときに開く
   ・届く範囲でいちばん大きい会社を仲間にする（自社の路線の115%まで。上回るぶんは割増を払う）。
     足りないお金は銀行から借り、買収の時期が遠いときに返す
   ・ホテル（見込み週+3M超）・カード会社・拠点の鉄道・自治体の支援を使う
   ・資金に余裕があれば、拠点から出る中くらいの幹線（他社16〜30便）に賭ける（5年に1回まで）。
     入れる機数は取り分13%に届く最小（14機まで）。座席の枠が足りなければ、座席あたりの稼ぎが
     いちばん悪い機体を返す・売って空ける（保有座席の WAR_GIVE＝4割まで）
   ・切り替え：WAR=0 で奪い合いをしない。INTL=1 で国際線も使う。FIN=1 で上場・株主優待・株式交換も使う（例：INTL=1 node prototype/sim.js 福岡 normal 18）
   ・後半の余ったお金でパイロット養成所を買う
   1年ごとに1行と、日本一になった週を出す。100本・50機くらいまで、1年あたり数十秒。
   ─────────────────────────────────────────────────────────────── */
'use strict';
let chromium;try{({chromium}=require('playwright'));}catch(e){console.error('playwright が見つかりません（check.js と同じ準備が要ります）');process.exit(2);}const path=require('path');
const [BASE='福岡',DIFF='normal',YEARS='16',SEED='4242']=process.argv.slice(2);
/* 2026-12-06：遊び方の切り替え。WAR=0 で幹線の奪い合いをしない、INTL=1 で国際線も使う */
const STACK=process.env.STACK==='1',NOMERGE=process.env.NOMERGE==='1',DIAG=process.env.DIAG==='1';   /* 2026-12-10：NOMERGE=1 で買収をしない（自力だけで日本一まで何年か） */
const WAR=process.env.WAR!=='0',INTL=process.env.INTL==='1',FIN=process.env.FIN==='1',WAR_GIVE=+(process.env.WAR_GIVE||0.4);
(async()=>{
const b=await chromium.launch({args:['--no-sandbox']});const p=await b.newPage({reducedMotion:'reduce'});
const errs=[];p.on('pageerror',e=>errs.push(e.message));
await p.goto('file://'+path.join(__dirname,'play.html'));await p.waitForTimeout(1200);
await p.exposeFunction('logOut',s=>console.log(s));
await p.evaluate(async([BASE,DIFF,YEARS,SEED,WAR,INTL,WAR_GIVE,FIN,NOMERGE,DIAG,STACK])=>{
 Math.random=(()=>{let s=+SEED;return()=>{s=(s*1103515245+12345)%2147483648;return s/2147483648;};})();
 document.querySelectorAll('.title-screen,#tutorial,.tut-restore').forEach(e=>e.style.display='none');
 const names=Object.keys(airports);state.selectedBase=BASE;startGame();
 mkt().s=(+SEED*2654435761)|0;state.earnSeed=+SEED+1;   /* 2026-12-10：市場の空気と決算の乱数も乱数の種で固定（測るたびに同じ流れ） */
 const d=difficulties[DIFF];state.difficulty=DIFF;state.cash=d.cash;state.awareness=d.aware0;state.worth0=d.cash;initRegionAware(d.aware0);
 window.showEventCard=ev=>{if(ev.options)ev.options[ev.options.length-1].run();else if(ev.run)ev.run();};
 window.showChapterClear=()=>{};window.showQuarterReport=()=>{state.pendingQuarter=null};window.notice=()=>{};window.radio=()=>{};
 const all=[0,1,2,3,4,5,6],SL=DEP_SLOTS.filter((_,i)=>i%2===0);const chap=[];let rank1=null;
 /* 2026-12-04：中古機（CRJ700・E170・E190・A320ceo・737-800）も選ぶ。新造機だけだとリース料が売上の2〜3割を食い、
    むずかしいの結末が乱数しだい（買収できるかどうか）になっていた。上手な人は安い機体を使う */
 const TYPES=['Q400','ATR72','E175','A320','B738M','CRJ7','E170','E190','A320C','B737','A321C'].filter(t=>aircraftCatalog[t]);
 const bases=()=>[state.base,...subBases()];
 /* 2026-12-10：STACK=1 で、同じ区間に別の時間帯の便を重ねてよい（区間と時間帯の組で1本）。重ねないと、行き先を使い切ったところで伸びが止まる */
 const STK=r=>STACK?'#'+r.timeBand:'';
 const served=()=>{const s=new Set();state.routes.forEach(r=>{if(r.aircraftId)s.add([...new Set(routePath(r))].sort().join('|')+STK(r));});return s;};
 const cand={};
 const probe=(org,ty)=>({type:ty,density:'std',service:'std',id:'probe'});
 const candOf=(org,pl)=>{const k=org+pl.type;if(cand[k]&&state.week-cand[k].w<26)return cand[k].l;
   const m=aircraftCatalog[pl.type],need=reqRunway(pl.type);
   const l=names.filter(x=>x!==org&&geo[x]&&distanceKm(org,x)<=m.range&&parseRunway(x)>=need).map(x=>({x,n:weeklyEstimate({from:org,stops:[x],park:org,frequency:7,fare:'普通',timeBand:SL[2].k,days:all,trips:1,season:'all',matWeeks:8},pl).net}))
     .filter(o=>o.n>0).sort((a,b)=>b.n-a.n).slice(0,30);
   cand[k]={w:state.week,l};return l;};
 /* 座席あたりの稼ぎがいちばん良い機種（26週ごとに選び直す） */
 let bestType=null,btW=-99;
 const pickType=()=>{if(bestType&&state.week-btW<26)return bestType;
   let best=null;const sv=served();
   TYPES.forEach(t=>{const pl=probe(state.base,t);let s=0;
     bases().forEach(org=>{candOf(org,pl).filter(o=>!sv.has([org,o.x].sort().join('|'))).slice(0,4).forEach(o=>s+=o.n);});
     /* 上位4路線の稼ぎ（1機あたり約2路線ぶん）からリース料を引いて、座席あたりで比べる */
     const per=(s/2-leaseFeeOf(t))/aircraftCatalog[t].seats;if(!best||per>best.per)best={t,per};});
   bestType=best?best.t:'Q400';btW=state.week;return bestType;};
 const fill=(pl,org)=>{const sv=served();let added=0;
   for(const t of SL){let best=null;
     for(const o of candOf(org,pl)){const x=o.x;if(sv.has([org,x].sort().join('|')+STK({timeBand:t.k})))continue;
       const wk=weeklyEstimate({from:org,stops:[x],park:org,frequency:7,fare:'普通',timeBand:t.k,days:all,trips:1,season:'all',matWeeks:8},pl);
       if(wk.net>0&&(!best||wk.net>best.net))best={x,net:wk.net};}
     if(!best)continue;
     state.draft={stops:[best.x],park:org,frequency:7,fare:'普通',timeBand:t.k,season:'all',days:all,trips:1,planeId:null,pick:null};
     /* 2026-12-10：作れなかった（枠が満杯・同じ便が既にある等）ときに、最後の既存路線を取り上げていた。持ち主の機体が空いたまま残り、後半に空き機体が100機を超えていた */
     const n0=state.routes.length;try{createRoute();}catch(e){continue;}if(state.routes.length===n0)continue;
     const r=state.routes[state.routes.length-1];
     if(planeRoutes(pl).some(q=>routesClash(q,r,pl.type))){state.routes.pop();continue;}
     assignRoute(pl.id,r.id);if(!r.aircraftId){state.routes=state.routes.filter(q=>q.id!==r.id);continue;}
     sv.add([org,best.x].sort().join('|')+STK({timeBand:t.k}));added++;}
   return added;};
 const reserve=()=>weeklyFixedCost(1)*10;
 const expand=()=>{for(let k=0;k<6;k++){
     let ty=pickType();if(seatBlockWhy(seatsOfType(ty)))ty=TYPES.filter(t=>!seatBlockWhy(seatsOfType(t))).sort((a,b)=>seatsOfType(b)-seatsOfType(a))[0];
     if(!ty)return;
     const buy=state.cash>aircraftCatalog[ty].cost*5+reserve()*3;   /* 資金が薄いうちはリース */
     if(!buy&&state.cash<reserve()+leaseDepositOf(ty))return;
     const n=state.planes.length;if(buy)buyPlaneById(ty);else leasePlaneById(ty);if(state.planes.length===n)return;
     const pl=state.planes[state.planes.length-1];let ok=0;
     for(const org of bases().slice().reverse()){invalidateInf();ok=fill(pl,org);if(ok)break;}
     if(!ok){if(pl.leased)returnLease(pl.id);else sellPlane(pl.id);return;}}};
 const bad={},trail=[];let lastWar=-999;expand();
 const WEEKS=Math.round(+YEARS*52);
 for(let w=1;w<=WEEKS;w++){
   invalidateInf();settleWeek();maybeEvent();
   if(w%4===0){let c;while((c=checkChapter()))chap.push([state.week,c.n]);}
   if(state.gameOver){logOut('倒産 w'+state.week);break;}
   const rep=state.lastWeekReport;
   /* 直近26週の路線ごとの合計で畳む（季節で行き来する路線を残さない）。会社の直近13週の合計で増やすか決める */
   rep.rows.forEach(r=>{(bad[r.id]=bad[r.id]||[]).push(r.net);if(bad[r.id].length>26)bad[r.id].shift();});
   if(w%4===0)Object.keys(bad).forEach(id=>{if(String(id).startsWith('war'))return;const h=bad[id];
     if(h.length>=26&&h.reduce((a,b)=>a+b,0)<0){state.routes=state.routes.filter(x=>String(x.id)!==id);delete bad[id];}});
   trail.push(rep.net);if(trail.length>13)trail.shift();
   /* 2026-12-10：機材なしになった路線（機齢の入れ替えなど）を消す。残すと「同じ便がもうある」で同じ路線を作り直せず、
      むずかしいの後半に機体が減り続けた（人なら空いた路線に別の機体を載せる） */
   if(w%4===0)state.routes=state.routes.filter(r=>r.aircraftId||String(r.id).startsWith('war'));
   if(w%4===0){state.planes.filter(p=>planeFree(p)).forEach(p=>{if(p.leased)returnLease(p.id);else{const o=bases().slice().reverse().find(o=>fill(p,o));if(!o)sellPlane(p.id);}});
     if((trail.length>=13&&trail.reduce((a,b)=>a+b,0)>0)||!state.planes.length)expand();
     const cost=nextBaseCost();
     if(cost!=null&&fleetSeats()>=nextBaseSeats()&&state.cash>cost+weeklyFixedCost(0)*26+reserve()*2){const bs=bases();
       const cd=names.filter(a=>!bs.includes(a)&&canDevelop(a)&&bs.every(x=>distanceKm(a,x)>400)).sort((a,b)=>airports[b].p-airports[a].p)[0];
       if(cd){openSecondBase(cd);logOut(`拠点 w${w} ${cd}`);}}
     if(!NOMERGE&&state.week-(state.lastMergeWeek||-999)>=mergeCooldown()){const org=ownOrganicWeight();
       /* FIN=1：上場していれば、市場の持ち分が過半数にならない範囲で株式交換を使う */
       const swapOf=c=>{if(!FIN||!isListed())return null;const sp=swapPlan(memberCost(c));return sp&&sp.after<=0.5?sp:null;};
       const needOf=c=>{const sp=swapOf(c);return sp?sp.cash:memberCost(c);};
       /* 2026-12-08：買収が機材の値段（PBR 1倍）になったので、足りないぶんは銀行から借りる */
       const buf=weeklyFixedCost(0)*26+reserve()*2,can=state.cash-buf+loanRoom();
       const cs=Object.keys(rivals).filter(c=>!isOwned(c)&&!['JAL','ANA'].includes(c)&&carrierWeight(c)<=org*(typeof MERGE_STRETCH==='number'?MERGE_STRETCH:1)&&carrierFreq(c)>0&&needOf(c)<can).sort((a,b)=>carrierWeight(b)-carrierWeight(a));
       if(cs[0]&&!memberBlockedWhy(cs[0])){const c0=cs[0];
         const short=needOf(c0)-(state.cash-buf);if(short>0){const x=Math.min(loanRoom(),Math.ceil(short/1e8)*1e8);state.loan+=x;state.cash+=x;logOut(`🏦 w${w} 買収のため ${(x/1e8).toFixed(0)}億 借入（借入 ${(state.loan/1e8).toFixed(0)}億）`);}
         allianceAction(c0,swapOf(c0)?'swap':'member');logOut(`仲間 w${w}(${(w/52).toFixed(1)}y) ${c0} 重さ${Math.round(carrierWeight(c0))} 自力${Math.round(org)}${carrierWeight(c0)>org?' 格上':''}`);}}
     /* ── 強い手：ホテル・提携・幹線の奪い合い ── */
     const fixed26=weeklyFixedCost(0)*26;
     if(w%13===0&&state.cash>HOTEL.cost+fixed26+reserve()*2){
       const cs=[...new Set(state.routes.filter(r=>flying(r)).flatMap(r=>routePath(r)))].filter(c=>!hotelAt(c)).map(c=>({c,n:hotelWeek(c).net})).sort((a,b)=>b.n-a.n);
       if(cs[0]&&cs[0].n>3e6){buildHotel(cs[0].c);logOut(`ホテル w${w} ${cs[0].c} 見込み${(cs[0].n/1e6).toFixed(1)}M`);}}
     if(w%26===0){const fl=state.routes.filter(r=>flying(r));
       if(fl.length>=10&&!activeDeals('card').length)signDeal('card');
       if(fl.length>=10&&!dealOn('rail',state.base))signDeal('rail',state.base);
       fl.filter(r=>townEligible(r)&&!dealOn('town',r.id)&&!String(r.id).startsWith('war')).slice(0,3).forEach(r=>signDeal('town',r.id));}
     if(WAR&&w%13===0&&w-lastWar>=260&&!Object.keys(state.trunkWar||{}).some(k=>!state.trunkWar[k].won)&&state.cash>(DIFF==='hard'?60e8:120e8)){
       let best=null;
       [state.base,...subBases()].forEach(org=>{Object.keys(airports).forEach(d=>{if(d===org||!geo[d]||distanceKm(org,d)>aircraftCatalog.A320.range)return;
         const rf=routeCompetitors(org,d).reduce((a,x)=>a+x.frequency,0);if(rf<16||rf>30)return;
         if(state.routes.some(r=>String(r.id).startsWith('war')&&routePath(r).includes(d)&&routePath(r).includes(org)))return;
         if(!best||rf<best.rf)best={org,d,rf};});});
       /* 2026-12-06：入れる機数は「取り分13%に届く最小」（多くても14機）。それまでは他社便数の6割を入れようとして、座席の枠が足りず一度も仕掛けなかった */
       if(best){let n=0;{const keep=state.routes.slice(),keepP=state.planes.slice(),kk=key(best.org,best.d);
           for(let m=2;m<=14;m+=2){state.routes=keep.slice();state.planes=keepP.slice();
             for(let i=0;i<m;i++){const id='tmp'+i;state.planes.push({id,type:'A320',density:'std',service:'std',boughtWeek:state.week,age0:0});
               state.routes.push({id:'tmpr'+i,from:best.org,stops:[best.d],park:best.org,frequency:7,fare:'普通',timeBand:DEP_SLOTS[(i*3)%16].k,days:all,trips:1,season:'all',matWeeks:16,aircraftId:id});}
             invalidateInf();if(playerLegShare(kk)>=0.13){n=m;break;}}
           state.routes=keep;state.planes=keepP;invalidateInf();}
         if(!n){lastWar=w-130;}else{
         /* 枠が足りなければ、座席あたりの稼ぎがいちばん悪い借り物の機体を返して空ける（幹線に賭ける） */
         if(seatRoom()<n*180){const per=p=>{const rs=planeRoutes(p);if(!rs.length)return -1e18;return rs.reduce((a2,r)=>{const w=weeklyEstimate(r,p);return a2+w.net;},0)/cabinConfig(p).effSeats;};
           const cand=state.planes.filter(p=>!p.intlRoute&&!planeRoutes(p).some(r=>String(r.id).startsWith('war'))).sort((x,y)=>per(x)-per(y));
           let room=seatRoom();const give=[];for(const p of cand){if(room>=n*180)break;give.push(p);room+=cabinConfig(p).effSeats;}
           /* 賭けに回すのは保有座席の4分の1まで（全部返して賭けると、負けたとき立て直せない） */
           const gave=give.reduce((a2,p)=>a2+cabinConfig(p).effSeats,0);
           if(room>=n*180&&gave<=fleetSeats()*WAR_GIVE){give.forEach(p=>{const ids=planeRoutes(p).map(r=>r.id);ids.forEach(id=>{const r=state.routes.find(x=>x.id===id);if(r)r.aircraftId=null;});if(p.leased)returnLease(p.id);else sellPlane(p.id);state.routes=state.routes.filter(r=>!ids.includes(r.id));});invalidateInf();}}
         if(seatRoom()>=n*180){let made=0;
           for(let i=0;i<n;i++){const k0=state.planes.length;leasePlaneById('A320');if(state.planes.length===k0)break;const pl=state.planes[state.planes.length-1];
             state.routes.push({id:'war'+w+'_'+i,from:best.org,stops:[best.d],park:best.org,frequency:7,fare:'普通',timeBand:DEP_SLOTS[i%16].k,days:all,trips:1,season:'all',matWeeks:0,aircraftId:pl.id});made++;}
           lastWar=w;state.fleetSetup=null;invalidateInf();logOut(`⚔ w${w} ${best.org}—${best.d}（他社${best.rf}便）に${made}便`);}}}}
     /* 2026-12-06：INTL=1 のとき国際線も使う（国際線の枠を買い、いちばん割のいい都市へ借りた機体で就航。1年たって赤字ならやめる） */
     if(INTL&&w%13===0&&state.week>104){
       const org=[state.base,...subBases()].find(o=>airportRank(o).k==='S');
       if(org){
         const cs=Object.keys(INTL_CITIES).filter(c=>!(state.intlRoutes||[]).some(r=>r.city===c&&r.from===org)).map(c=>{const t=intlBestType(c,org);
           const v=withIntlAware(c,Math.max(intlAware(c),50),()=>intlWeek({city:c,from:org,freq:7},{type:t,density:'std',service:'std',id:'p'}));return {c,t,v:v.netN-leaseFeeOf(t)};}).filter(x=>x.v>0).sort((a,b)=>b.v-a.v);
         const b=cs[0];
         if(b){const need=(intlBranchOpen(b.c)?0:INTL_CITIES[b.c].branch)+(intlSeatRoom()<seatsOfType(b.t)?intlTrainCost():0)+leaseDepositOf(b.t);
           if(state.cash>need+fixed26+reserve()*4){if(!intlBranchOpen(b.c))openIntlBranch(b.c);if(intlSeatRoom()<seatsOfType(b.t))buyIntlTraining();
             leaseIntlPlane(b.c,org,b.t);logOut(`🌏 w${w} ${org}—${b.c}（${b.t}）見込み${(b.v/1e6).toFixed(1)}M 本数${intlRouteCount()}`);}}}
       (state.intlRoutes||[]).forEach(r=>{const p=state.planes.find(x=>x.id===r.planeId);if(p&&state.week-r.since>52){const w2=intlWeek(r,p);if(w2.netN-(p.leased?p.leaseFee:0)<0)stopIntlRoute(r.id);}});
     }
     /* 2026-12-06：FIN=1 のとき、上場（3年目から・30%）・配当は控えめ（30%）・株主優待（お金が余れば手厚く） */
     if(FIN&&w%13===0){
       if(!isListed()&&state.week>156&&ipoReady().ok){doIPO(0.3);logOut(`🏛 w${w} 上場 ${(state.ipoRaised/1e8).toFixed(0)}億`);}
       if(isListed()){if(!activist()&&state.divPayout!==0.3)state.divPayout=0.3;
         const want=state.cash>fixed26*4+reserve()*8?2:1;if((state.ownPerk||0)!==want){state.ownPerk=want;invalidateInf();}}}
     /* 2026-12-08：お金に余裕があり買収の時期が遠ければ、借入を返す（利息は年6.4%） */
     if(w%13===0&&state.loan>0&&mergeCooldown()-(state.week-(state.lastMergeWeek||-999))>52){const x=Math.min(state.loan,state.cash-fixed26-reserve()*4);if(x>1e8){state.cash-=x;state.loan-=x;}}
     /* 2026-12-05：機齢25年を超えた機体は入れ替える（返す・売る。空いた枠は expand が埋め直す） */
     if(w%13===0)state.planes.filter(p=>airframeAge(p)>=25&&!p.intlRoute).forEach(p=>{planeRoutes(p).slice().forEach(r=>{r.aircraftId=null;});if(p.leased)returnLease(p.id);else sellPlane(p.id);});
     /* パイロット養成所：後半の余ったお金を座席の枠に変える */
     /* 2026-12-05：買収の時期が近い（半年以内）ときは養成所を後回し。むずかしいで拡張（400億円）の直後に買収の時期が来て、
        小さな会社しか買えず38年でも1位に届かなかった */
     const mergeSoon=mergeCooldown()-(state.week-(state.lastMergeWeek||-999))<=26;
     if(w%13===0&&!mergeSoon)['academy1','academy2'].forEach(id=>{const it=facilityCatalog[id];
       if(it&&!(state.facilities||[]).includes(id)&&(!it.needs||(state.facilities||[]).includes(it.needs))&&state.cash>it.cost+fixed26+reserve()*4){buyUpgrade('facility',id);logOut(`🎓 w${w} ${it.name}`);}});
     Object.keys(state.trunkWar||{}).forEach(k=>{const wr=state.trunkWar[k];if(wr.won&&!wr._logged){wr._logged=1;logOut(`🏆 w${w} ${k} を奪取`);}});
     const r=ranking();if(r.selfRank===1&&!rank1){rank1=w;const gr=gradeNow();const mem=Object.keys(state.alliances||{}).filter(c=>state.alliances[c]==='member');logOut(`★ 機数 自社${state.planes.length}機＋傘下${mem.length}社${mem.reduce((t,c)=>t+carrierFleetN(c),0)}機（${mem.map(c=>c+carrierFleetN(c)).join('・')}）・ANA${carrierFleetN('ANA')}機`);logOut(`★ 1位 w${w}（${(w/52).toFixed(1)}年）評価 ${gr.g} ${gr.score}点（${gr.parts.map(x=>x.k+x.v+'['+x.tx+']').join(' ')}）`);}
     if(w%52===0){const own=ownOrganicWeight();
       if(DIAG){const rp=state.lastWeekReport||{},rows=rp.rows||[];const adds=state.rivalAdds||[];
         const down=state.planes.filter(p=>planeDown(p)).length,idle=state.planes.filter(p=>planeFree(p)).length,age=state.planes.reduce((t,p)=>t+airframeAge(p),0)/Math.max(1,state.planes.length);
         const thin=rows.filter(x=>(x.load||0)<60).length,loads=rows.map(x=>x.load||0).sort((a,b)=>a-b);
         const pr=(rows.reduce((t,x)=>t+(x.pax||0),0));
         logOut(`  診断 止まり${down} 空き${idle} 機齢${age.toFixed(1)} 他社の参入${adds.filter(a=>!a.counter).reduce((t,a)=>t+a.frequency,0)}便/${adds.filter(a=>!a.counter).length}区間 反撃${adds.filter(a=>a.counter).reduce((t,a)=>t+a.frequency,0)}便 路線${rows.length} 搭乗率60%未満${thin} 中央${loads[loads.length>>1]||0}% 週旅客(実績)${Math.round(rp.passengers||0)} 行の合計${Math.round(pr)} 景気${econ().lvl.toFixed(2)}${idle?' 空き機体 '+state.planes.filter(p=>planeFree(p)).slice(0,3).map(p=>p.type+'/'+airframeAge(p).toFixed(0)+'年'+(p.leased?'/借':'')).join(' '):''}`);}
       logOut(`${(w/52).toFixed(0)}年 ${(state.rivalAdds||[]).some(a=>a.counter)?`反撃${state.rivalAdds.filter(a=>a.counter).map(a=>a.carrier).join('/')} `:''}${state.loan>0?`借${(state.loan/1e8).toFixed(0)}億 `:''}${state.lastTax&&state.lastTax.tax?`税${(state.lastTax.tax/1e8).toFixed(0)}億 `:''}${FIN&&isListed()?`市場${Math.round(ownFloatRate()*100)}% `:''}${INTL?`intl=${intlRouteCount()}本 `:''}${state.seatBonus?`枠+${state.seatBonus} `:''}cash=${(state.cash/1e8).toFixed(0)}億 機体=${state.planes.length} 座席=${fleetSeats()}/${seatCap()} 路線=${state.routes.length} 自力=${Math.round(own)} rank=${r.selfRank} share=${r.selfShare}% | ${r.rows.slice(0,3).map(x=>x.name+':'+x.pax).join(' ')}`);}
     if(rank1&&w>rank1+8)break;}
 }
 logOut('chap '+JSON.stringify(chap));
},[BASE,DIFF,YEARS,SEED,WAR,INTL,WAR_GIVE,FIN,NOMERGE,DIAG,STACK]);
console.log('errors',errs.slice(0,5));await b.close();})();
