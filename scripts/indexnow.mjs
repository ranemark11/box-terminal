// IndexNow (v3.22): 사이트 데이터가 바뀌면 네이버·빙 등 검색 엔진에 "이 주소들이 바뀌었어요"를 바로 알림.
// 구글은 IndexNow를 안 써서 sitemap(서치 콘솔 제출)으로 따로 감.
// GitHub Actions(indexnow.yml)에서 실행. 배포된 sitemap.xml을 읽고, 날짜가 바뀌었고 지난 알림에서 3일 넘게 지났으면 전부 보냄.
// 키 파일: site/cdb032a22cf9fdb1436b2ee8795c16d0.txt (내용 = 키). 키를 바꾸면 이 파일 이름·내용과 아래 KEY를 같이 바꿈.
import { readFile, writeFile, mkdir } from "node:fs/promises";
const HOST = "pyokemongo.ployka.me", KEY = "cdb032a22cf9fdb1436b2ee8795c16d0", STATE = "scripts/state/indexnow.json";
const FORCE = process.env.INDEXNOW_FORCE === "1";
const st = JSON.parse(await readFile(STATE, "utf8").catch(() => "{}"));
const xml = await (await fetch(`https://${HOST}/sitemap.xml`, { cache: "no-store" })).text();
const urls = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1]).filter(u => u.startsWith(`https://${HOST}/`));
const lastmod = [...xml.matchAll(/<lastmod>([^<]+)<\/lastmod>/g)].map(m => m[1]).sort().at(-1) || "";
const days = st.sent ? (Date.now() - Date.parse(st.sent)) / 864e5 : 999;
if (!urls.length) { console.log("sitemap에서 주소를 못 찾음"); process.exit(1); }
if (!FORCE && (lastmod === st.lastmod || days < 3)) { console.log(`보낼 것 없음 (데이터 ${lastmod}, 지난 알림 ${st.sent || "없음"})`); process.exit(0); }
const keyOk = (await (await fetch(`https://${HOST}/${KEY}.txt`, { cache: "no-store" })).text()).trim() === KEY;
if (!keyOk) { console.log("키 파일이 아직 배포되지 않음 — 다음에 다시"); process.exit(0); }
for (const ep of ["https://api.indexnow.org/indexnow", "https://searchadvisor.naver.com/indexnow"]) {
  const res = await fetch(ep, { method: "POST", headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({ host: HOST, key: KEY, keyLocation: `https://${HOST}/${KEY}.txt`, urlList: urls.slice(0, 10000) }) });
  console.log(`${ep} → ${res.status} (${urls.length}개)`, res.ok ? "" : (await res.text()).slice(0, 200));
}
await mkdir("scripts/state", { recursive: true });
await writeFile(STATE, JSON.stringify({ lastmod, sent: new Date().toISOString(), count: urls.length }, null, 1) + "\n");
