import { strictWriterDb } from '../src/writer-fence.js';
import { trustedFixtureSqlite } from './fixture-writer.mjs';
// 테스트용 D1 대역. Node 내장 SQLite 로 실제 schema.sql 을 올려 두고,
// D1 의 prepare/bind/all/first/run/batch 모양만 맞춘다.
// 손으로 만든 질의 분기 대신 진짜 SQL 이 돌기 때문에 UNIQUE 인덱스와 LIKE 조건까지 그대로 검증된다.
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";

const SCHEMA = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");

function insertRow(db, row) {
  const full = {
    id: row.id,
    status: row.status ?? "pending",
    species: row.species,
    lat: row.lat,
    lon: row.lon,
    public_lat: row.public_lat ?? null,
    public_lon: row.public_lon ?? null,
    approx_lat: row.approx_lat ?? null,
    approx_lon: row.approx_lon ?? null,
    pending_public: row.pending_public ?? 0,
    observed_on: row.observed_on ?? "2026-09-19",
    received_at: row.received_at ?? new Date().toISOString(),
    decided_at: row.decided_at ?? null,
    bird_count: row.bird_count ?? null,
    reporter: row.reporter ?? null,
    note: row.note ?? null,
    admin_note: row.admin_note ?? null,
    site_id: row.site_id ?? null,
    name_public: row.name_public ?? 0,
    spot_key: row.spot_key ?? null,
    ip_hash: row.ip_hash ?? "hash",
    dedupe_hash: row.dedupe_hash ?? "dedupe-" + row.id,
  };
  const cols = Object.keys(full);
  const marks = cols.map((_, i) => "?" + (i + 1)).join(", ");
  db.prepare(
    `INSERT INTO reports (${cols.join(", ")}) VALUES (${marks})`,
  ).run(...cols.map((c) => full[c]));
}

export function fakeDb(initialRows = []) {
  const db = new DatabaseSync(":memory:");
  db.exec(SCHEMA);
  db.exec(readFileSync(new URL("../../docs/long-term-db-phase2a/migrations/0001_core.sql",import.meta.url),"utf8"));
  for (const row of initialRows) insertRow(trustedFixtureSqlite(db), row);

  function prepare(sql) {
    let params = [];
    const statement = {
      async batchResult(){if(/^\s*SELECT\b/i.test(sql))return {results:db.prepare(sql).all(...params).map(r=>({...r})),success:true,meta:{changes:0}}; const info=db.prepare(sql).run(...params);return {results:[],success:true,meta:{changes:Number(info.changes)}};},
      bind(...values) {
        params = values;
        return statement;
      },
      async all() {
        return { results: db.prepare(sql).all(...params) };
      },
      async first() {
        return db.prepare(sql).get(...params) ?? null;
      },
      async run() {
        db.prepare(sql).run(...params);
        const info = db.prepare("SELECT changes() AS n").get();
        return { success: true,meta:{changes:Number(info.n)} };
      },
    };
    return statement;
  }

  return strictWriterDb({
    prepare,
    async batch(statements) {
      db.exec("BEGIN");
      try{const result=[];for(const statement of statements)result.push(await statement.batchResult());db.exec("COMMIT");return result;}catch(error){db.exec("ROLLBACK");throw error;}
    },
    // 테스트에서 저장 결과를 확인할 때 쓴다. 매번 현재 상태를 읽어 온다.
    get rows() {
      return db.prepare("SELECT * FROM reports ORDER BY received_at").all();
    },
  },true);
}

export const ORIGIN = { Origin: "https://wooil1964.github.io" };

// 개인정보·좌표 비노출 문자열 검사용 직렬화.
// 응답 계약상 시각 필드에 든 유효한 ISO 시각 값만 "<시각>"으로 바꾸고 키 이름은 남긴다.
//   상태 응답 receivedAt·decidedAt(public.js handleStatus), 목록 generatedAt, 공개 응답 serverTime(publication.js),
//   현장 업데이트 expiresAt·firstSeenAt·updatedAt·history[].at(field-updates.js 공개 형태). 실행 순간의 초("…:37.254Z")가 좌표 조각("37.2")처럼
// 보여 생기던 간헐 거짓 실패를 막는다. 다른 필드(lat·lon·note 등)에 든 시각 모양 문자열, 시각 필드의 유효하지 않은
// 값은 그대로 검사한다. lat·lon 같은 금지 필드의 존재는 이 함수가 아니라 원본 응답(JSON.stringify)에서 검사한다.
export const RESPONSE_TIME_FIELDS = Object.freeze(["receivedAt", "decidedAt", "generatedAt", "serverTime", "expiresAt", "firstSeenAt", "updatedAt", "at"]);
const ISO_INSTANT = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.\d{1,9})?Z$/;
export function isValidIsoInstant(value) {
  const parts = typeof value === "string" && ISO_INSTANT.exec(value);
  if (!parts) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === parts[1];  // 2월 30일·25시 등 넘침 거부
}
export function jsonMaskingTimes(value) {
  return JSON.stringify(value, (key, v) => (RESPONSE_TIME_FIELDS.includes(key) && isValidIsoInstant(v) ? "<시각>" : v));
}

