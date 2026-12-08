// k6 run -e BASE_URL=http://localhost:3000 -e API_KEY=stk_... load/k6.js
// The hot path is ingest: every open tab posts a chunk every few seconds. Admin reads (bug lists) are the second load.
// Run the API with INGEST_RATE_LIMIT_PER_MINUTE and RATE_LIMIT_PER_MINUTE raised: all traffic comes from one IP and one key.
import http from "k6/http";
import { check, sleep } from "k6";

const BASE = __ENV.BASE_URL || "http://localhost:3000";
const ADMIN = { headers: { authorization: `Bearer ${__ENV.API_KEY}`, "content-type": "application/json" } };
const CHUNKS = 20;

export const options = {
  scenarios: {
    ingest: { executor: "constant-arrival-rate", exec: "ingest", rate: 300, timeUnit: "1s", duration: "40s", preAllocatedVUs: 50 },
    readers: { executor: "constant-vus", exec: "read", vus: 20, duration: "40s" },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    "http_req_duration{scenario:ingest}": ["p(95)<200"],
    "http_req_duration{scenario:readers}": ["p(95)<300"],
  },
};

export function setup() {
  const p = http.post(`${BASE}/v1/projects`, JSON.stringify({ name: `k6-${Date.now()}` }), ADMIN).json();
  return { projectId: p.id, ingestKey: p.ingestKey };
}

// A 50-event chunk: clicks, inputs and a DOM mutation, the mix a real recorder sends.
function events(seq) {
  const t = Date.now();
  return Array.from({ length: 50 }, (_, i) =>
    i % 3 === 0
      ? { type: 3, timestamp: t + i * 40, data: { source: 2, type: 2, id: 10 + (i % 7), x: 10 * i, y: 300 } }
      : i % 3 === 1
        ? { type: 3, timestamp: t + i * 40, data: { source: 5, id: 20, text: "x".repeat(i) } }
        : {
            type: 3,
            timestamp: t + i * 40,
            data: { source: 0, adds: [], removes: [], texts: [{ id: 30, value: `${seq}` }], attributes: [] },
          },
  );
}

export function ingest(data) {
  const n = __ITER;
  const body = {
    sessionId: `k6-${__VU}-${Math.floor(n / CHUNKS)}-sess`,
    seq: n % CHUNKS,
    events: events(n),
    end: n % CHUNKS === CHUNKS - 1,
  };
  const res = http.post(`${BASE}/v1/ingest`, JSON.stringify(body), {
    headers: { authorization: `Bearer ${data.ingestKey}`, "content-type": "application/json" },
  });
  check(res, { "ingest 202": (r) => r.status === 202 });
}

export function read(data) {
  const res = http.get(`${BASE}/v1/projects/${data.projectId}/bugs?limit=20`, ADMIN);
  check(res, { "bugs 200": (r) => r.status === 200 });
  sleep(0.1); // think time: a dashboard, not a scraper
}
