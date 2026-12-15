#!/usr/bin/env python3
"""
ZTE MF935 Auto-Run Bridge + Web Server
Double-click or run: python3 MF935-Auto.py
Starts at http://127.0.0.1:8787 and opens your browser automatically.
"""
import base64
import http.cookiejar
import json
import os
import sys
import threading
import time
import urllib.parse
import urllib.request
import webbrowser
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

MIFI_IP = os.environ.get("MIFI_IP", "192.168.1.1")
MIFI_ORIGIN = f"http://{MIFI_IP}"
PORT = int(os.environ.get("BRIDGE_PORT", "8787"))

os.chdir(os.path.dirname(os.path.abspath(__file__)))

cookie_jar = http.cookiejar.CookieJar()
opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cookie_jar))

current_password = None
request_lock = threading.Lock()


def mifi_request(path, method="GET", data=None, headers=None):
    url = MIFI_ORIGIN + path
    req_headers = {
        "Referer": f"{MIFI_ORIGIN}/index.html",
        "Origin": MIFI_ORIGIN,
        "X-Requested-With": "XMLHttpRequest",
        "User-Agent": "Mozilla/5.0 MF935-AutoBridge/3.0",
    }
    if headers:
        req_headers.update(headers)

    body = None
    if data is not None:
        if isinstance(data, dict):
            body = urllib.parse.urlencode(data).encode("utf-8")
        elif isinstance(data, str):
            body = data.encode("utf-8")
        else:
            body = data

    req = urllib.request.Request(url, data=body, headers=req_headers, method=method)
    with opener.open(req, timeout=10) as resp:
        raw = resp.read().decode("utf-8", errors="replace")
        return raw


def parse_json_safe(text):
    try:
        return json.loads(text)
    except Exception:
        return {"raw": text}


def login_mifi(password):
    global current_password
    current_password = password
    cookie_jar.clear()
    encoded = base64.b64encode(password.encode("utf-8")).decode("ascii")
    data = {
        "isTest": "false",
        "goformId": "LOGIN",
        "password": encoded,
    }
    raw = mifi_request(
        "/goform/goform_set_cmd_process",
        method="POST",
        data=data,
        headers={"Content-Type": "application/x-www-form-urlencoded; charset=UTF-8"},
    )
    parsed = parse_json_safe(raw)
    ok = str(parsed.get("result", "")) in ("0", "3")
    return ok, parsed


def ensure_logged_in():
    if not current_password:
        return
    try:
        raw = mifi_request(
            f"/goform/goform_get_cmd_process?isTest=false&cmd=loginfo&_={int(time.time()*1000)}"
        )
        parsed = parse_json_safe(raw)
        if str(parsed.get("loginfo", "")) == "0":
            login_mifi(current_password)
    except Exception:
        pass


def post_goform(params):
    payload = {"isTest": "false"}
    payload.update({k: str(v) for k, v in params.items()})
    raw = mifi_request(
        "/goform/goform_set_cmd_process",
        method="POST",
        data=payload,
        headers={"Content-Type": "application/x-www-form-urlencoded; charset=UTF-8"},
    )
    return parse_json_safe(raw)


