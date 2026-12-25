// 검색용 정적 페이지 만들기 (v3.18)
// 사이트 본체는 한 화면짜리(#주소)라서 검색 엔진이 포켓몬별 내용을 못 읽음 →
// pokedex.json으로 포켓몬별 페이지(/p/<id>)·티어 순위 페이지(/tier/<이름>)·sitemap.xml을 만들어 둠.
// **배포할 때 Cloudflare가 실행**(wrangler.jsonc의 build.command). 결과물(site/p, site/tier)은 저장소에 올리지 않음(.gitignore).
// Node 20, 외부 패키지 없음. 실행: node scripts/build-static.mjs
import { readFile, writeFile, mkdir, rm } from "node:fs/promises";

const BASE = "https://pyokemongo.ployka.me";
const SITE = "표켓몬고(PYOkemongo)";
const TYPES = ["normal","fire","water","grass","electric","ice","fighting","poison","ground","flying","psychic","bug","rock","ghost","dragon","dark","steel","fairy"];
const TKO = {normal:"노말",fire:"불꽃",water:"물",grass:"풀",electric:"전기",ice:"얼음",fighting:"격투",poison:"독",ground:"땅",flying:"비행",psychic:"에스퍼",bug:"벌레",rock:"바위",ghost:"고스트",dragon:"드래곤",dark:"악",steel:"강철",fairy:"페어리"};
const TCOL = {normal:"#a8a77a",fire:"#ee8130",water:"#6390f0",grass:"#7ac74c",electric:"#f7d02c",ice:"#96d9d6",fighting:"#c22e28",poison:"#a33ea1",ground:"#e2bf65",flying:"#a98ff3",psychic:"#f95587",bug:"#a6b91a",rock:"#b6a136",ghost:"#735797",dragon:"#6f35fc",dark:"#705746",steel:"#b7b7ce",fairy:"#d685ad"};
const CHART = {
 normal:{s:[],n:["rock","steel"],i:["ghost"]}, fire:{s:["grass","ice","bug","steel"],n:["fire","water","rock","dragon"],i:[]},
 water:{s:["fire","ground","rock"],n:["water","grass","dragon"],i:[]}, electric:{s:["water","flying"],n:["electric","grass","dragon"],i:["ground"]},
 grass:{s:["water","ground","rock"],n:["fire","grass","poison","flying","bug","dragon","steel"],i:[]}, ice:{s:["grass","ground","flying","dragon"],n:["fire","water","ice","steel"],i:[]},
 fighting:{s:["normal","ice","rock","dark","steel"],n:["poison","flying","psychic","bug","fairy"],i:["ghost"]}, poison:{s:["grass","fairy"],n:["poison","ground","rock","ghost"],i:["steel"]},
 ground:{s:["fire","electric","poison","rock","steel"],n:["grass","bug"],i:["flying"]}, flying:{s:["grass","fighting","bug"],n:["electric","rock","steel"],i:[]},
 psychic:{s:["fighting","poison"],n:["psychic","steel"],i:["dark"]}, bug:{s:["grass","psychic","dark"],n:["fire","fighting","poison","flying","ghost","steel","fairy"],i:[]},
 rock:{s:["fire","ice","flying","bug"],n:["fighting","ground","steel"],i:[]}, ghost:{s:["psychic","ghost"],n:["dark"],i:["normal"]},
 dragon:{s:["dragon"],n:["steel"],i:["fairy"]}, dark:{s:["psychic","ghost"],n:["fighting","dark","fairy"],i:[]},
 steel:{s:["ice","rock","fairy"],n:["fire","water","electric","steel"],i:[]}, fairy:{s:["fighting","dragon","dark"],n:["fire","poison","steel"],i:[]}
};
const CPM = { 15: 0.51739395, 20: 0.59740001, 25: 0.667934, 40: 0.79030001, 50: 0.84029999 };
const LEAGUE = { great: "슈퍼리그", ultra: "하이퍼리그", master: "마스터리그" };
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const art = dex => `https://raw.githubusercontent.com/PokeAPI/sprites/master/sprites/pokemon/other/official-artwork/${dex}.png`;
const cp = (st, lv) => Math.max(10, Math.floor((st[0] + 15) * Math.sqrt(st[1] + 15) * Math.sqrt(st[2] + 15) * CPM[lv] ** 2 / 10));
const tcol = t => ({ S: "#ff9d5c", A: "#ffd84d", B: "#7be38a", C: "#6cc4ff" }[String(t)[0]] || "#6fb39a");
const tb = t => t ? `<span class="tb" style="--tc:${t === "S+" ? "#ff7eb6" : tcol(t)}">${esc(t)}</span>` : `<span class="tb none">—</span>`;
const chip = t => `<span class="ty" style="--c:${TCOL[t]}">${TKO[t]}</span>`;
// 받침에 맞는 조사: 은/는
const eun = w => { const ch = String(w).charCodeAt(String(w).length - 1); return ch >= 0xac00 && ch <= 0xd7a3 ? w + ((ch - 0xac00) % 28 ? "은" : "는") : w + "은(는)"; };
const plus = f => esc(f).replace(" (플러스 기술)", ' <span class="ptag">+기술MAX</span>');

