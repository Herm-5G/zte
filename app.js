const state = {
  bridgeUrl: localStorage.getItem("mf935_bridge") || "http://127.0.0.1:8787",
  dataLimitGb: Number(localStorage.getItem("mf935_data_limit_gb") || 10),
  loggedIn: false,
  pollTimer: null,
  lastBytes: null,
  lastBytesTime: null,
  trafficHistory: [],
  statusCache: {}
};

const $ = (id) => document.getElementById(id);
const GAUGE_CIRCUMFERENCE = 2 * Math.PI * 52; // 326.7

function toast(message, isError = false) {
  const el = $("toast");
  el.textContent = message;
  el.style.borderColor = isError ? "#ef4444" : "#10b981";
  el.classList.add("show");
  setTimeout(() => el.classList.remove("show"), 3200);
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
  try { data = JSON.parse(text); }
  catch { data = { raw: text }; }

  if (!res.ok) {
    throw new Error(data.error || data.detail || `Bridge HTTP ${res.status}`);
  }
  return data;
}

/* ---------- MF935 SMS UTF-16BE Hex Decoder / Encoder ---------- */

function decodeZteSmsHex(input) {
  if (!input || typeof input !== "string") return "";
  const clean = input.trim();

  // MF935 sends UTF-16BE hex: 004D0061...
  if (/^[0-9a-fA-F]+$/.test(clean) && clean.length % 4 === 0) {
    let out = "";
    for (let i = 0; i < clean.length; i += 4) {
      const code = parseInt(clean.slice(i, i + 4), 16);
      if (!Number.isNaN(code)) out += String.fromCharCode(code);
    }
    return out;
  }
  return input;
}

function encodeUtf16BeHex(str) {
  let hex = "";
  for (let i = 0; i < str.length; i++) {
    hex += str.charCodeAt(i).toString(16).padStart(4, "0").toUpperCase();
  }
  return hex;
}

/* ---------- Helpers ---------- */

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return "0 B";
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(2)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

function formatSpeed(bytesPerSec) {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec < 0) return "0.0 KB/s";
  if (bytesPerSec < 1024) return `${bytesPerSec.toFixed(0)} B/s`;
  if (bytesPerSec < 1024 ** 2) return `${(bytesPerSec / 1024).toFixed(1)} KB/s`;
  return `${(bytesPerSec / 1024 ** 2).toFixed(2)} MB/s`;
}

function prettyLabel(key) {
  const map = {
    network_provider_fullname: "Operator",
    network_provider: "Operator",
    network_type: "Network Type",
    rssi: "Signal Strength",
    lte_rsrp: "LTE RSRP",
    lte_rsrq: "LTE RSRQ",
    lte_snr: "LTE SNR",
    wan_ipaddr: "WAN IP Address",
    ipv6_wan_ipaddr: "WAN IPv6 Address",
    wan_active_band: "Active LTE Band",
    cell_id: "Cell ID",
    ssid: "Wi-Fi SSID",
    wifi_performance: "Wi-Fi Performance",
    lan_domain: "LAN Domain",
    imei: "IMEI",
    sim_imsi: "IMSI",
    wa_inner_version: "Software Version",
    cr_version: "Hardware Version",
    wifi_access_sta_num: "Wi-Fi Clients",
    max_access_num: "Max Access Number",
    modem_main_state: "Modem State",
    ppp_status: "PPP Status"
  };
  return map[key] || key.replace(/_/g, " ").replace(/\b\w/g, c => c.toUpperCase());
}

function rssiQuality(dbm) {
  const n = Number(dbm);
  if (!Number.isFinite(n)) return { pct: 0, label: "Unknown", class: "off" };
  // Typical LTE RSRP/RSSI mapping: -120 dBm -> 0%, -60 dBm -> 100%
  const pct = Math.max(0, Math.min(100, ((n + 120) / 60) * 100));
  let label = "Poor";
  if (pct >= 75) label = "Excellent";
  else if (pct >= 50) label = "Good";
  else if (pct >= 30) label = "Fair";
  return { pct, label };
}

function setGauge(el, pct) {
  const offset = GAUGE_CIRCUMFERENCE * (1 - Math.max(0, Math.min(1, pct / 100)));
  el.style.strokeDashoffset = offset.toFixed(2);
}

/* ---------- Bridge / Login ---------- */