export function publicEnv(db, overrides = {}) {
  return {
    FIELD_NEWS_RETIRED: 'false', // historical field/D1 security fixtures only
    ENVIRONMENT: "production",
    REPORTS_DB: db,
    REPORT_IP_SALT: "test-salt",
    TURNSTILE_SECRET_KEY: "test-secret",
    ...overrides,
  };
}

// Turnstile 을 항상 통과시키는 fetch 대역은 쓰지 않는다.
// 실제 코드가 env 의 시크릿으로 siteverify 를 부르므로 globalThis.fetch 를 잠시 바꾼다.
export function withTurnstile(success, run) {
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ success }));
  return Promise.resolve(run()).finally(() => {
    globalThis.fetch = original;
  });
}

export function submitRequest(body) {
  return new Request("https://reports.example/reports", {
    method: "POST",
    headers: { ...ORIGIN, "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.7" },
    body: JSON.stringify(body),
  });
}

// 관찰일은 실행 시점 기준 어제로 잡는다. 날짜를 고정하면 시간이 지나 테스트가 저절로 깨진다.
export function yesterdayKst() {
  const shifted = new Date(Date.now() + 9 * 60 * 60 * 1000 - 24 * 60 * 60 * 1000);
  const month = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const day = String(shifted.getUTCDate()).padStart(2, "0");
  return `${shifted.getUTCFullYear()}-${month}-${day}`;
}

export function validBody(overrides = {}) {
  return {
    species: "붉은양진이, 흰꼬리딱새",
    lat: 37.5642583333,
    lon: 126.8920861111,
    observedOn: yesterdayKst(),
    turnstileToken: "token",
    ...overrides,
  };
}

// 정본(dual-write) 스키마까지 올린 D1 대역(schema.sql + Phase 2A 0001 + 0003). batch 는 D1 처럼 한 트랜잭션이다.
// sqlite 로 원본 핸들을 꺼내 시험 자료를 직접 넣을 수 있다.
const CANONICAL_DDL = ["../schema.sql", "../../docs/long-term-db-phase2a/migrations/0001_core.sql", "../../docs/long-term-db-phase2d1/migrations/0003_captcha_redemptions.sql"]
  .map((p) => readFileSync(new URL(p, import.meta.url), "utf8")).join("\n");

export function canonicalDb({ strict = true } = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec(CANONICAL_DDL);
  const prepare = (sql) => {
    let params = [];
    const s = {
      async batchResult(){if(/^\s*SELECT\b/i.test(sql))return {results:db.prepare(sql).all(...params).map(r=>({...r})),success:true,meta:{changes:0}};const info=db.prepare(sql).run(...params);return {results:[],success:true,meta:{changes:Number(info.changes)}};},
      bind(...v) { params = v; return s; },
      // D1 처럼 일반 객체로 돌려준다(node:sqlite 행은 null prototype).
      async all() { return { success: true, results: db.prepare(sql).all(...params).map((r) => ({ ...r })) }; },
      async first() { const r = db.prepare(sql).get(...params); return r ? { ...r } : null; },
      async run() { const result=db.prepare(sql).run(...params); return { success: true, meta: { changes: Number(result.changes) } }; },
    };
    return s;
  };
  const d1 = {
    prepare,
    async batch(list) {
      db.exec("BEGIN");
      try { const result=[];for (const s of list)result.push(await s.batchResult());db.exec("COMMIT");return result;}catch(e){db.exec("ROLLBACK");throw e;}
    },
    count: (sql) => db.prepare(sql).get().n,
    sqlite: trustedFixtureSqlite(db),
  };
  return strict ? strictWriterDb(d1, true) : d1;
}
