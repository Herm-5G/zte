// Run: node bridge.js
// Requires Node.js 18+ (uses built-in http module only)
const http = require("http");
const { URL } = require("url");

const MIFI_IP = process.env.MIFI_IP || "192.168.1.1";
const MIFI_ORIGIN = `http://${MIFI_IP}`;
const BRIDGE_PORT = Number(process.env.BRIDGE_PORT || 8787);

let cookies = new Map(); // name -> value
let currentPassword = null;

function addCookies(setCookieHeaders = []) {
  for (const line of setCookieHeaders) {
    const [pair] = line.split(";");
    const idx = pair.indexOf("=");
    if (idx === -1) continue;
    const name = pair.slice(0, idx).trim();
    const value = pair.slice(idx + 1).trim();
    cookies.set(name, value);
  }
}

function cookieHeader() {
  return [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

function mifiRequest({ method = "GET", path, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const reqHeaders = {
      "Referer": `${MIFI_ORIGIN}/index.html`,
      "Origin": MIFI_ORIGIN,
      "X-Requested-With": "XMLHttpRequest",
      "User-Agent": "Mozilla/5.0 ZTE-MiFi-Bridge/1.0",
      ...headers
    };

    const cookie = cookieHeader();
    if (cookie) reqHeaders["Cookie"] = cookie;

    if (body && !reqHeaders["Content-Length"]) {
      reqHeaders["Content-Length"] = Buffer.byteLength(body);
    }

    const req = http.request(
      {
        hostname: MIFI_IP,
        port: 80,
        path,
        method,
        headers: reqHeaders,
        timeout: 10000
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          if (res.headers["set-cookie"]) addCookies(res.headers["set-cookie"]);
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8")
          });
        });
      }
    );

    req.on("timeout", () => req.destroy(new Error("MiFi request timeout")));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Private-Network": "true",
    "Cache-Control": "no-store"
  });
  res.end(body);
}

async function login(password) {
  currentPassword = password;
  cookies = new Map();

  const encoded = Buffer.from(password, "utf8").toString("base64");
  const body =
    `isTest=false&goformId=LOGIN&password=${encodeURIComponent(encoded)}`;

  const resp = await mifiRequest({
    method: "POST",
    path: "/goform/goform_set_cmd_process",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8"
    },
    body
  });

  let parsed;
  try { parsed = JSON.parse(resp.body); } catch { parsed = { raw: resp.body }; }

  // Many devices return result "0" or "3" on successful login.
  const ok = ["0", "3"].includes(String(parsed.result));
  return { ok, response: parsed, status: resp.status };
}

async function handle(req, res) {
  if (req.method === "OPTIONS") {
    return sendJson(res, 204, {});
  }

  const url = new URL(req.url, "http://127.0.0.1");
  const path = url.pathname;

  if (req.method === "GET" && path === "/api/health") {
    return sendJson(res, 200, {
      ok: true,
      mifiIp: MIFI_IP,
      loggedIn: !!currentPassword
    });
  }

  if (req.method === "POST" && path === "/api/config") {
    const body = await readJson(req);
    return sendJson(res, 200, {
      ok: true,
      mifiIp: body.bridgeUrl || MIFI_IP
    });
  }

  if (req.method === "POST" && path === "/api/login") {
    const body = await readJson(req);
    if (!body.password) return sendJson(res, 400, { error: "Password required" });
    try {
      const result = await login(body.password);
      if (!result.ok) {
        return sendJson(res, 401, {
          error: "Login rejected by MiFi",
          deviceResponse: result.response
        });
      }
      return sendJson(res, 200, { ok: true, deviceResponse: result.response });
    } catch (e) {
      return sendJson(res, 502, { error: "MiFi unreachable: " + e.message });
    }
  }

  if (req.method === "GET" && path === "/api/status") {
    const cmd = url.searchParams.get("cmd") ||
      "signalbar,network_type,wan_ipaddr,modem_main_state,rssi,lte_rsrp,wifi_access_sta_num,monthly_tx_bytes,monthly_rx_bytes,loginfo";
    const qs = new URLSearchParams({
      isTest: "false",
      cmd,
      multi_data: "1"
    });
    try {
      const resp = await mifiRequest({
        path: `/goform/goform_get_cmd_process?${qs.toString()}`
      });
      let parsed;
      try { parsed = JSON.parse(resp.body); } catch { parsed = { raw: resp.body }; }
      return sendJson(res, 200, parsed);
    } catch (e) {
      return sendJson(res, 502, { error: e.message });
    }
  }

  if (req.method === "GET" && path === "/api/sms") {
    const qs = new URLSearchParams({
      isTest: "false",
      cmd: "sms_data_total",
      page: "0",
      data_per_page: "50",
      mem_store: "1",
      tags: "1",
      multi_data: "1"
    });
    try {
      const resp = await mifiRequest({
        path: `/goform/goform_get_cmd_process?${qs.toString()}`
      });
      let parsed;
      try { parsed = JSON.parse(resp.body); } catch { parsed = { raw: resp.body }; }
      return sendJson(res, 200, parsed);
    } catch (e) {
      return sendJson(res, 502, { error: e.message });
    }
  }

  if (req.method === "POST" && path.startsWith("/api/network/")) {
    const goformId =
      path.endsWith("connect") && !path.endsWith("disconnect")
        ? "CONNECT_NETWORK"
        : "DISCONNECT_NETWORK";
    return sendGoform(res, goformId);
  }

  if (req.method === "POST" && path === "/api/reboot") {
    return sendGoform(res, "REBOOT_DEVICE");
  }

  if (req.method === "POST" && path === "/api/set") {
    const body = await readJson(req);
    if (!body.goformId) return sendJson(res, 400, { error: "goformId required" });
    const params = new URLSearchParams({ isTest: "false" });
    for (const [k, v] of Object.entries(body)) {
      if (k === "goformId") continue;
      params.set(k, String(v));
    }
    params.set("goformId", body.goformId);
    return postSet(res, params.toString());
  }

  return sendJson(res, 404, { error: "Not found" });
}

async function sendGoform(res, goformId) {
  const body = new URLSearchParams({
    isTest: "false",
    goformId
  }).toString();
  return postSet(res, body);
}

async function postSet(res, body) {
  try {
    const resp = await mifiRequest({
      method: "POST",
      path: "/goform/goform_set_cmd_process",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8"
      },
      body
    });
    let parsed;
    try { parsed = JSON.parse(resp.body); } catch { parsed = { raw: resp.body }; }
    return sendJson(res, 200, parsed);
  } catch (e) {
    return sendJson(res, 502, { error: e.message });
  }
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      try { resolve(raw ? JSON.parse(raw) : {}); }
      catch { resolve({}); }
    });
    req.on("error", reject);
  });
}

http
  .createServer((req, res) => {
    handle(req, res).catch((e) => {
      sendJson(res, 500, { error: e.message });
    });
  })
  .listen(BRIDGE_PORT, "127.0.0.1", () => {
    console.log(`✅ ZTE MiFi bridge running:`);
    console.log(`   http://127.0.0.1:${BRIDGE_PORT}`);
    console.log(`   Target MiFi: ${MIFI_ORIGIN}`);
  });