async function checkBridge() {
  try {
    const data = await api("/api/health");
    $("bridgeDot").classList.remove("offline");
    $("bridgeDot").classList.add("online");
    $("bridgeText").textContent = `Bridge OK · ${data.mifiIp}`;
    return true;
  } catch {
    $("bridgeDot").classList.add("offline");
    $("bridgeDot").classList.remove("online");
    $("bridgeText").textContent = "Bridge Offline";
    return false;
  }
}

async function loginAndStart() {
  const bridgeUrl = $("bridgeUrlInput").value.trim();
  const password = $("mifiPasswordInput").value;

  if (!bridgeUrl) return toast("Bridge URL required", true);
  if (!password) return toast("MiFi password required", true);

  state.bridgeUrl = bridgeUrl;
  localStorage.setItem("mf935_bridge", bridgeUrl);

  $("settingsStatus").textContent = "Logging into MiFi...";

  try {
    const res = await api("/api/login", {
      method: "POST",
      body: JSON.stringify({ password })
    });
    state.loggedIn = true;
    $("settingsStatus").textContent =
      "✅ Logged in.\nDevice response: " + JSON.stringify(res.deviceResponse || res, null, 2);
    toast("Connected to MF935");
    $("settingsModal").classList.remove("open");
    startPolling();
  } catch (e) {
    $("settingsStatus").textContent = "❌ Login failed: " + e.message;
    toast(e.message, true);
  }
}

/* ---------- Status Loading ---------- */

async function loadStatus() {
  try {
    const data = await api("/api/status");
    state.statusCache = data;
    renderStatus(data);
    computeTrafficSpeed(data);
    $("lastUpdated").textContent = "Updated " + new Date().toLocaleTimeString();
  } catch (e) {
    // Session may have expired; attempt auto re-login if password exists
    toast("Status error: " + e.message, true);
  }
}

function renderStatus(data) {
  const rssi = data.rssi ?? data.lte_rsrp ?? "";
  const quality = rssiQuality(rssi);

  $("dashRssi").textContent = rssi || "—";
  $("topRssi").textContent = rssi ? `${rssi} dBm` : "— dBm";
  $("signalQualityTag").textContent = quality.label;
  setGauge($("signalGauge"), quality.pct);

  document.querySelectorAll(".bars .bar").forEach((bar, idx) => {
    const threshold = (idx + 1) * 20;
    bar.classList.toggle("on", quality.pct >= threshold - 10);
  });

  $("dashRsrp").textContent = data.lte_rsrp ? `${data.lte_rsrp} dBm` : "—";
  $("dashSnr").textContent = data.lte_snr ? `${data.lte_snr} dB` : "—";

  const operator = data.network_provider_fullname || data.network_provider || "—";
  $("chipOperator").textContent = `Operator: ${operator}`;
  $("chipNetwork").textContent = `Type: ${data.network_type || "—"}`;
  $("chipWan").textContent = `WAN: ${data.wan_ipaddr || "—"}`;

  const rx = Number(data.monthly_rx_bytes || 0);
  const tx = Number(data.monthly_tx_bytes || 0);
  const total = rx + tx;
  const limitBytes = state.dataLimitGb * 1024 ** 3;
  const pct = limitBytes > 0 ? Math.min(100, (total / limitBytes) * 100) : 0;

  $("dashDataUsed").textContent = formatBytes(total);
  $("dashDataLimit").textContent = `/ ${state.dataLimitGb} GB`;
  $("dashRxTotal").textContent = formatBytes(rx);
  $("dashTxTotal").textContent = formatBytes(tx);
  $("dataPercentTag").textContent = `${pct.toFixed(1)}%`;
  setGauge($("dataGauge"), pct);

  $("dashClients").textContent = data.wifi_access_sta_num ?? "—";
  $("dashMaxClients").textContent = data.max_access_num ?? "—";
  $("dashSsid").textContent = data.ssid || "—";
  $("dashDomain").textContent = data.lan_domain || "—";

  // Populate device info grid
  const keys = [
    "imei", "sim_imsi", "network_provider_fullname", "network_type",
    "rssi", "wan_ipaddr", "ipv6_wan_ipaddr", "wan_active_band",
    "ssid", "wifi_performance", "max_access_num", "lan_domain",
    "wa_inner_version", "cr_version", "ppp_status", "cell_id"
  ];
  const grid = $("deviceInfoGrid");
  grid.innerHTML = "";
  for (const k of keys) {
    const val = data[k] ?? "—";
    const cell = document.createElement("div");
    cell.className = "info-cell";
    cell.innerHTML = `<span>${prettyLabel(k)}</span><strong>${escapeHtml(String(val))}</strong>`;
    grid.appendChild(cell);
  }

  // Pre-fill Wi-Fi inputs when available
  if (data.ssid && document.activeElement !== $("wifiSsidInput")) {
    $("wifiSsidInput").value = data.ssid;
  }
  if (data.max_access_num && document.activeElement !== $("wifiMaxClientsInput")) {
    $("wifiMaxClientsInput").value = data.max_access_num;
  }
}

