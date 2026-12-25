// PYOkemongo 서버 (Cloudflare Worker)
// - /api/* 만 이 코드가 처리하고, 나머지는 site/ 정적 파일(ASSETS)을 그대로 보여 줌
// - 계정: 트레이너 코드(12자리, 그대로 저장) + 비밀번호(PBKDF2-SHA256 해시만 저장, 사람마다 다른 salt)
// - 가입: ① 구글·카카오 로그인(v3.23)으로 누구나 바로 가입 (계정 id = "u"+무작위 11자, 비밀번호 없음, 트레이너 코드는 내 정보에서 선택 입력)
//         ② 관리자가 트레이너 코드를 추가 (무작위 첫 비밀번호를 관리자에게 한 번만 보여 줌, 첫 로그인 때 꼭 바꿔야 함)
// - 소셜 로그인: 구글은 OpenID Connect id_token(서명 검사, 클라이언트 비밀값 필요 없음), 카카오는 인가 코드 → 토큰 → 회원번호.
//   설정값(공개 식별자): GOOGLE_CLIENT_ID, KAKAO_REST_KEY (wrangler.jsonc vars) / 선택 비밀값: KAKAO_CLIENT_SECRET (Cloudflare Secret)
// - 관리자: users.is_admin = 1 인 특별 계정. 서버 코드에는 관리자 계정 이름을 적지 않음(공개 저장소라서).
//   관리자 계정은 D1 콘솔에서 한 번만 만들고, 첫 로그인 때 비밀번호를 꼭 바꿔야 관리 기능이 열림
// - 세션: 무작위 토큰을 HttpOnly 쿠키로 주고, 서버에는 토큰의 SHA-256 해시만 저장
// - 데이터: 사용자마다 박스(JSON) 1개 (내 박스 + 병뚜껑 후보)
// 필요한 바인딩: DB (D1), ASSETS (정적 파일)