const CSS = `:root{--ink:#bff7de;--dim:#6fb39a;--faint:#2f5a52;--amber:#ffd36b}
*{box-sizing:border-box}html,body{margin:0;background:#141720;color:var(--ink);font-family:"Nanum Gothic Coding","Apple SD Gothic Neo","Malgun Gothic",ui-monospace,monospace;line-height:1.55}
a{color:inherit}body{padding:12px 10px 40px;display:flex;justify-content:center}
.wrap{width:100%;max-width:760px;background:#0b2124;border:10px solid #2b3140;border-radius:22px;padding:14px 13px 18px}
.brand{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:10px;font-size:13px}
.brand a.logo{font-weight:700;letter-spacing:1px;color:#cfd6e6;text-decoration:none;font-size:17px}
.brand nav a{color:var(--dim);margin-left:10px;text-decoration:none;font-size:12.5px}
.crumb{font-size:11.5px;color:var(--dim);margin-bottom:8px}.crumb a{text-decoration:none}
h1{font-size:20px;margin:4px 0 8px;line-height:1.35}h2{font-size:14px;color:var(--dim);letter-spacing:1px;margin:20px 0 8px;border-bottom:1px solid var(--faint);padding-bottom:4px;font-weight:700}
p{margin:6px 0;font-size:13.5px}
.hero{display:flex;gap:12px;align-items:center}.hero img{width:104px;height:104px;object-fit:contain;background:rgba(0,0,0,.28);border:1px solid var(--faint);border-radius:12px;flex:none}
.ty{display:inline-block;font-size:11.5px;font-weight:700;padding:2px 9px;border-radius:999px;border:1px solid var(--c);color:var(--c);margin:0 4px 4px 0}
.tb{display:inline-block;min-width:32px;text-align:center;font-weight:700;font-size:14px;padding:1px 5px;border-radius:6px;background:var(--tc);color:#101418}.tb.none{background:none;border:1px dashed var(--faint);color:var(--dim)}
.sum{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;margin-top:10px}.sum div{border:1px solid var(--faint);border-radius:10px;padding:7px 4px;text-align:center;font-size:11.5px;color:var(--dim);background:rgba(0,0,0,.22)}.sum b{display:block;margin:3px 0}.sum small{display:block;font-size:10.5px;line-height:1.35}
ul.rows{list-style:none;margin:0;padding:0}ul.rows li{display:flex;align-items:center;gap:8px;padding:6px 2px;border-bottom:1px dashed rgba(47,90,82,.6);font-size:13px}ul.rows li small{color:var(--dim);margin-left:auto;white-space:nowrap;font-size:11.5px}
.ptag{font-size:10px;background:var(--amber);color:#101418;border-radius:4px;padding:0 4px;font-weight:700;white-space:nowrap}
.cpt{display:grid;grid-template-columns:repeat(5,1fr);gap:5px}.cpt div{border:1px solid var(--faint);border-radius:9px;text-align:center;padding:5px 2px;font-size:10.5px;color:var(--dim)}.cpt b{display:block;font-size:16px;color:var(--amber)}
.cta{display:block;text-align:center;margin:18px 0 6px;padding:12px;border-radius:12px;background:#bff7de;color:#0b2124;font-weight:700;text-decoration:none;font-size:14.5px}
.links a{display:inline-block;margin:0 6px 6px 0;padding:4px 10px;border:1px solid var(--faint);border-radius:999px;font-size:12px;text-decoration:none}
table{width:100%;border-collapse:collapse;font-size:12.5px}th{color:var(--dim);font-weight:400;text-align:left;font-size:11px;padding:4px}td{padding:6px 4px;border-top:1px dashed rgba(47,90,82,.6);vertical-align:middle}td.r{color:var(--dim);width:28px}td small{display:block;color:var(--dim);font-size:11px}td a{text-decoration:none;font-weight:700}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(96px,1fr));gap:5px}.grid a{border:1px solid var(--faint);border-radius:8px;padding:5px 6px;font-size:12px;text-decoration:none;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.foot{margin-top:22px;font-size:11px;color:var(--dim);line-height:1.6}`;