/* ---------- Real-time Traffic Graph ---------- */

function computeTrafficSpeed(data) {
  const rx = Number(data.monthly_rx_bytes || 0);
  const tx = Number(data.monthly_tx_bytes || 0);
  const now = Date.now();

  if (!state.lastBytes) {
    state.lastBytes = { rx, tx };
    state.lastBytesTime = now;
    return;
  }

  const dt = (now - state.lastBytesTime) / 1000;
  if (dt <= 0) return;

  const downSpeed = Math.max(0, (rx - state.lastBytes.rx) / dt);
  const upSpeed = Math.max(0, (tx - state.lastBytes.tx) / dt);

  state.lastBytes = { rx, tx };
  state.lastBytesTime = now;

  $("speedDown").textContent = formatSpeed(downSpeed);
  $("speedUp").textContent = formatSpeed(upSpeed);

  state.trafficHistory.push({ down: downSpeed, up: upSpeed });
  if (state.trafficHistory.length > 60) state.trafficHistory.shift();
  drawTrafficChart();
}

function drawTrafficChart() {
  const canvas = $("trafficCanvas");
  const ctx = canvas.getContext("2d");
  const w = canvas.width = canvas.clientWidth * devicePixelRatio;
  const h = canvas.height = 70 * devicePixelRatio;
  ctx.scale(devicePixelRatio, devicePixelRatio);

  const cw = canvas.clientWidth;
  const ch = 70;
  ctx.clearRect(0, 0, cw, ch);

  const history = state.trafficHistory;
  if (!history.length) return;

  const maxVal = Math.max(
    1024,
    ...history.map(p => Math.max(p.down, p.up))
  );

  const drawSeries = (key, color) => {
    ctx.beginPath();
    history.forEach((point, idx) => {
      const x = (idx / Math.max(1, history.length - 1)) * cw;
      const y = ch - (point[key] / maxVal) * (ch - 8) - 4;
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.stroke();
  };

  drawSeries("down", "#06b6d4");
  drawSeries("up", "#3b82f6");
}

/* ---------- SMS ---------- */

async function loadSms() {
  try {
    const data = await api("/api/sms");
    const list = $("smsList");
    list.innerHTML = "";

    let messages = data.messages;
    if (!Array.isArray(messages)) {
      if (Array.isArray(data.sms_data_total)) messages = data.sms_data_total;
      else messages = [];
    }

    const total = data.sms_nv_rev_total || messages.length;
    $("navSmsBadge").textContent = String(messages.length);
    $("smsCountMeta").textContent = `Showing ${messages.length} · Device total ${total}`;

    if (!messages.length) {
      list.innerHTML = `<div class="muted">No SMS messages found.</div>`;
      return;
    }

    for (const msg of messages) {
      const sender = msg.number || msg.phone_number || msg.sender || "Unknown";
      const date = msg.date || msg.time || "";
      const decoded = decodeZteSmsHex(msg.content || msg.sms_content || "");
      const id = msg.id || "";

      const item = document.createElement("div");
      item.className = "sms-item";
      item.innerHTML = `
        <div class="sms-meta">
          <span>📱 ${escapeHtml(sender)}</span>
          <span>${escapeHtml(date)} · ID ${escapeHtml(String(id))}</span>
        </div>
        <div class="sms-body">${escapeHtml(decoded)}</div>
        <div class="sms-actions">
          <button class="btn subtle" data-mark-read="${escapeHtml(String(id))}">Mark Read</button>
          <button class="btn danger" data-delete-sms="${escapeHtml(String(id))}">Delete</button>
        </div>
      `;
      list.appendChild(item);
    }

    list.querySelectorAll("[data-delete-sms]").forEach(btn => {
      btn.addEventListener("click", () => deleteSms(btn.dataset.deleteSms));
    });
    list.querySelectorAll("[data-mark-read]").forEach(btn => {
      btn.addEventListener("click", () => markSmsRead(btn.dataset.markRead));
    });
  } catch (e) {
    toast("SMS load failed: " + e.message, true);
  }
}

async function sendSms() {
  const number = $("smsNumber").value.trim();
  const text = $("smsText").value;
  if (!number) return toast("Recipient number required", true);
  if (!text) return toast("Message required", true);

  try {
    const hexBody = encodeUtf16BeHex(text);
    await api("/api/sms/send", {
      method: "POST",
      body: JSON.stringify({ number, messageHex: hexBody })
    });
    toast("SMS sent");
    $("smsText").value = "";
    $("smsCharCount").textContent = "0";
    loadSms();
  } catch (e) {
    toast("Send SMS failed: " + e.message, true);
  }
}

async function deleteSms(id) {
  try {
    await api("/api/sms/delete", {
      method: "POST",
      body: JSON.stringify({ id })
    });
    toast("SMS deleted");
    loadSms();
  } catch (e) {
    toast(e.message, true);
  }
}

async function markSmsRead(id) {
  try {
    await api("/api/sms/read", {
      method: "POST",
      body: JSON.stringify({ id })
    });
    toast("Marked as read");
  } catch (e) {
    toast(e.message, true);
  }
}

/* ---------- USSD ---------- */

async function sendUssd() {
  const code = $("ussdCodeInput").value.trim();
  if (!code) return toast("Enter USSD code", true);
  try {
    await api("/api/ussd/send", {
      method: "POST",
      body: JSON.stringify({ code })
    });
    toast("USSD sent");
    setTimeout(readUssd, 1200);
  } catch (e) {
    toast(e.message, true);
  }
}

async function readUssd() {
  try {
    const data = await api("/api/ussd/read");
    $("ussdOutput").textContent = JSON.stringify(data, null, 2);
  } catch (e) {
    $("ussdOutput").textContent = "Error: " + e.message;
  }
}

/* ---------- Device Actions ---------- */

async function runDeviceAction(path, confirmText = null) {
  if (confirmText && !confirm(confirmText)) return;
  try {
    const res = await api(path, { method: "POST" });
    toast("Done: " + JSON.stringify(res));
    loadStatus();
  } catch (e) {
    toast(e.message, true);
  }
}

async function saveSsid() {
  const ssid = $("wifiSsidInput").value.trim();
  const maxAccess = Number($("wifiMaxClientsInput").value || 1);
  if (!ssid) return toast("SSID required", true);
  try {
    await api("/api/wifi/ssid", {
      method: "POST",
      body: JSON.stringify({ ssid, maxAccess })
    });
    toast("SSID updated");
    loadStatus();
  } catch (e) {
    toast(e.message, true);
  }
}

async function saveWifiPerf() {
  const mode = $("wifiPerfSelect").value;
  try {
    await api("/api/wifi/performance", {
      method: "POST",
      body: JSON.stringify({ mode })
    });
    toast("Wi-Fi performance updated");
  } catch (e) {
    toast(e.message, true);
  }
}

/* ---------- Raw API ---------- */

async function rawGet() {
  const cmd = $("rawCmdInput").value.trim();
  try {
    const data = await api("/api/status?cmd=" + encodeURIComponent(cmd));
    $("rawGetOutput").textContent = JSON.stringify(data, null, 2);
  } catch (e) {
    $("rawGetOutput").textContent = "Error: " + e.message;
  }
}

async function rawPost() {
  const goformId = $("rawGoformId").value.trim();
  const extra = $("rawExtraParams").value.trim();
  if (!goformId) return toast("goformId required", true);

  const params = {};
  if (extra) {
    for (const pair of extra.split("&")) {
      const [k, v] = pair.split("=");
      if (k) params[k] = v ?? "";
    }
  }
  params.goformId = goformId;

  try {
    const data = await api("/api/set", {
      method: "POST",
      body: JSON.stringify(params)
    });
    $("rawPostOutput").textContent = JSON.stringify(data, null, 2);
  } catch (e) {
    $("rawPostOutput").textContent = "Error: " + e.message;
  }
}

/* ---------- Utilities & Init ---------- */

function escapeHtml(s) {
  return String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function startPolling() {
  if (state.pollTimer) clearInterval(state.pollTimer);
  loadStatus();
  state.pollTimer = setInterval(loadStatus, 4000);
}

function initNavigation() {
  document.querySelectorAll(".nav-item").forEach(btn => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".nav-item").forEach(b => b.classList.remove("active"));
      document.querySelectorAll(".view").forEach(v => v.classList.remove("active"));
      btn.classList.add("active");
      $(`view-${btn.dataset.view}`).classList.add("active");

      if (btn.dataset.view === "sms") loadSms();
      if (btn.dataset.view === "ussd") readUssd();
    });
  });

  $("menuToggle").addEventListener("click", () => {
    document.querySelector(".sidebar").classList.toggle("open");
  });
}