const PBKDF2_ITER = 100000;            // Workers의 PBKDF2 최대 반복 횟수
const SESSION_DAYS = 30, ADMIN_SESSION_H = 12;
const MAX_FAILS = 5, LOCK_MIN = 15;    // 일반: 5번 틀리면 15분 잠금
const ADMIN_FAILS = 3, ADMIN_LOCK_MIN = 60; // 관리자: 3번 틀리면 60분 잠금
const IP_MAX = 30, IP_WINDOW_MIN = 15; // 같은 IP에서 15분에 30번 넘게 실패하면 잠시 막음
const MAX_BODY = 400 * 1024;           // 박스 데이터 최대 400KB
const COOKIE = "pyo_s";
const BACK_COOKIE = "pyo_a";              // 관리자가 회원으로 들어갔을 때 돌아올 관리자 세션
const IMP_MIN = 60;                       // 회원으로 들어간 세션은 60분만
// 관리자가 만든 계정·초기화한 계정의 첫 비밀번호: 무작위(헷갈리는 글자 뺌), 관리자 화면에 한 번만 보여 줌. must_change=1 이라 바꾸기 전엔 아무 기능도 못 씀
const tempPw = () => { const a = "abcdefghjkmnpqrstuvwxyz23456789", r = randBytes(8); let s = ""; for (let i = 0; i < 8; i++) s += a[r[i] % a.length] + (i === 3 ? "-" : ""); return s; };

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (code TEXT PRIMARY KEY, pw_hash TEXT NOT NULL, salt TEXT NOT NULL, iter INTEGER NOT NULL, created INTEGER NOT NULL, fails INTEGER NOT NULL DEFAULT 0, lock_until INTEGER NOT NULL DEFAULT 0, is_admin INTEGER NOT NULL DEFAULT 0, must_change INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, code TEXT NOT NULL, expires INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS boxes (code TEXT PRIMARY KEY, data TEXT NOT NULL, updated INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ip_fails (ip TEXT PRIMARY KEY, count INTEGER NOT NULL, since INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS imp_sessions (token_hash TEXT PRIMARY KEY, admin TEXT NOT NULL, expires INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS admin_notes (code TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '')`, // 관리자만 보는 회원 이름 메모 (회원에게는 절대 안 보냄)
  `CREATE TABLE IF NOT EXISTS sso (provider TEXT NOT NULL, sub TEXT NOT NULL, code TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY (provider, sub))`, // 소셜 계정 ↔ 우리 계정
  `CREATE TABLE IF NOT EXISTS admin_log (ts INTEGER NOT NULL, admin TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL DEFAULT '', ip TEXT NOT NULL DEFAULT '')`,
];
let schemaReady = false;
async function ensureSchema(db) {
  if (schemaReady) return;
  for (const q of SCHEMA) await db.prepare(q).run();
  try { await db.prepare("ALTER TABLE users ADD COLUMN tcode TEXT").run(); } catch {} // 트레이너 코드(표시용, 선택). 이미 있으면 오류 → 무시
  schemaReady = true;
}

const enc = new TextEncoder();
const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const randBytes = n => crypto.getRandomValues(new Uint8Array(n));
const sha256 = async s => b64(await crypto.subtle.digest("SHA-256", enc.encode(s)));
async function pbkdf2(password, salt, iter) {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  return b64(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: iter }, key, 256));
}
function sameStr(a, b) { // 시간 차이로 값을 추측하지 못하게 끝까지 비교
  if (a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

const SEC_HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff", "x-frame-options": "DENY", "referrer-policy": "same-origin" };
const json = (obj, status = 200, headers = {}) => new Response(JSON.stringify(obj), {
  status, headers: { "content-type": "application/json; charset=utf-8", ...SEC_HEADERS, ...headers },
});
const fail = (msg, status = 400) => json({ error: msg }, status);
const now = () => Date.now();
const cookieOf = (req, name = COOKIE) => (req.headers.get("cookie") || "").split(/;\s*/).map(x => x.split("=")).find(([k]) => k === name)?.[1] || "";
const setCookie = (token, maxAge, name = COOKIE) => `${name}=${token}; Path=/api; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
const newToken = () => b64(randBytes(32)).replace(/[+/=]/g, c => ({ "+": "-", "/": "_", "=": "" }[c]));
const json2 = (obj, cookies) => { const r = json(obj); for (const c of cookies) r.headers.append("set-cookie", c); return r; };

async function readJson(req) {
  const len = +(req.headers.get("content-length") || 0);
  if (len > MAX_BODY) throw new Error("too_big");
  const t = await req.text();
  if (t.length > MAX_BODY) throw new Error("too_big");
  return t ? JSON.parse(t) : {};
}
async function currentUser(req, db) {
  const tok = cookieOf(req); if (!tok) return null;
  const s = await db.prepare("SELECT code, expires FROM sessions WHERE token_hash = ?").bind(await sha256(tok)).first();
  if (!s || s.expires < now()) return null;
  const u = await db.prepare("SELECT code, is_admin, must_change, tcode, pw_hash <> '' AS haspw FROM users WHERE code = ?").bind(s.code).first();
  if (!u) return null;
  // 관리자가 "이 회원으로 들어가기"로 만든 세션이면 imp 표시 (비밀번호 바꾸기·탈퇴는 막고, 첫 로그인 전 계정도 내용은 볼 수 있게)
  const imp = await db.prepare("SELECT admin FROM imp_sessions WHERE token_hash = ?").bind(await sha256(tok)).first();
  return imp ? { ...u, must_change: 0, imp: imp.admin } : u;
}
async function newSession(db, code, admin) {
  const token = newToken();
  const life = admin ? ADMIN_SESSION_H * 3600e3 : SESSION_DAYS * 864e5;
  await db.prepare("INSERT INTO sessions (token_hash, code, expires) VALUES (?, ?, ?)").bind(await sha256(token), code, now() + life).run();
  await db.prepare("DELETE FROM sessions WHERE expires < ?").bind(now()).run(); // 오래된 세션 정리
  return setCookie(token, Math.floor(life / 1000));
}
async function ipBlocked(db, ip) {
  const r = await db.prepare("SELECT count, since FROM ip_fails WHERE ip = ?").bind(ip).first();
  return r && r.since > now() - IP_WINDOW_MIN * 6e4 && r.count >= IP_MAX;
}
async function ipFail(db, ip) {
  const r = await db.prepare("SELECT count, since FROM ip_fails WHERE ip = ?").bind(ip).first();
  if (!r || r.since < now() - IP_WINDOW_MIN * 6e4) await db.prepare("INSERT OR REPLACE INTO ip_fails (ip, count, since) VALUES (?, 1, ?)").bind(ip, now()).run();
  else await db.prepare("UPDATE ip_fails SET count = count + 1 WHERE ip = ?").bind(ip).run();
}
const validCode = c => /^\d{12}$/.test(c);           // 트레이너 코드
const validLogin = c => /^\d{10,20}$/.test(c);        // 로그인 아이디 (관리자 계정 포함)
const validPw = (p, admin) => typeof p === "string" && p.length >= (admin ? 10 : 8) && p.length <= 128;
const userInfo = u => ({ code: u.code, admin: !!u.is_admin, mustChange: !!u.must_change, ...(u.imp ? { imp: true } : {}) });
// 내 정보 화면용: 트레이너 코드(예전 계정은 아이디 = 트레이너 코드), 연결된 소셜 로그인, 비밀번호 유무
async function fullInfo(db, u) {
  const full = await db.prepare("SELECT tcode, pw_hash <> '' AS haspw FROM users WHERE code = ?").bind(u.code).first() || {};
  const sso = (await db.prepare("SELECT provider FROM sso WHERE code = ?").bind(u.code).all()).results.map(r => r.provider);
  return { ...userInfo(u), tcode: full.tcode || (validCode(u.code) ? u.code : ""), sso, pw: !!full.haspw };
}
const ssoCode = () => { const a = "abcdefghijkmnpqrstuvwxyz23456789", r = randBytes(11); let s = "u"; for (const x of r) s += a[x % a.length]; return s; };
const validAcct = c => validLogin(c) || /^u[a-z0-9]{11}$/.test(c); // 관리자 기능에서 받는 계정 id

// ---------- 소셜 로그인 ----------
// 카카오 앱은 클라이언트 시크릿이 켜져 있음(2026-12-25) → 비밀값(KAKAO_CLIENT_SECRET)이 들어와야 카카오 버튼을 켬
const kakaoReady = env => !!(env.KAKAO_REST_KEY && env.KAKAO_CLIENT_SECRET);
const OAUTH_COOKIE = "pyo_o"; // 로그인 시작 때 만든 무작위 state(구글은 nonce로도 씀) — 돌아왔을 때 같은 브라우저인지 확인
const oauthCookie = (v, maxAge) => `${OAUTH_COOKIE}=${v}; Path=/api/auth; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
const b64url = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), c => c.charCodeAt(0));
let gCerts = null, gCertsExp = 0;
async function verifyGoogle(idToken, clientId, nonce) {
  const [h, p, sig] = String(idToken || "").split(".");
  if (!h || !p || !sig) throw new Error("bad");
  const head = JSON.parse(new TextDecoder().decode(b64url(h))), pay = JSON.parse(new TextDecoder().decode(b64url(p)));
  if (head.alg !== "RS256") throw new Error("bad");
  if (!gCerts || gCertsExp < now()) { const r = await fetch("https://www.googleapis.com/oauth2/v3/certs"); gCerts = (await r.json()).keys || []; gCertsExp = now() + 3600e3; }
  const jwk = gCerts.find(k => k.kid === head.kid); if (!jwk) { gCerts = null; throw new Error("bad"); }
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  if (!(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64url(sig), enc.encode(h + "." + p)))) throw new Error("bad");
  if (!["accounts.google.com", "https://accounts.google.com"].includes(pay.iss) || pay.aud !== clientId || pay.exp * 1000 < now() || pay.nonce !== nonce || !pay.sub) throw new Error("bad");
  return String(pay.sub);
}
async function kakaoSub(code, env, redirect) {
  const body = new URLSearchParams({ grant_type: "authorization_code", client_id: env.KAKAO_REST_KEY, redirect_uri: redirect, code: String(code || "") });
  if (env.KAKAO_CLIENT_SECRET) body.set("client_secret", env.KAKAO_CLIENT_SECRET);
  const t = await (await fetch("https://kauth.kakao.com/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded;charset=utf-8" }, body })).json();
  if (!t.access_token) throw new Error("bad");
  const me = await (await fetch("https://kapi.kakao.com/v2/user/me", { headers: { authorization: "Bearer " + t.access_token } })).json();
  if (!me.id) throw new Error("bad");
  return String(me.id);
}
const log = (db, admin, action, target, ip) => db.prepare("INSERT INTO admin_log (ts, admin, action, target, ip) VALUES (?, ?, ?, ?, ?)").bind(now(), admin, action, target || "", ip || "").run();

// 박스 데이터 검사: 포켓몬 id(영문 소문자·숫자·_)와 숫자·참거짓 칸만 남기고 나머지는 버림
const num = (v, lo, hi, d = lo) => { const x = Number(v); return Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d; };
const okId = v => typeof v === "string" && /^[a-z0-9_]{1,60}$/.test(v);
function cleanBox(b) {
  let box = null;
  if (b && b.box && Array.isArray(b.box.rows)) {
    const rows = [];
    for (const r of b.box.rows.slice(0, 5000)) {
      if (!r || !okId(r.id)) continue;
      rows.push({ id: r.id, sh: !!r.sh, lv: num(r.lv, 1, 51, 20), a: num(r.a, 0, 15), d: num(r.d, 0, 15), h: num(r.h, 0, 15), iv: num(r.iv, 0, 100),
        ex: !!r.ex, dm: typeof r.dm === "string" && /^[A-Z?-]{1,3}$/.test(r.dm) ? r.dm : "?", lucky: !!r.lucky, cp: Math.round(num(r.cp, 0, 99999)) });
    }
    box = { rows, miss: [], date: typeof b.box.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(b.box.date) ? b.box.date : "" };
  }
  const caps = [];
  if (b && Array.isArray(b.caps)) for (const c of b.caps.slice(0, 100)) {
    if (!c || !okId(c.id)) continue;
    caps.push({ id: c.id, a: Math.round(num(c.a, 0, 15)), d: Math.round(num(c.d, 0, 15)), h: Math.round(num(c.h, 0, 15)), lv: Number(c.lv) === 50 ? 50 : 40 });
  }
  return { box, caps };
}

async function api(req, env, path) {
  const db = env.DB;
  if (!db) return fail("서버 저장소가 아직 설정되지 않았어요.", 503);
  await ensureSchema(db);
  const method = req.method;
  // 다른 사이트에서 몰래 요청하는 것(CSRF) 막기: 쓰기 요청은 같은 주소에서 온 것만 + JSON만
  if (method !== "GET") {
    const origin = req.headers.get("origin");
    if (origin && origin !== new URL(req.url).origin) return fail("허용되지 않은 요청이에요.", 403);
    if (!(req.headers.get("content-type") || "").includes("application/json")) return fail("허용되지 않은 요청이에요.", 415);
  }
  const ip = req.headers.get("cf-connecting-ip") || "local";

  if (path === "me" && method === "GET") {
    const u = await currentUser(req, db);
    return json(u ? await fullInfo(db, u) : { code: null, providers: { google: !!env.GOOGLE_CLIENT_ID, kakao: kakaoReady(env) } });
  }

  // 소셜 로그인 시작: 로그인 주소를 돌려줌 (link=1이면 지금 계정에 연결)
  if (path === "auth/start" && method === "GET") {
    const q = new URL(req.url).searchParams, pv = q.get("p"), link = q.get("link") === "1";
    const redirect = new URL(req.url).origin + "/auth";
    if (pv === "google" ? !env.GOOGLE_CLIENT_ID : pv === "kakao" ? !kakaoReady(env) : true) return fail("아직 준비 중인 로그인이에요.", 503);
    if (link) { const u = await currentUser(req, db); if (!u || u.imp) return fail("로그인한 상태에서만 연결할 수 있어요.", 401); }
    const state = newToken();
    const url = pv === "google"
      ? "https://accounts.google.com/o/oauth2/v2/auth?" + new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, redirect_uri: redirect, response_type: "id_token", scope: "openid", nonce: state, state, prompt: "select_account" })
      : "https://kauth.kakao.com/oauth/authorize?" + new URLSearchParams({ client_id: env.KAKAO_REST_KEY, redirect_uri: redirect, response_type: "code", state });
    return json({ url }, 200, { "set-cookie": oauthCookie(`${pv}.${link ? "link" : "login"}.${state}`, 600) });
  }
  // 소셜 로그인 마무리: 구글 id_token 또는 카카오 인가 코드 → 그 소셜 계정의 우리 계정으로 로그인 (없으면 새로 만듦 / link면 지금 계정에 연결)
  if (path === "auth/finish" && method === "POST") {
    if (await ipBlocked(db, ip)) return fail("잠시 후 다시 시도해 주세요.", 429);
    let b; try { b = await readJson(req); } catch { return fail("잘못된 요청이에요."); }
    const [pv, mode, state] = cookieOf(req, OAUTH_COOKIE).split(".");
    const clear = oauthCookie("", 0);
    if (!state || pv !== b.p || !sameStr(String(b.state || ""), state)) { await ipFail(db, ip); return json2({ error: "로그인 시간이 지났어요. 다시 시도해 주세요." }, [clear]); }
    let sub;
    try { sub = pv === "google" ? await verifyGoogle(b.id_token, env.GOOGLE_CLIENT_ID, state) : await kakaoSub(b.code, env, new URL(req.url).origin + "/auth"); }
    catch { await ipFail(db, ip); return json2({ error: "로그인을 확인하지 못했어요. 다시 시도해 주세요." }, [clear]); }
    const linked = await db.prepare("SELECT code FROM sso WHERE provider = ? AND sub = ?").bind(pv, sub).first();
    if (mode === "link") {
      const u = await currentUser(req, db);
      if (!u || u.imp) return json2({ error: "로그인한 상태에서만 연결할 수 있어요." }, [clear]);
      if (linked && linked.code !== u.code) return json2({ error: "이 계정은 이미 다른 PYOkemongo 계정에 연결돼 있어요." }, [clear]);
      if (!linked) await db.prepare("INSERT INTO sso (provider, sub, code, created) VALUES (?, ?, ?, ?)").bind(pv, sub, u.code, now()).run();
      return json2({ ...(await fullInfo(db, u)), linked: pv }, [clear]);
    }
    let code2 = linked?.code, isNew = false;
    if (code2 && !(await db.prepare("SELECT 1 FROM users WHERE code = ?").bind(code2).first())) { await db.prepare("DELETE FROM sso WHERE code = ?").bind(code2).run(); code2 = null; }
    if (!code2) {
      code2 = ssoCode(); isNew = true;
      await db.prepare("INSERT INTO users (code, pw_hash, salt, iter, created, must_change) VALUES (?, '', '', 0, ?, 0)").bind(code2, now()).run();
      await db.prepare("INSERT INTO sso (provider, sub, code, created) VALUES (?, ?, ?, ?)").bind(pv, sub, code2, now()).run();
    }
    const u = await db.prepare("SELECT code, is_admin, must_change FROM users WHERE code = ?").bind(code2).first();
    if (u.is_admin) await log(db, code2, "login_sso", pv, ip);
    return json2({ ...(await fullInfo(db, u)), isNew }, [clear, await newSession(db, code2, !!u.is_admin)]);
  }

  if (path === "login" && method === "POST") {
    if (await ipBlocked(db, ip)) return fail("잠시 후 다시 시도해 주세요.", 429);
    let b; try { b = await readJson(req); } catch { return fail("잘못된 요청이에요."); }
    const code = String(b.code || "").replace(/\D/g, "");
    const u = validLogin(code) ? await db.prepare("SELECT * FROM users WHERE code = ?").bind(code).first() : null;
    const generic = "아이디나 비밀번호가 맞지 않아요."; // 어느 쪽이 틀렸는지 알려 주지 않음
    if (!u || !u.pw_hash) { await pbkdf2(String(b.password || ""), randBytes(16), PBKDF2_ITER); await ipFail(db, ip); return fail(generic, 401); }
    if (u.lock_until > now()) return fail(`여러 번 틀려서 잠겼어요. ${Math.ceil((u.lock_until - now()) / 6e4)}분 뒤에 다시 해 주세요.`, 429);
    const ok = sameStr(await pbkdf2(String(b.password || ""), unb64(u.salt), u.iter), u.pw_hash);
    if (!ok) {
      const max = u.is_admin ? ADMIN_FAILS : MAX_FAILS, lock = u.is_admin ? ADMIN_LOCK_MIN : LOCK_MIN, fails = u.fails + 1;
      await db.prepare("UPDATE users SET fails = ?, lock_until = ? WHERE code = ?").bind(fails >= max ? 0 : fails, fails >= max ? now() + lock * 6e4 : 0, code).run();
      await ipFail(db, ip);
      if (u.is_admin) await log(db, code, "login_fail", "", ip);
      return fail(generic, 401);
    }
    await db.prepare("UPDATE users SET fails = 0, lock_until = 0 WHERE code = ?").bind(code).run();
    if (u.is_admin) await log(db, code, "login", "", ip);
    return json(userInfo(u), 200, { "set-cookie": await newSession(db, code, !!u.is_admin) });
  }

  if (path === "logout" && method === "POST") {
    const tok = cookieOf(req);
    if (tok) { const h = await sha256(tok); await db.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(h).run(); await db.prepare("DELETE FROM imp_sessions WHERE token_hash = ?").bind(h).run(); }
    return json2({ ok: true }, [setCookie("", 0), setCookie("", 0, BACK_COOKIE)]);
  }

  // 회원으로 들어갔던 관리자가 관리자 계정으로 돌아가기
  if (path === "unimpersonate" && method === "POST") {
    const tok = cookieOf(req), back = cookieOf(req, BACK_COOKIE);
    if (!tok || !back) return fail("돌아갈 관리자 로그인이 없어요. 다시 로그인해 주세요.", 401);
    const h = await sha256(tok);
    const imp = await db.prepare("SELECT admin FROM imp_sessions WHERE token_hash = ?").bind(h).first();
    const bs = await db.prepare("SELECT code, expires FROM sessions WHERE token_hash = ?").bind(await sha256(back)).first();
    const au = bs && bs.expires > now() ? await db.prepare("SELECT * FROM users WHERE code = ?").bind(bs.code).first() : null;
    await db.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(h).run();
    await db.prepare("DELETE FROM imp_sessions WHERE token_hash = ?").bind(h).run();
    if (!imp || !au || !au.is_admin || au.code !== imp.admin) return json2({ error: "돌아갈 관리자 로그인이 만료됐어요. 다시 로그인해 주세요." }, [setCookie("", 0), setCookie("", 0, BACK_COOKIE)]);
    return json2(userInfo(au), [setCookie(back, Math.floor((bs.expires - now()) / 1000)), setCookie("", 0, BACK_COOKIE)]);
  }

  // 여기부터는 로그인 필요
  const me = await currentUser(req, db);
  if (!me) return fail("로그인이 필요해요.", 401);
  const code = me.code;

  if (me.imp && (path === "password" || path === "account")) return fail("관리자로 들어온 상태에서는 할 수 없어요.", 403);
  if (path === "password" && method === "POST") { // 비밀번호 바꾸기 (지금 비밀번호 필요) → 다른 기기 세션 모두 로그아웃
    let b; try { b = await readJson(req); } catch { return fail("잘못된 요청이에요."); }
    const u = await db.prepare("SELECT * FROM users WHERE code = ?").bind(code).first();
    // 첫 로그인(must_change)일 때는 방금 임시 비밀번호로 로그인한 상태라 지금 비밀번호를 다시 묻지 않음
    if (!u.must_change && !sameStr(await pbkdf2(String(b.old || ""), unb64(u.salt), u.iter), u.pw_hash)) return fail("지금 비밀번호가 맞지 않아요.", 401);
    if (!validPw(b.password, u.is_admin)) return fail(u.is_admin ? "관리자 비밀번호는 10~128자예요." : "비밀번호는 8~128자예요.");
    if (sameStr(await pbkdf2(b.password, unb64(u.salt), u.iter), u.pw_hash)) return fail("지금과 다른 비밀번호로 바꿔 주세요.");
    const salt = randBytes(16);
    await db.prepare("UPDATE users SET pw_hash = ?, salt = ?, iter = ?, must_change = 0 WHERE code = ?").bind(await pbkdf2(b.password, salt, PBKDF2_ITER), b64(salt), PBKDF2_ITER, code).run();
    await db.prepare("DELETE FROM sessions WHERE code = ?").bind(code).run();
    if (u.is_admin) await log(db, code, "password_change", "", ip);
    return json(userInfo({ ...u, must_change: 0 }), 200, { "set-cookie": await newSession(db, code, !!u.is_admin) });
  }
  if (me.must_change) return fail("먼저 비밀번호를 바꿔 주세요.", 403);

  if (path === "profile" && method === "POST") { // 트레이너 코드(표시용) 저장·지우기
    let b; try { b = await readJson(req); } catch { return fail("잘못된 요청이에요."); }
    const t = String(b.tcode || "").replace(/\D/g, "");
    if (t && !validCode(t)) return fail("트레이너 코드는 숫자 12자리예요.");
    await db.prepare("UPDATE users SET tcode = ? WHERE code = ?").bind(t || null, code).run();
    return json(await fullInfo(db, me));
  }
  if (path === "auth/unlink" && method === "POST") { // 소셜 로그인 연결 끊기 (다른 로그인 방법이 하나는 남아야 함)
    if (me.imp) return fail("관리자로 들어온 상태에서는 할 수 없어요.", 403);
    let b; try { b = await readJson(req); } catch { return fail("잘못된 요청이에요."); }
    const info = await fullInfo(db, me);
    if (!info.sso.includes(b.p)) return fail("연결돼 있지 않아요.");
    if (!info.pw && info.sso.length < 2) return fail("로그인할 방법이 하나는 남아야 해서 끊을 수 없어요.");
    await db.prepare("DELETE FROM sso WHERE code = ? AND provider = ?").bind(code, b.p).run();
    return json(await fullInfo(db, me));
  }

  if (path === "box" && method === "GET") {
    const r = await db.prepare("SELECT data, updated FROM boxes WHERE code = ?").bind(code).first();
    return json({ data: r ? JSON.parse(r.data) : null, updated: r?.updated || null });
  }
  if (path === "box" && method === "PUT") {
    let b; try { b = await readJson(req); } catch (e) { return fail(e.message === "too_big" ? "데이터가 너무 커요." : "잘못된 요청이에요.", e.message === "too_big" ? 413 : 400); }
    const data = JSON.stringify(cleanBox(b)); // 정해진 칸·형식만 저장
    const t = now();
    await db.prepare("INSERT INTO boxes (code, data, updated) VALUES (?, ?, ?) ON CONFLICT(code) DO UPDATE SET data = excluded.data, updated = excluded.updated").bind(code, data, t).run();
    return json({ ok: true, updated: t });
  }
  if (path === "account" && method === "DELETE") { // 탈퇴: 계정·세션·데이터 모두 삭제 (관리자 계정은 탈퇴 불가)
    if (me.is_admin) return fail("관리자 계정은 지울 수 없어요.", 403);
    for (const t of ["boxes", "sessions", "admin_notes", "sso", "users"]) await db.prepare(`DELETE FROM ${t} WHERE code = ?`).bind(code).run();
    return json({ ok: true }, 200, { "set-cookie": setCookie("", 0) });
  }

  // ---------- 관리자 전용 ----------
  if (path.startsWith("admin/")) {
    if (!me.is_admin) return fail("없는 주소예요.", 404); // 관리자 기능이 있다는 것도 드러내지 않음
    const sub = path.slice(6);
    if (sub === "overview" && method === "GET") {
      const users = (await db.prepare("SELECT u.code, u.tcode, u.created, u.is_admin, u.must_change, b.updated, length(b.data) AS size, n.name, (SELECT group_concat(provider) FROM sso s WHERE s.code = u.code) AS sso FROM users u LEFT JOIN boxes b ON b.code = u.code LEFT JOIN admin_notes n ON n.code = u.code ORDER BY u.created DESC").all()).results;
      const logs = (await db.prepare("SELECT ts, action, target, ip FROM admin_log ORDER BY ts DESC LIMIT 30").all()).results;
      return json({ users, logs });
    }
    let b; try { b = await readJson(req); } catch { return fail("잘못된 요청이에요."); }
    const rawT = String(b.code || "").trim(), target = /^u[a-z0-9]{11}$/.test(rawT) ? rawT : rawT.replace(/\D/g, "");
    const noteName = String(b.name || "").replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, 30);
    if (sub === "create" && method === "POST") { // 계정 바로 만들기: 무작위 첫 비밀번호, 첫 로그인 때 변경 필수
      if (!validCode(target)) return fail("트레이너 코드는 숫자 12자리예요.");
      if (await db.prepare("SELECT 1 FROM users WHERE code = ?").bind(target).first()) return fail("이미 있는 계정이에요.", 409);
      const salt = randBytes(16), temp = tempPw();
      await db.prepare("INSERT INTO users (code, pw_hash, salt, iter, created, must_change) VALUES (?, ?, ?, ?, ?, 1)")
        .bind(target, await pbkdf2(temp, salt, PBKDF2_ITER), b64(salt), PBKDF2_ITER, now()).run();
      if (noteName) await db.prepare("INSERT OR REPLACE INTO admin_notes (code, name) VALUES (?, ?)").bind(target, noteName).run();
      await log(db, code, "create_user", target, ip);
      return json({ ok: true, temp });
    }
    if (sub === "reset" && method === "POST") { // 비밀번호 초기화: 임시 비밀번호를 한 번만 보여 줌, 그 사람의 로그인은 모두 끊김
      const u = await db.prepare("SELECT is_admin FROM users WHERE code = ?").bind(target).first();
      if (!u || u.is_admin || !validLogin(target)) return fail("초기화할 수 없는 계정이에요. (소셜 로그인 계정은 비밀번호가 없어요)");
      const temp = tempPw();
      const salt = randBytes(16);
      await db.prepare("UPDATE users SET pw_hash = ?, salt = ?, iter = ?, fails = 0, lock_until = 0, must_change = 1 WHERE code = ?").bind(await pbkdf2(temp, salt, PBKDF2_ITER), b64(salt), PBKDF2_ITER, target).run();
      await db.prepare("DELETE FROM sessions WHERE code = ?").bind(target).run();
      await log(db, code, "reset_password", target, ip);
      return json({ ok: true, temp });
    }
    if (sub === "box" && method === "PUT") { // 관리자가 회원 대신 포켓몬 리스트 넣기 (그 회원의 은뚜껑 후보는 그대로 둠)
      const u = await db.prepare("SELECT is_admin FROM users WHERE code = ?").bind(target).first();
      if (!u || u.is_admin) return fail("포켓몬을 넣을 수 없는 계정이에요.");
      const old = await db.prepare("SELECT data FROM boxes WHERE code = ?").bind(target).first();
      let caps = []; try { caps = old ? JSON.parse(old.data).caps || [] : []; } catch {}
      const data = cleanBox({ box: b.box, caps });
      if (!data.box || !data.box.rows.length) return fail("넣을 포켓몬이 없어요.");
      const t = now();
      await db.prepare("INSERT INTO boxes (code, data, updated) VALUES (?, ?, ?) ON CONFLICT(code) DO UPDATE SET data = excluded.data, updated = excluded.updated").bind(target, JSON.stringify(data), t).run();
      await log(db, code, "put_box", target, ip);
      return json({ ok: true, count: data.box.rows.length, updated: t });
    }
    if (sub === "impersonate" && method === "POST") { // 비밀번호 없이 그 회원으로 들어가기 (60분, 관리 기록에 남음)
      const u = await db.prepare("SELECT is_admin FROM users WHERE code = ?").bind(target).first();
      if (!u || u.is_admin) return fail("들어갈 수 없는 계정이에요.");
      const token = newToken(), h = await sha256(token), exp = now() + IMP_MIN * 6e4;
      await db.prepare("INSERT INTO sessions (token_hash, code, expires) VALUES (?, ?, ?)").bind(h, target, exp).run();
      await db.prepare("INSERT INTO imp_sessions (token_hash, admin, expires) VALUES (?, ?, ?)").bind(h, code, exp).run();
      await db.prepare("DELETE FROM imp_sessions WHERE expires < ?").bind(now()).run();
      await log(db, code, "impersonate", target, ip);
      const back = cookieOf(req);
      return json2({ code: target, admin: false, mustChange: false, imp: true }, [setCookie(token, IMP_MIN * 60), setCookie(back, ADMIN_SESSION_H * 3600, BACK_COOKIE)]);
    }
    if (sub === "note" && method === "PUT") { // 관리자 메모(이름) 고치기
      const u = await db.prepare("SELECT is_admin FROM users WHERE code = ?").bind(target).first();
      if (!u || u.is_admin) return fail("고칠 수 없는 계정이에요.");
      if (noteName) await db.prepare("INSERT OR REPLACE INTO admin_notes (code, name) VALUES (?, ?)").bind(target, noteName).run();
      else await db.prepare("DELETE FROM admin_notes WHERE code = ?").bind(target).run();
      return json({ ok: true, name: noteName });
    }
    if (sub === "user" && method === "DELETE") {
      const u = await db.prepare("SELECT is_admin FROM users WHERE code = ?").bind(target).first();
      if (!u || u.is_admin) return fail("지울 수 없는 계정이에요.");
      for (const t of ["boxes", "sessions", "admin_notes", "sso", "users"]) await db.prepare(`DELETE FROM ${t} WHERE code = ?`).bind(target).run();
      await log(db, code, "delete_user", target, ip);
      return json({ ok: true });
    }
  }
  return fail("없는 주소예요.", 404);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/api/")) {
      try { return await api(req, env, url.pathname.slice(5).replace(/\/$/, "")); }
      catch (e) { return fail("서버 오류가 났어요.", 500); }
    }
    return env.ASSETS.fetch(req);
  },
};
