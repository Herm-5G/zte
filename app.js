const state = {
  bridgeUrl: localStorage.getItem("bridgeUrl") || "http://127.0.0.1:8787",
  loggedIn: false,
  statusTimer: null
};

const $ = (id) => document.getElementById(id);

function toast(msg, isError = false) {
  const el = $("toast");
  el.textContent = msg;
  el.style.borderColor = isError ? "#ef4444" : "#10b981";
  el.classList.add("show");
  setTimeout(() => el.classList.remove("show"), 3000);
}

async function api(path, options = {}) {
  const base = state.bridgeUrl.replace(/\/+$/, "");
  const res = await fetch(base + path, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(options.headers || {})
    }
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  if (!res.ok) {
    throw new Error(data.error || data.detail || `Bridge error ${res.status}`);
  }
  return data;
}

async function checkBridge() {
  const badge = $("bridgeStatus");
  try {
    const data = await api("/api/health");
    badge.textContent = `🟢 Bridge OK (${data.mifiIp || "MiFi"})`;
    badge.style.borderColor = "#10b981";
    return true;
  } catch (e) {
    badge.textContent = "🔴 Bridge offline";
    badge.style.borderColor = "#ef4444";
    return false;
  }
}

async function saveAndLogin() {
  const bridge = $("bridgeUrl").value.trim();
  const password = $("mifiPassword").value;
  if (!bridge) return toast("Bridge URL required", true);
  if (!password) return toast("MiFi password required", true);

  state.bridgeUrl = bridge;
  localStorage.setItem("bridgeUrl", bridge);

  try {
    await api("/api/config", {
      method: "POST",
      body: JSON.stringify({ bridgeUrl: bridge })
    });
    const res = await api("/api/login", {
      method: "POST",
      body: JSON.stringify({ password })
    });
    state.loggedIn = true;
    toast("Logged in to MiFi");
    $("setupCard").style.display = "none";
    await loadStatus();
  } catch (e) {
    toast(e.message, true);
  }
}

function formatBytes(n) {
  n = Number(n);
  if (!Number.isFinite(n) || n < 0) return "—";
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(2)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

function prettyKey(k) {
  return k
    .replace(/_/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

async function loadStatus() {
  try {
    const data = await api("/api/status");
    $("rawStatusJson").textContent = JSON.stringify(data, null, 2);

    const grid = $("metricGrid");
    grid.innerHTML = "";

    const knownOrder = [
      "signalbar",
      "network_type",
      "wan_ipaddr",
      "modem_main_state",
      "rssi",
      "lte_rsrp",
      "wifi_access_sta_num",
      "monthly_tx_bytes",
      "monthly_rx_bytes"
    ];

    const entries = [];
    const seen = new Set();

    for (const key of knownOrder) {
      if (key in data) {
        seen.add(key);
        let val = data[key];
        if (key.includes("bytes")) val = formatBytes(val);
        entries.push([key, val]);
      }
    }

    for (const [key, val] of Object.entries(data)) {
      if (seen.has(key)) continue;
      if (typeof val === "object") continue;
      entries.push([key, val]);
    }

    for (const [key, val] of entries.slice(0, 18)) {
      const div = document.createElement("div");
      div.className = "metric";
      div.innerHTML = `
        <div class="label">${prettyKey(key)}</div>
        <div class="value">${val ?? "—"}</div>
      `;
      grid.appendChild(div);
    }
  } catch (e) {
    toast("Status failed: " + e.message, true);
  }
}

async function loadSms() {
  try {
    const data = await api("/api/sms");
    $("rawSmsJson").textContent = JSON.stringify(data, null, 2);

    const list = $("smsList");
    list.innerHTML = "";

    let messages = data.messages;
    if (!Array.isArray(messages)) {
      if (Array.isArray(data.sms_data_total)) messages = data.sms_data_total;
      else if (Array.isArray(data)) messages = data;
      else messages = [];
    }

    if (!messages.length) {
      list.innerHTML = `<div class="card">No SMS messages found or device uses a different SMS field.</div>`;
      return;
    }

    for (const msg of messages) {
      const item = document.createElement("div");
      item.className = "sms-item";
      const sender = msg.phone_number || msg.sender || msg.number || "Unknown";
      const time = msg.date || msg.time || msg.receive_time || "";
      const body = msg.content || msg.sms_content || msg.body || "";
      item.innerHTML = `
        <div class="meta">📱 ${sender} ${time ? "• " + time : ""}</div>
        <div class="body">${escapeHtml(body)}</div>
      `;
      list.appendChild(item);
    }
  } catch (e) {
    toast("SMS failed: " + e.message, true);
  }
}

function escapeHtml(s) {
  return String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

async function runAction(action) {
  const map = {
    connect: { path: "/api/network/connect", confirm: null },
    disconnect: { path: "/api/network/disconnect", confirm: null },
    reboot: { path: "/api/reboot", confirm: "Reboot the MiFi? All devices will disconnect." }
  };
  const cfg = map[action];
  if (!cfg) return;
  if (cfg.confirm && !confirm(cfg.confirm)) return;

  try {
    const data = await api(cfg.path, { method: "POST" });
    toast("Action completed: " + JSON.stringify(data));
    if (action !== "reboot") loadStatus();
  } catch (e) {
    toast(e.message, true);
  }
}

async function quickGoform() {
  const goformId = $("quickGoformId").value.trim();
  if (!goformId) return toast("Enter goformId", true);
  try {
    const data = await api("/api/set", {
      method: "POST",
      body: JSON.stringify({ goformId })
    });
    toast("Sent: " + JSON.stringify(data));
  } catch (e) {
    toast(e.message, true);
  }
}

async function rawGet() {
  const cmd = $("rawCmdInput").value.trim();
  try {
    const data = await api("/api/status?cmd=" + encodeURIComponent(cmd));
    $("rawOutput").textContent = JSON.stringify(data, null, 2);
  } catch (e) {
    $("rawOutput").textContent = "Error: " + e.message;
  }
}

function initTabs() {
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".tab-content").forEach((c) => c.classList.remove("active"));
      btn.classList.add("active");
      $(`tab-${btn.dataset.tab}`).classList.add("active");

      if (btn.dataset.tab === "status") loadStatus();
      if (btn.dataset.tab === "sms") loadSms();
    });
  });
}

function init() {
  $("bridgeUrl").value = state.bridgeUrl;
  initTabs();

  $("saveLoginBtn").addEventListener("click", saveAndLogin);
  $("testBridgeBtn").addEventListener("click", async () => {
    state.bridgeUrl = $("bridgeUrl").value.trim();
    localStorage.setItem("bridgeUrl", state.bridgeUrl);
    const ok = await checkBridge();
    toast(ok ? "Bridge reachable" : "Bridge unreachable", !ok);
  });
  $("refreshStatusBtn").addEventListener("click", loadStatus);
  $("refreshSmsBtn").addEventListener("click", loadSms);
  $("quickGoformBtn").addEventListener("click", quickGoform);
  $("rawGetBtn").addEventListener("click", rawGet);

  document.querySelectorAll("[data-action]").forEach((btn) => {
    btn.addEventListener("click", () => runAction(btn.dataset.action));
  });

  checkBridge().then((ok) => {
    if (ok) {
      loadStatus();
      state.statusTimer = setInterval(loadStatus, 5000);
    }
  });
}

init();
