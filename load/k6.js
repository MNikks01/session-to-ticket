// k6 run -e BASE_URL=http://localhost:3000 -e API_KEY=vqa_... -e AGENT_URL=http://localhost:4000/ apps/api/load/k6.js
// Exercises the API itself: dashboard reads (run summary, gate, calls, run list) and CI starting regression runs.
// The API must run with ALLOW_INSECURE_AGENT_URLS=true to accept the local mock agent.
import http from "k6/http";
import { check, sleep } from "k6";

const BASE = __ENV.BASE_URL || "http://localhost:3000";
const JSON_AUTH = { headers: { authorization: `Bearer ${__ENV.API_KEY}`, "content-type": "application/json" } };
const SCENARIOS = 20;

export const options = {
  scenarios: {
    readers: {
      executor: "ramping-vus",
      exec: "read",
      stages: [
        { duration: "10s", target: 50 },
        { duration: "30s", target: 50 },
        { duration: "5s", target: 0 },
      ],
    },
    runs: { executor: "constant-arrival-rate", exec: "startRun", rate: 5, timeUnit: "1s", duration: "40s", preAllocatedVUs: 10 },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    "http_req_duration{scenario:readers}": ["p(95)<300"],
    "http_req_duration{scenario:runs}": ["p(95)<500"],
  },
};

const post = (path, body) => http.post(`${BASE}${path}`, JSON.stringify(body), JSON_AUTH);

export function setup() {
  const stamp = Date.now();
  const agentId = post("/v1/agents", { name: `k6-${stamp}`, url: __ENV.AGENT_URL || "http://localhost:4000/" }).json("id");
  const scenarioIds = Array.from({ length: SCENARIOS }, (_, i) =>
    post("/v1/scenarios", {
      name: `k6-${stamp}-${i}`,
      language: i % 2 ? "ta-IN" : "hi-IN",
      turns: [
        { say: i % 2 ? "என் கணக்கு இருப்பு என்ன" : "मेरा बैलेंस बताइए", expectAny: [i % 2 ? "இருப்பு" : "बैलेंस"] },
        { say: i % 2 ? "நன்றி" : "धन्यवाद" },
      ],
    }).json("id"),
  );
  const baselineRunId = post("/v1/runs", { agentId, scenarioIds }).json("id");
  return { agentId, scenarioIds, baselineRunId };
}

export function read(data) {
  const res = http.batch([
    ["GET", `${BASE}/v1/runs/${data.baselineRunId}`, null, JSON_AUTH],
    ["GET", `${BASE}/v1/runs/${data.baselineRunId}/gate`, null, JSON_AUTH],
    ["GET", `${BASE}/v1/runs/${data.baselineRunId}/calls?limit=20`, null, JSON_AUTH],
    ["GET", `${BASE}/v1/runs?limit=20`, null, JSON_AUTH],
  ]);
  check(res[0], { "run 200": (r) => r.status === 200 });
  check(res[1], { "gate 200": (r) => r.status === 200 });
  check(res[2], { "calls 200": (r) => r.status === 200 });
  check(res[3], { "runs 200": (r) => r.status === 200 });
  sleep(0.5); // think time
}

export function startRun(data) {
  check(post("/v1/runs", { agentId: data.agentId, scenarioIds: data.scenarioIds }), { "run 202": (r) => r.status === 202 });
}