function initEvents() {
  $("themeToggle").addEventListener("click", () => {
    const html = document.documentElement;
    const next = html.dataset.theme === "dark" ? "light" : "dark";
    html.dataset.theme = next;
    localStorage.setItem("mf935_theme", next);
  });

  $("openSettingsBtn").addEventListener("click", () => {
    $("settingsModal").classList.add("open");
  });
  $("closeSettingsBtn").addEventListener("click", () => {
    $("settingsModal").classList.remove("open");
  });

  $("btnConnectBridge").addEventListener("click", loginAndStart);
  $("btnTestBridge").addEventListener("click", async () => {
    state.bridgeUrl = $("bridgeUrlInput").value.trim();
    localStorage.setItem("mf935_bridge", state.bridgeUrl);
    const ok = await checkBridge();
    $("settingsStatus").textContent = ok ? "✅ Bridge reachable" : "❌ Bridge unreachable";
  });

  $("globalRefreshBtn").addEventListener("click", loadStatus);
  $("btnRefreshSms").addEventListener("click", loadSms);
  $("btnSendSms").addEventListener("click", sendSms);
  $("smsText").addEventListener("input", () => {
    $("smsCharCount").textContent = String($("smsText").value.length);
  });

  $("btnConnectWan").addEventListener("click", () => runDeviceAction("/api/network/connect"));
  $("btnDisconnectWan").addEventListener("click", () => runDeviceAction("/api/network/disconnect"));
  $("btnReboot").addEventListener("click", () =>
    runDeviceAction("/api/reboot", "Reboot MF935? All devices will disconnect.")
  );

  $("btnSetConnMode").addEventListener("click", async () => {
    const mode = $("connectionModeSelect").value;
    try {
      await api("/api/network/mode", {
        method: "POST",
        body: JSON.stringify({ mode })
      });
      toast("Connection mode updated");
    } catch (e) {
      toast(e.message, true);
    }
  });

  $("btnSendUssd").addEventListener("click", sendUssd);
  $("btnRefreshUssd").addEventListener("click", readUssd);
  document.querySelectorAll(".ussd-preset").forEach(btn => {
    btn.addEventListener("click", () => {
      $("ussdCodeInput").value = btn.dataset.code;
      sendUssd();
    });
  });

  $("btnSaveSsid").addEventListener("click", saveSsid);
  $("btnSaveWifiPerf").addEventListener("click", saveWifiPerf);

  $("btnSaveDataLimit").addEventListener("click", () => {
    const gb = Number($("dataLimitGbInput").value || 10);
    state.dataLimitGb = gb;
    localStorage.setItem("mf935_data_limit_gb", String(gb));
    toast(`Data limit set to ${gb} GB`);
    if (state.statusCache) renderStatus(state.statusCache);
  });
  $("btnResetLocalLimit").addEventListener("click", () => {
    state.dataLimitGb = 10;
    $("dataLimitGbInput").value = 10;
    localStorage.setItem("mf935_data_limit_gb", "10");
    toast("Reset to 10 GB");
  });

  $("btnRawGet").addEventListener("click", rawGet);
  $("btnRawPost").addEventListener("click", rawPost);
}

function init() {
  const savedTheme = localStorage.getItem("mf935_theme");
  if (savedTheme) document.documentElement.dataset.theme = savedTheme;

  $("bridgeUrlInput").value = state.bridgeUrl;
  $("dataLimitGbInput").value = state.dataLimitGb;

  initNavigation();
  initEvents();

  checkBridge().then(ok => {
    if (ok) {
      startPolling();
    } else {
      $("settingsModal").classList.add("open");
    }
  });
}

init();