class Handler(SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Methods", "GET,POST,OPTIONS")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def send_json(self, status, obj):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def read_json_body(self):
        length = int(self.headers.get("Content-Length", "0") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            return json.loads(raw.decode("utf-8"))
        except Exception:
            return {}

    def do_OPTIONS(self):
        self.send_response(204)
        self.end_headers()

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        qs = urllib.parse.parse_qs(parsed.query)

        if path == "/api/health":
            return self.send_json(200, {
                "ok": True,
                "mifiIp": MIFI_IP,
                "loggedIn": bool(current_password),
            })

        if path == "/api/status":
            default_cmd = ",".join([
                "network_provider_fullname", "network_provider", "network_type",
                "rssi", "signalbar", "lte_rsrp", "lte_rsrq", "lte_snr",
                "wan_ipaddr", "ipv6_wan_ipaddr", "wan_active_band", "cell_id",
                "ssid", "wifi_performance", "max_access_num", "wifi_access_sta_num",
                "lan_domain", "imei", "sim_imsi", "wa_inner_version", "cr_version",
                "modem_main_state", "ppp_status", "monthly_tx_bytes", "monthly_rx_bytes",
            ])
            cmd = (qs.get("cmd") or [default_cmd])[0]
            query = urllib.parse.urlencode({
                "isTest": "false",
                "cmd": cmd,
                "multi_data": "1",
            })
            try:
                with request_lock:
                    ensure_logged_in()
                    raw = mifi_request(f"/goform/goform_get_cmd_process?{query}")
                return self.send_json(200, parse_json_safe(raw))
            except Exception as e:
                return self.send_json(502, {"error": str(e)})

        if path == "/api/sms":
            query = urllib.parse.urlencode({
                "isTest": "false",
                "cmd": "sms_data_total",
                "page": "0",
                "data_per_page": "50",
                "mem_store": "1",
                "tags": "10",
                "order_by": "order by id desc",
                "multi_data": "1",
            })
            try:
                with request_lock:
                    ensure_logged_in()
                    raw = mifi_request(f"/goform/goform_get_cmd_process?{query}")
                return self.send_json(200, parse_json_safe(raw))
            except Exception as e:
                return self.send_json(502, {"error": str(e)})

        if path == "/api/ussd/read":
            query = urllib.parse.urlencode({
                "isTest": "false",
                "cmd": "ussd_data_total",
                "multi_data": "1",
            })
            try:
                with request_lock:
                    ensure_logged_in()
                    raw = mifi_request(f"/goform/goform_get_cmd_process?{query}")
                return self.send_json(200, parse_json_safe(raw))
            except Exception as e:
                return self.send_json(502, {"error": str(e)})

        return super().do_GET()

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        body = self.read_json_body()

        if path == "/api/login":
            password = body.get("password", "")
            if not password:
                return self.send_json(400, {"error": "Password required"})
            try:
                with request_lock:
                    ok, parsed_resp = login_mifi(password)
                if not ok:
                    return self.send_json(401, {
                        "error": "Login rejected by MiFi",
                        "deviceResponse": parsed_resp,
                    })
                return self.send_json(200, {"ok": True, "deviceResponse": parsed_resp})
            except Exception as e:
                return self.send_json(502, {"error": f"MiFi unreachable: {e}"})

        try:
            with request_lock:
                ensure_logged_in()

                if path == "/api/network/connect":
                    return self.send_json(200, post_goform({"goformId": "CONNECT_NETWORK"}))

                if path == "/api/network/disconnect":
                    return self.send_json(200, post_goform({"goformId": "DISCONNECT_NETWORK"}))

                if path == "/api/network/mode":
                    return self.send_json(200, post_goform({
                        "goformId": "SET_CONNECTION_MODE",
                        "ConnectionMode": body.get("mode", "auto_dial"),
                        "roam_setting_option": "off",
                    }))

                if path == "/api/reboot":
                    return self.send_json(200, post_goform({"goformId": "REBOOT_DEVICE"}))

                if path == "/api/sms/send":
                    if not body.get("number") or not body.get("messageHex"):
                        return self.send_json(400, {"error": "number and messageHex required"})
                    return self.send_json(200, post_goform({
                        "goformId": "SEND_SMS",
                        "notCallback": "true",
                        "Number": body["number"],
                        "MessageBody": body["messageHex"],
                        "ID": "-1",
                        "encode_type": "GSM7_default",
                    }))

                if path == "/api/sms/delete":
                    if not body.get("id"):
                        return self.send_json(400, {"error": "id required"})
                    return self.send_json(200, post_goform({
                        "goformId": "DELETE_SMS",
                        "msg_id": f"{body['id']};",
                    }))

                if path == "/api/sms/read":
                    if not body.get("id"):
                        return self.send_json(400, {"error": "id required"})
                    return self.send_json(200, post_goform({
                        "goformId": "SET_MSG_READ",
                        "msg_id": str(body["id"]),
                        "tag": "1",
                    }))

                if path == "/api/wifi/ssid":
                    return self.send_json(200, post_goform({
                        "goformId": "SET_WIFI_INFO",
                        "ssid": body.get("ssid", ""),
                        "max_access_num": str(body.get("maxAccess", 1)),
                    }))

                if path == "/api/wifi/performance":
                    return self.send_json(200, post_goform({
                        "goformId": "SET_WIFI_PERFORMANCE",
                        "wifi_performance": str(body.get("mode", "0")),
                    }))

                if path == "/api/ussd/send":
                    return self.send_json(200, post_goform({
                        "goformId": "USSD_OPERATE",
                        "ussd_code": body.get("code", ""),
                        "ussd_choice": "1",
                    }))

                if path == "/api/set":
                    goform_id = body.pop("goformId", None)
                    if not goform_id:
                        return self.send_json(400, {"error": "goformId required"})
                    return self.send_json(200, post_goform({"goformId": goform_id, **body}))

        except Exception as e:
            return self.send_json(502, {"error": str(e)})

        return self.send_json(404, {"error": "Not found"})

    def log_message(self, fmt, *args):
        # Keep console quiet unless errors
        pass


def open_browser_later():
    time.sleep(0.8)
    webbrowser.open(f"http://127.0.0.1:{PORT}/")


if __name__ == "__main__":
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"✅ MF935 Manager running at http://127.0.0.1:{PORT}")
    print(f"   Target MiFi: {MIFI_ORIGIN}")
    print("   Close this window to stop the bridge.")
    threading.Thread(target=open_browser_later, daemon=True).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")