function page({ path, title, desc, image, body, crumbs, noindex }) {
  const url = BASE + path;
  const ld = { "@context": "https://schema.org", "@type": "BreadcrumbList",
    itemListElement: crumbs.map(([n, p], i) => ({ "@type": "ListItem", position: i + 1, name: n, item: BASE + p })) };
  return `<!DOCTYPE html>
<html lang="ko">
<head>
<meta charset="utf-8">
<script>if(location.hostname==="pogo.hhhpyo.cloud")location.replace("${BASE}"+location.pathname+location.search+location.hash);</script>
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}">
<link rel="canonical" href="${url}">${noindex ? '\n<meta name="robots" content="noindex,follow">' : ""}
<meta property="og:type" content="article">
<meta property="og:site_name" content="PYOkemongo">
<meta property="og:url" content="${url}">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:image" content="${image || art(25)}">
<meta property="og:locale" content="ko_KR">
<meta name="twitter:card" content="summary">
<link rel="icon" type="image/png" href="/icons/favicon-48.png">
<meta name="theme-color" content="#2b3140">
<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, "\\u003c")}</script>
<style>${CSS}</style>
</head>
<body>
<div class="wrap">
<div class="brand"><a class="logo" href="/">PYOkemongo</a><nav><a href="/tier/raid">레이드 티어</a><a href="/tier/dmax">다이맥스</a><a href="/p/">도감</a></nav></div>
<div class="crumb">${crumbs.map(([n, p], i) => i < crumbs.length - 1 ? `<a href="${p}">${esc(n)}</a> › ` : esc(n)).join("")}</div>
${body}
<div class="foot">${SITE}는 개인이 만든 비공식 팬 사이트예요. 포켓몬 · Pokémon GO의 이름과 그림에 대한 권리는 각 권리자에게 있어요.<br>데이터 갱신 ${esc(UPDATED)} · 출처: PvPoke, PokeMiners, PokeAPI</div>
</div>
</body>
</html>
`;
}

let UPDATED = "";

async function main() {
  const d = JSON.parse(await readFile("site/data/pokedex.json", "utf8"));
  const cards = d.cards.filter(c => /^[a-z0-9_]+$/.test(c.id));
  const byId = Object.fromEntries(cards.map(c => [c.id, c]));
  const ORDER = d.tierRule?.names || ["S+","S","S-","A+","A","A-","B+","B","B-","C+","C","C-"];
  const rank = t => { const i = ORDER.indexOf(t); return i < 0 ? 99 : i; };
  UPDATED = d.updated || new Date().toISOString().slice(0, 10);
  const [yy, mm] = UPDATED.split("-"); const WHEN = `${yy}년 ${+mm}월`;
  const today = new Date(Date.now() + 9 * 36e5).toISOString().slice(0, 10);

  await rm("site/p", { recursive: true, force: true }); await rm("site/tier", { recursive: true, force: true });
  await mkdir("site/p", { recursive: true }); await mkdir("site/tier", { recursive: true });
  const urls = [["/", today]];

  // 그 카드(진화 전이면 최종 진화들)의 모드별 줄
  const rowsOf = (c, mode) => { const t = c.tiers?.[mode]; return t ? [...(t.n || []), ...(t.s || [])].sort((a, b) => rank(a.t) - rank(b.t) || a.r - b.r) : []; };
  const finalsOf = c => c.final ? [c] : ((c.evo || []).at(-1) || []).map(id => byId[id]).filter(x => x && x.id !== c.id);
  const lineName = (r, mode) => mode === "pvp" ? esc(r.w) : `${plus(r.f)}${mode === "dmax" && !/탱커/.test(r.f) ? " 딜러" : ""} · ${esc(r.w)}`;

  // ---------- 포켓몬별 페이지 ----------
  for (const c of cards) {
    const fin = finalsOf(c), multi = fin.length > 1;
    const modeRows = mode => fin.flatMap(f => rowsOf(f, mode).map(r => ({ ...r, who: f }))).sort((a, b) => rank(a.t) - rank(b.t) || a.r - b.r);
    const R = { raid: modeRows("raid"), dmax: modeRows("dmax"), pvp: modeRows("pvp") };
    const best = m => R[m][0];
    const sumCell = (m, label) => { const b = best(m); return `<div>${label}<b>${tb(b?.t)}</b><small>${b ? (multi || !c.final ? esc(b.who.ko) + " " : "") + (m === "pvp" ? esc(b.w) : esc(b.f.replace(" (플러스 기술)", "")) + " · " + esc(b.w)) + ` ${b.r}위` : "순위권 밖"}</small></div>`; };
    // 상성
    const mult = a => c.types.reduce((x, t) => x * (CHART[a].s.includes(t) ? 1.6 : CHART[a].n.includes(t) ? 0.625 : CHART[a].i.includes(t) ? 0.390625 : 1), 1);
    const grp = { "이중약점": [], "약점": [], "반감": [], "이중반감": [] };
    for (const a of TYPES) { const m = mult(a); if (m > 2) grp["이중약점"].push(a); else if (m > 1.01) grp["약점"].push(a); else if (m < 0.5) grp["이중반감"].push(a); else if (m < 0.99) grp["반감"].push(a); }
    // 레이드 카운터: 이 포켓몬의 약점 타입 딜러 중 (점수 × 상성) 높은 순 (같은 포켓몬·같은 모습은 한 번만)
    const ctrMap = new Map();
    for (const t of TYPES) { const m = mult(t); if (m <= 1.01) continue;
      for (const r of (d.raid[t] || []).slice(0, 40)) { const sh = (r.tg || []).includes("s") && !/그림자/.test(r.n);
        const key = r.id + (sh ? "|s" : "") + "|" + r.n, sc = r.er * m / 1.6;
        if (!ctrMap.has(key) || ctrMap.get(key).sc < sc) ctrMap.set(key, { ...r, w: t, sc, sh }); } }
    const ctr = [...ctrMap.values()].sort((a, b) => b.sc - a.sc).slice(0, 8);
    const ctrName = r => (r.sh ? "그림자 " : "") + r.n;
    const ctrHtml = ctr.length ? `<h2>${esc(c.ko)} 레이드 카운터 (상대할 때 좋은 포켓몬)</h2><ul class="rows">${ctr.map((r, i) => `<li><span style="color:var(--dim);width:16px">${i + 1}</span><span>${byId[r.id] ? `<a href="/p/${r.id}">${esc(ctrName(r))}</a>` : esc(ctrName(r))}${(r.tg || []).includes("p") ? ' <span class="ptag">+기술MAX</span>' : ""}<br><small style="margin:0">${esc(r.mv || "")}</small></span><small>${chip(r.w)}</small></li>`).join("")}</ul><p style="font-size:11.5px;color:var(--dim)">내 포켓몬으로 파티를 짜려면 사이트의 상성표 · 파티 추천을 써 보세요.</p>` : "";
    const weakTxt = [...grp["이중약점"].map(t => TKO[t] + "(이중)"), ...grp["약점"].map(t => TKO[t])].join("·");
    // 추천 스킬
    const rec = c.rec, top = rec && (rec.e || rec.n);
    const recHtml = rec && top ? `<h2>추천 스킬</h2>
<p>${chip(rec.t)} <b>${esc(top.f)}</b> · <b>${esc(top.c)}</b>${rec.e ? ` <small>(레거시·이벤트 기술 포함)</small>` : ""}</p>
${rec.e && rec.n ? `<p>또는 일반 기술머신으로: ${esc(rec.n.f)} · ${esc(rec.n.c)}</p>` : ""}
${(rec.plus || []).map(p => `<p>메가 플러스 기술: <b>${esc(p.move)}</b> (${esc(p.mega)})</p>`).join("")}
${rec.s2 && (rec.s2.e || rec.s2.n) ? `<p>2번째 스페셜어택: ${esc((rec.s2.e || rec.s2.n).c)} (${TKO[(rec.s2.e || rec.s2.n).t] || ""})</p>` : ""}` : "";
    const detail = (m, label) => R[m].length ? `<h2>${label}</h2><ul class="rows">${R[m].slice(0, 8).map(r => `<li>${tb(r.t)}<span>${multi || !c.final ? `<a href="/p/${r.who.id}">${esc(r.who.ko)}</a> ` : ""}${lineName(r, m)}</span><small>${r.r}위${m === "pvp" ? "" : ` (${r.p}%)`}</small></li>`).join("")}</ul>` : "";
    const evo = (c.evo || []).length > 1 || (c.evo || [[]])[0].length > 1 ? `<h2>진화</h2><p class="links">${c.evo.map(st => st.map(id => byId[id] ? (id === c.id ? `<b>${esc(byId[id].ko)}</b>` : `<a href="/p/${id}">${esc(byId[id].ko)}</a>`) : "").join(" ")).join(" → ")}</p>${(c.how || []).map(h => byId[h.from] ? `<p>${esc(byId[h.from].ko)} → ${esc(c.ko)} · 사탕 ${h.c}${(h.x || []).length ? " · " + esc(h.x.join(" · ")) : ""}</p>` : "").join("")}` : "";
    const bR = best("raid"), bD = best("dmax"), bP = best("pvp");
    const tierTxt = [bR && `레이드 ${bR.t} 티어(${bR.w} ${bR.r}위)`, bD && `다이맥스 ${bD.t} 티어`, bP && `배틀리그 ${bP.t} 티어(${bP.w})`].filter(Boolean).join(", ");
    const own = ["raid", "dmax", "pvp"].some(m => rowsOf(c, m).length);
    const noindex = !own; // 티어가 없는 포켓몬(대부분 진화 전)은 검색 결과에 안 넣음 → 내용이 겹치는 얇은 페이지가 사이트 평가를 깎지 않게
    const intro = `${eun(c.ko)} ${c.types.map(t => TKO[t]).join("·")} 타입 포켓몬이에요.`
      + (c.final ? (bR ? ` 레이드 최고 티어는 ${bR.t}(${bR.f.replace(" (플러스 기술)", "")} · ${TKO[bR.w] || bR.w} ${bR.r}위)예요.` : " 레이드 순위권에는 들지 못해요.") : (fin.length ? ` ${fin.map(f => f.ko).join("·")}(으)로 진화해요.` : ""))
      + (c.final && bD ? ` 다이맥스는 ${bD.t} 티어예요.` : "") + (c.final && bP ? ` 배틀리그는 ${bP.w}에서 ${bP.t} 티어예요.` : "")
      + (weakTxt ? ` ${weakTxt} 타입에 약해서${ctr.length ? `, 레이드에서 만나면 ${[...new Set(ctr.map(ctrName))].slice(0, 3).join(", ")} 같은 포켓몬으로 상대하면 좋아요.` : "요."}` : "");
    const desc = `포켓몬고 ${c.ko}(${c.types.map(t => TKO[t]).join("·")}) ${tierTxt ? (c.final ? "" : `최종 진화 ${fin.map(f => f.ko).slice(0, 2).join("·")} 기준 `) + tierTxt : "티어 정보"}${top ? `. 추천 스킬 ${top.f}·${top.c}` : ""}. 100% CP ${cp(c.stats, 40)}(Lv40)·${cp(c.stats, 50)}(Lv50)${weakTxt ? `. 약점 ${weakTxt}` : ""}${ctr.length ? `. 카운터 ${[...new Set(ctr.map(ctrName))].slice(0, 3).join("·")}` : ""}.`;
    const body = `<div class="hero"><img src="${art(c.dex)}" alt="${esc(c.ko)}" width="104" height="104" loading="lazy">
<div><h1>${esc(c.ko)} <small style="color:var(--dim);font-weight:400">#${c.dex} ${esc(c.en)}</small></h1><div>${c.types.map(chip).join("")}</div>
<p style="font-size:12.5px;color:var(--dim)">포켓몬고 ${esc(c.ko)} 티어 · 추천 스킬 · 100% CP${c.dmx ? " · 다이맥스 가능" : ""}${c.shadow ? " · 그림자 있음" : ""}</p></div></div>
<p>${esc(intro)}</p>
${!c.final && fin.length ? `<p>아래 티어는 최종 진화 <b>${fin.map(f => `<a href="/p/${f.id}">${esc(f.ko)}</a>`).join(" · ")}</b> 기준이에요.</p>` : ""}
<div class="sum">${sumCell("raid", "레이드")}${sumCell("dmax", "다이맥스")}${sumCell("pvp", "배틀리그")}</div>
<a class="cta" href="/#p=${c.id}">${esc(c.ko)} 카드 전체 보기 ›</a>
${c.final ? recHtml : ""}
<h2>100% CP (개체값 15/15/15)</h2>
<div class="cpt"><div>리서치<b>${cp(c.stats, 15)}</b>Lv15</div><div>레이드·알<b>${cp(c.stats, 20)}</b>Lv20</div><div>날씨 부스트<b>${cp(c.stats, 25)}</b>Lv25</div><div>최대<b>${cp(c.stats, 40)}</b>Lv40</div><div>최대<b>${cp(c.stats, 50)}</b>Lv50</div></div>
<h2>상성 (받는 데미지)</h2>
${Object.entries(grp).filter(([, a]) => a.length).map(([k, a]) => `<p><span style="display:inline-block;min-width:62px;color:var(--dim);font-size:12px">${k}</span>${a.map(chip).join("")}</p>`).join("")}
${ctrHtml}
${detail("raid", "레이드 티어")}${detail("dmax", "다이맥스 티어")}${detail("pvp", "배틀리그 티어")}
${evo}
<h2>함께 보기</h2>
<p class="links">${c.types.map(t => `<a href="/tier/raid-${t}">${TKO[t]} 타입 레이드 순위</a>`).join("")}<a href="/tier/raid">레이드 전체 티어</a><a href="/tier/dmax">다이맥스 티어</a><a href="/#type">상성표 · 상대 포켓몬 공략</a><a href="/#home">이벤트 일정</a></p>`;
    await writeFile(`site/p/${c.id}.html`, page({ path: `/p/${c.id}`, title: `${c.ko} 티어·카운터·추천 스킬 - 포켓몬고 | ${SITE}`, desc, image: art(c.dex), body, noindex, crumbs: [["홈", "/"], ["도감", "/p/"], [c.ko, `/p/${c.id}`]] }));
    if (!noindex) urls.push([`/p/${c.id}`, UPDATED]);
  }

  // ---------- 도감 목록 ----------
  await writeFile("site/p/index.html", page({ path: "/p/", title: `포켓몬고 도감 - 포켓몬별 티어·추천 스킬 | ${SITE}`,
    desc: `포켓몬고 포켓몬 ${cards.length}종의 레이드·다이맥스·배틀리그 티어, 추천 스킬, 100% CP를 한국어로 정리했어요.`,
    body: `<h1>포켓몬고 도감 <small style="color:var(--dim);font-weight:400">${cards.length}종</small></h1><p>포켓몬을 누르면 티어 · 추천 스킬 · 100% CP를 볼 수 있어요.</p><a class="cta" href="/#dex">지방별 도감으로 보기 ›</a>
<div class="grid">${[...cards].sort((a, b) => a.dex - b.dex || a.id.localeCompare(b.id)).map(c => `<a href="/p/${c.id}">#${c.dex} ${esc(c.ko)}</a>`).join("")}</div>`,
    crumbs: [["홈", "/"], ["도감", "/p/"]] }));
  urls.push(["/p/", UPDATED]);

  // ---------- 티어 순위 페이지 ----------
  const tagTxt = r => ((r.tg || []).includes("s") && !/그림자/.test(r.n) ? ' <span class="ptag" style="background:#b48cff">그림자</span>' : "") + ((r.tg || []).includes("p") ? ' <span class="ptag">+기술MAX</span>' : "");
  const table = (rows, scoreHead) => `<table><tr><th>#</th><th>티어</th><th>포켓몬 · 기술</th>${scoreHead ? `<th>${scoreHead}</th>` : ""}</tr>${rows.map((r, i) => `<tr><td class="r">${i + 1}</td><td>${tb(r.t)}</td><td>${byId[r.id] ? `<a href="/p/${r.id}">${esc(r.n)}</a>` : esc(r.n)}${tagTxt(r)}${r.w && TKO[r.w] ? ` <span class="ty" style="--c:${TCOL[r.w]};font-size:10px;padding:0 6px;margin:0">${TKO[r.w]}</span>` : ""}<small>${esc(r.mv || "")}</small></td>${scoreHead ? `<td>${r.p != null ? r.p + "%" : ""}</td>` : ""}</tr>`).join("")}</table>`;
  const typeLinks = (mode) => `<h2>타입별 순위</h2><p class="links">${TYPES.map(t => `<a href="/tier/${mode}-${t}">${TKO[t]}</a>`).join("")}</p>`;
  const others = `<h2>다른 티어리스트</h2><p class="links"><a href="/tier/raid">레이드 전체</a><a href="/tier/dmax">다이맥스 전체</a>${Object.entries(LEAGUE).map(([k, v]) => `<a href="/tier/pvp-${k}">${v}</a>`).join("")}</p>`;
  const tierPage = async (slug, { title, h1, desc, intro, rows, scoreHead, hash, mode }) => {
    await writeFile(`site/tier/${slug}.html`, page({ path: `/tier/${slug}`, title: `${title} (${WHEN}) | ${SITE}`, desc,
      body: `<h1>${h1}</h1><p>${intro}</p><a class="cta" href="/#${hash}">전체 순위 · 내 포켓몬 기준으로 보기 ›</a>${table(rows, scoreHead)}<p style="font-size:11.5px;color:var(--dim)">기술 이름 뒤 * 표시는 레거시 · 이벤트 기술(대단한 기술머신)이에요.</p>${mode ? typeLinks(mode) : ""}${others}`,
      crumbs: [["홈", "/"], ["티어리스트", "/tier/raid"], [h1, `/tier/${slug}`]] }));
    urls.push([`/tier/${slug}`, UPDATED]);
  };
  const names = (rows, n = 5) => [...new Set(rows.map(r => ((r.tg || []).includes("s") && !/그림자/.test(r.n) ? "그림자 " : "") + r.n))].slice(0, n).join(", ");
  const raidAll = d.tl.raid.slice(0, 100), dmaxAll = d.tl.dmax.slice(0, 60);
  await tierPage("raid", { title: "포켓몬고 레이드 티어리스트 - 최강 딜러 순위", h1: "포켓몬고 레이드 티어리스트", mode: "raid", hash: "raid",
    desc: `포켓몬고 레이드 딜러 티어리스트(${WHEN}). 메가·그림자 포함 상위: ${names(raidAll)}.`, intro: "메가진화 · 그림자 포켓몬을 포함한 레이드 딜러 순위예요. 티어는 타입과 상관없이 그 포켓몬이 얼마나 강한지로 매겨요.", rows: raidAll });
  await tierPage("dmax", { title: "포켓몬고 다이맥스 티어리스트 - 맥스배틀 딜러 순위", h1: "포켓몬고 다이맥스 티어리스트", mode: "dmax", hash: "dmax",
    desc: `포켓몬고 다이맥스·거다이맥스 딜러 티어리스트(${WHEN}). 상위: ${names(dmaxAll)}.`, intro: "맥스배틀에서 쓰는 다이맥스 · 거다이맥스 딜러 순위예요. 맥스기 한 방 데미지 기준이에요.", rows: dmaxAll });
  for (const t of TYPES) {
    const rr = (d.raid[t] || []).slice(0, 30), dr = (d.dmax[t] || []).slice(0, 20);
    if (rr.length) await tierPage(`raid-${t}`, { title: `포켓몬고 ${TKO[t]} 타입 레이드 딜러 순위·티어`, h1: `${TKO[t]} 타입 레이드 딜러 순위`, mode: "raid", hash: "raid", scoreHead: "1위 대비",
      desc: `포켓몬고 ${TKO[t]} 타입 최강 레이드 딜러 순위(${WHEN}): ${names(rr)}. 추천 기술과 티어를 함께 정리했어요.`, intro: `${TKO[t]} 타입 기술로 공격하는 레이드 딜러 상위 ${rr.length}마리예요. ${TYPES.filter(x => CHART[t].s.includes(x)).map(x => TKO[x]).join(" · ") || "약점을 찌를 수 있는 타입은 없지만"} ${CHART[t].s.length ? "타입 상대에게 효과가 굉장해요." : "두루 쓸 수 있어요."}`, rows: rr });
    if (dr.length) await tierPage(`dmax-${t}`, { title: `포켓몬고 ${TKO[t]} 타입 다이맥스 딜러 순위·티어`, h1: `${TKO[t]} 타입 다이맥스 딜러 순위`, mode: "dmax", hash: "dmax", scoreHead: "1위 대비",
      desc: `포켓몬고 ${TKO[t]} 타입 다이맥스·거다이맥스 딜러 순위(${WHEN}): ${names(dr)}.`, intro: `맥스기가 ${TKO[t]} 타입인 다이맥스 · 거다이맥스 딜러 순위예요.`, rows: dr });
  }
  for (const [k, v] of Object.entries(LEAGUE)) { const rows = (d.pvp[k] || []).slice(0, 40);
    if (rows.length) await tierPage(`pvp-${k}`, { title: `포켓몬고 ${v} 티어리스트 - GO배틀리그 순위`, h1: `포켓몬고 ${v} 티어리스트`, hash: "pvp", scoreHead: "1위 대비",
      desc: `포켓몬고 GO배틀리그 ${v} 순위(${WHEN}): ${names(rows)}. 추천 기술 조합 포함.`, intro: `GO배틀리그 ${v} 상위 ${rows.length}마리와 추천 기술 조합이에요. (PvPoke 종합 점수 기준)`, rows }); }

  // ---------- sitemap ----------
  await writeFile("site/sitemap.xml", `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map(([p, lm]) => `  <url><loc>${BASE}${p}</loc><lastmod>${lm}</lastmod></url>`).join("\n")}\n</urlset>\n`);
  console.log(`정적 페이지 ${urls.length - 1}개 + sitemap.xml 생성 (데이터 ${UPDATED})`);
}

// 실패해도 사이트 본체 배포는 막지 않음(정적 페이지만 빠짐)
main().catch(e => { console.error("정적 페이지 생성 실패:", e); process.exit(0); });
