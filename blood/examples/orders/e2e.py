#!/usr/bin/env python3
"""Runs the built orders service against a stand-in platform that signs real RS256 tokens.

    python3 e2e.py ./orders-service postgres://user:password@127.0.0.1:5432/an_empty_database?sslmode=disable

Needs openssl and psql. Exits 1 when a check fails.
"""
import base64, gzip, hashlib, hmac, http.client, http.server, json, os, re, socketserver, subprocess, sys, tempfile, threading, time, urllib.parse
from urllib.parse import parse_qs, urlencode, urlsplit

BINARY, DATABASE = os.path.abspath(sys.argv[1]), sys.argv[2]
MERMAID = os.path.join(os.path.dirname(os.path.abspath(__file__)), "../../../go/ui/assets/files/mermaid.min.js")
PORT, PLATFORM = 18080, 18099
ISSUER, APP = f"http://127.0.0.1:{PLATFORM}", f"http://127.0.0.1:{PORT}"
work = tempfile.TemporaryDirectory()
KEY = os.path.join(work.name, "key.pem")
subprocess.run(["openssl", "genrsa", "-out", KEY, "2048"], check=True, capture_output=True)
FILES = os.path.join(work.name, "files.pem")
subprocess.run(["openssl", "genpkey", "-algorithm", "ed25519", "-out", FILES], check=True, capture_output=True)
b64 = lambda raw: base64.urlsafe_b64encode(raw).rstrip(b"=").decode()
modulus = subprocess.run(["openssl", "rsa", "-in", KEY, "-noout", "-modulus"], check=True, capture_output=True, text=True).stdout.strip().split("=")[1]


def token(claims, typ=None):
    now = int(time.time())
    body = {"iss": ISSUER, "iat": now, "exp": now + 600, "sub": "prn_ada", "type": "USER", "tier": "CLIENT", "clients": ["clt_1:acme"], **claims}
    signed = b64(json.dumps({"alg": "RS256", "kid": "k1", **({"typ": typ} if typ else {})}).encode()) + "." + b64(json.dumps(body).encode())
    return signed + "." + b64(subprocess.run(["openssl", "dgst", "-sha256", "-sign", KEY], input=signed.encode(), check=True, capture_output=True).stdout)


class Device:
    """A field worker's device: an EC key, and a proof for each request."""
    def __init__(self, name):
        self.key = os.path.join(work.name, name)
        subprocess.run(["openssl", "ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", self.key], check=True, capture_output=True)
        point = subprocess.run(["openssl", "ec", "-in", self.key, "-pubout", "-outform", "DER"], check=True, capture_output=True).stdout[-64:]
        self.jwk = {"crv": "P-256", "kty": "EC", "x": b64(point[:32]), "y": b64(point[32:])}
        self.jkt = b64(hashlib.sha256(json.dumps(self.jwk, separators=(",", ":")).encode()).digest())
        self.nonce = ""

    def proof(self, method, path, access, **changed):
        body = {"htm": method, "htu": APP + path, "iat": int(time.time()), "jti": b64(os.urandom(12)), "ath": b64(hashlib.sha256(access.encode()).digest()), "nonce": self.nonce, **changed}
        signed = b64(json.dumps({"typ": "dpop+jwt", "alg": "ES256", "jwk": self.jwk}).encode()) + "." + b64(json.dumps(body).encode())
        der, numbers, at = subprocess.run(["openssl", "dgst", "-sha256", "-sign", self.key], input=signed.encode(), check=True, capture_output=True).stdout, b"", 2
        for _ in range(2):
            size = der[at + 1]
            numbers += der[at + 2:at + 2 + size].lstrip(b"\0").rjust(32, b"\0")
            at += 2 + size
        return signed + "." + b64(numbers)


codes, seen, reports, synced, questions = {}, [], [], [], []
batches = []
vault = {}  # What the platform keeps for the clients: their keys.
config, for_whom = {}, []  # What it keeps besides, by section, property and client, and for whom each write was.
def served(code, id): return {"clientId": id, "identifier": code, "status": "ACTIVE", "enabled": True, "entitledAt": "2026-01-01T00:00:00Z", "revision": 1}
leaving = []
asked_courier, courier_says, courier_tokens = [], [], []  # What the courier was asked, and the statuses it answers first.
clients = {code: served(code, "clt_" + code[:8]) for code in ("acme", "spent", "watched", "agents", "archive", "quiet", "busy")}
twist = {"claims": {}, "break": False, "status": 200}


class Platform(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_): pass

    def answer(self, status, body):
        raw = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        if self.path == "/.well-known/openid-configuration":
            return self.answer(200, {"issuer": ISSUER, "authorization_endpoint": ISSUER + "/authorize", "token_endpoint": ISSUER + "/token",
                                     "jwks_uri": ISSUER + "/keys", "end_session_endpoint": ISSUER + "/end", "code_challenge_methods_supported": ["S256"]})
        if self.path.startswith("/api/config/orders/secrets/data-key/secret?clientId="):
            client = self.path.split("=")[1]
            if twist.get("vault") == "down": return self.answer(500, {})
            return self.answer(200, {"value": vault[client], "clientId": client}) if client in vault else self.answer(404, {"error": "Config_NOT_FOUND"})
        if self.path == "/api/platform-config/orders":
            return self.answer(200, {"items": [{"section": s, "property": p, **({"clientId": c, "clientIdentifier": c} if c else {}), "valueType": kind, "value": value, "updatedAt": "2026-12-28T00:00:00Z"} for (s, p, c), (kind, value) in config.items()]})
        if self.path.startswith("/api/config/orders/"):
            path, _, query = self.path.removeprefix("/api/config/orders/").partition("?clientId=")
            found = config.get((*path.split("/")[:2], query))
            return self.answer(200, {"value": found[1], **({"clientId": query} if query else {})}) if found else self.answer(404, {"error": "Config_NOT_FOUND"})
        if self.path.startswith("/courier/parcels/"):
            asked_courier.append((self.path.removeprefix("/courier/parcels/"), self.headers))
            status = courier_says.pop(0) if courier_says else 200
            if status == 302:
                self.send_response(302); self.send_header("Location", ISSUER + "/courier/parcels/elsewhere"); self.send_header("Content-Length", "0"); self.end_headers()
                return
            return self.answer(status, {"place": "Durban", "more": 1} if status == 200 else {"error": "canary"})
        if self.path == "/keys":
            return self.answer(200, {"keys": [{"kty": "RSA", "kid": "k1", "use": "sig", "alg": "RS256", "n": b64(bytes.fromhex(modulus)), "e": "AQAB"}]})
        if self.path.startswith("/api/applications/orders/client-states"):
            if twist.get("clients") == "down": return self.answer(503, {})
            wanted = self.path.removeprefix("/api/applications/orders/client-states").lstrip("/")
            if not wanted: return self.answer(200, {"items": list(clients.values())})
            found = [c for c in clients.values() if c["clientId"] == wanted]
            return self.answer(200, found[0]) if found else self.answer(404, {"code": "CLIENT_STATE_NOT_FOUND", "error": "not there"})
        self.answer(404, {})

    def do_PUT(self):
        sent = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if not self.path.startswith("/api/config/orders/secrets/data-key?clientId="):
            path, _, query = self.path.removeprefix("/api/config/orders/").partition("?clientId=")
            config[(*path.split("/"), query)] = (sent["valueType"], sent["value"])
            for_whom.append(self.headers["X-On-Behalf-Of"])
            return self.answer(200, {"value": sent["value"], **({"clientId": query} if query else {}), "updatedAt": "2026-12-28T00:00:00Z"})
        assert sent["valueType"] == "SECRET"
        vault[self.path.split("=")[1]] = sent["value"]
        self.answer(200, {"value": "***"})

    def do_DELETE(self):
        path, _, query = self.path.removeprefix("/api/config/orders/").partition("?clientId=")
        for_whom.append(self.headers["X-On-Behalf-Of"])
        self.answer(200, {}) if config.pop((*path.split("/"), query), None) else self.answer(404, {"error": "Config_NOT_FOUND"})

    def do_POST(self):
        if self.path == "/v1/traces":
            sent = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            batches.append((self.headers["X-Collector-Key"], sent["resourceSpans"][0]["resource"]["attributes"], sent["resourceSpans"][0]["scopeSpans"][0]["spans"]))
            return self.answer(503 if len(batches) == 1 else 200, {})
        if self.path == "/api/field-tokens/introspect":
            asked = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            if twist.get("live") == "down": return self.answer(500, {})
            good = self.headers["Authorization"].startswith("Bearer eyJ") and asked["token"].count(".") == 2
            return self.answer(200, {"active": good and twist.get("live", True), "sub": "fwu_1"})
        if self.path == "/api/usage/check":
            asked = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            questions.append(asked)
            if asked["clientCode"] != "spent": return self.answer(200, {"outcome": "ALLOWED"})
            return self.answer(200, {"outcome": "EXCEEDED", "quota": 5, "used": 5, "window": "MONTH", "windowEndsAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + 1000))})
        if self.path.startswith("/api/scheduled-jobs/"):
            reports.append((self.path.removeprefix("/api/scheduled-jobs/instances/"), json.loads(self.rfile.read(int(self.headers["Content-Length"]))), self.headers["Authorization"][:10]))
            return self.answer(500 if len(reports) == 1 else 200, {})
        if "/client-offboardings/" in self.path:
            leaving.append((self.path.split("/client-offboardings/")[1], json.loads(self.rfile.read(int(self.headers["Content-Length"])))))
            return self.answer(200, {"result": twist.get("claim", "ACCEPTED")} if self.path.endswith("/claim") else {"reportedAt": "2027-01-01T00:00:00Z"})
        if self.path.startswith("/api/applications/"):
            synced.append((self.path, json.loads(self.rfile.read(int(self.headers["Content-Length"]))), self.headers["Authorization"][:10]))
            return self.answer(403 if "/docs/" in self.path or twist.get("deny") in self.path.split("/") else 200, {"rules": {"created": 7}} if "/push/" in self.path else {"created": 1, "error": "FORBIDDEN", "message": "no"})
        form = {k: v[0] for k, v in parse_qs(self.rfile.read(int(self.headers["Content-Length"])).decode()).items()}
        if self.path == "/courier/token":
            courier_tokens.append(form)
            return self.answer(200, {"access_token": "eyJ-courier", "expires_in": 600})
        seen.append((form, self.headers.get("Authorization")))
        asked = codes.pop(form.get("code"), None)
        good = asked and b64(hashlib.sha256(form["code_verifier"].encode()).digest()) == asked["code_challenge"] and form["redirect_uri"] == asked["redirect_uri"]
        if twist["status"] != 200: return self.answer(twist["status"], {"error": "server_error"})
        if form.get("grant_type") == "client_credentials":
            return self.answer(200, {"access_token": token({"sub": "prn_orders", "type": twist.get("own", "SERVICE")}), "expires_in": 600})
        if not good: return self.answer(400, {"error": "invalid_grant"})
        t = token({"aud": "app-1", "nonce": asked["nonce"], "roles": ["orders:clerk"], "email": "ada@example.com", "name": "Ada", **twist["claims"]})
        if twist["break"]: t = t[:-10] + ("A" if t[-10] != "A" else "B") + t[-9:]
        self.answer(200, {"id_token": t, "access_token": "never-kept"})


threading.Thread(target=http.server.ThreadingHTTPServer(("127.0.0.1", PLATFORM), Platform).serve_forever, daemon=True).start()


class Browser:
    def __init__(self): self.jar = {}

    def ask(self, method, path, body=None, **headers):
        sent = {k.replace("_", "-"): v for k, v in headers.items()}
        if self.jar and "Authorization" not in sent: sent["Cookie"] = "; ".join(f"{k}={v}" for k, v in self.jar.items())
        if body is not None: sent["Content-Type"], body = "application/json", json.dumps(body)
        c = http.client.HTTPConnection("127.0.0.1", PORT, timeout=15)
        c.request(method, path, body, sent)
        r = c.getresponse()
        text = r.read().decode()
        for line in r.headers.get_all("Set-Cookie") or []:
            name, value = line.split(";")[0].split("=", 1)
            if "Max-Age=0" in line: self.jar.pop(name, None)
            else: self.jar[name] = value
        c.close()
        return r.status, r.headers.get("Location"), text

    def start(self, to="/orders"):
        status, location, _ = self.ask("GET", "/auth/login?" + urlencode({"returnTo": to}))
        assert status == 302, status
        asked = {k: v[0] for k, v in parse_qs(urlsplit(location).query).items()}
        code = b64(os.urandom(12))
        codes[code] = asked
        return "/auth/callback?" + urlencode({"code": code, "state": asked["state"]}), asked


failures = []


class Post(socketserver.StreamRequestHandler):
    """An SMTP server that keeps what it is given."""
    kept = []
    def handle(self):
        say = lambda line: self.wfile.write(line.encode() + b"\r\n")
        got = {"asked": []}
        say("220 e2e")
        while line := self.rfile.readline().decode().rstrip("\r\n"):
            got["asked"].append(line)
            word = line.split(" ")[0]
            if word == "EHLO": say("250-e2e\r\n250 AUTH PLAIN")
            elif word == "AUTH": say("235 yes")
            elif word == "RCPT" and "refused" in line: say("550 nobody is called " + line)
            elif word == "DATA":
                say("354 go on")
                text = b""
                while not text.endswith(b"\r\n.\r\n"): text += self.rfile.readline()
                self.kept.append({"asked": list(got["asked"]), "text": text.decode()})
                say("250 kept")
            elif word == "QUIT": return say("221 bye")
            else: say("250 yes")


def check(what, got, want):
    print(("ok   " if got == want else "FAIL ") + what + ("" if got == want else f": {got!r}, not {want!r}"))
    if got != want: failures.append(what)


# The database and the platform are named as `logres init --framework` names them.
_db = urllib.parse.urlsplit(DATABASE)
env = {**os.environ, "APP_ENV": "local", "HTTP_PORT": str(PORT),
       "DATABASE_INSTANCES_MAIN_URL": "jdbc:postgresql://" + _db.netloc.rpartition("@")[2] + _db.path + ("?" + _db.query if _db.query else ""),
       "DATABASE_INSTANCES_MAIN_USERNAME": urllib.parse.unquote(_db.username), "DATABASE_INSTANCES_MAIN_PASSWORD": urllib.parse.unquote(_db.password or ""),
       "LOGRES_ENABLED": "true", "LOGRES_BASE_URL": ISSUER, "LOGRES_APPLICATION": "orders", "AUTH_ISSUER": ISSUER,
       "COURIER_BASE_URL": ISSUER + "/courier", "COURIER_CLIENT_SECRET": "s3cret-courier",
       "METERING_CHECK_CACHE_TTL": "5m", "METERING_REFUSALS_INTERVAL": "10s",
       "MCP_ENABLED": "true", "AUTH_CLIENT_ID": "app-1", "AUTH_CLIENT_SECRET": "s3cret/+", "AUTH_PUBLIC_BASE_URL": APP, "AUTH_PROXIES": "0", "AUTH_COOKIE_KEYS": "k1:" + b64(os.urandom(32)), "FLOWCATALYST_CLIENT_ID": "svc-1", "LOGRES_CLIENT_SECRET": "own", "LOGRES_RECEIVERS_SIGNING_SECRET": "whsec", "LOGRES_SUBSCRIPTION_TARGET_BASE_URL": APP,
       "HTTP_CORS_ALLOWED_ORIGINS": "https://pages.test", "PUSH_TICKET_KEY": "k9:" + b64(os.urandom(32)), "FILE_SIGNING_KID": "files-1", "FILE_SIGNING_KEY": open(FILES).read(), "MAIL_DRIVER": "platform", "PAGES_MERMAID_FILE": MERMAID, "HTTP_METRICS_ENABLED": "true", "HTTP_METRICS_BEARER_TOKEN": "never-kept-metrics",
       "TRACING_EXPORTER": "otlp", "OTEL_EXPORTER_OTLP_ENDPOINT": ISSUER, "TRACING_OTLP_HEADERS": "X-Collector-Key=never-kept-key", "TRACING_SAMPLE_RATIO": "0"}
log = open(os.path.join(work.name, "log"), "w+")
def ready():
    end = time.monotonic() + 30
    while time.monotonic() < end:
        try:
            if Browser().ask("GET", "/health/ready")[0] == 200: return True
        except OSError: pass
        time.sleep(0.05)
    return False
# A new service learns its clients from the platform. The next start has to do without it.
learning = subprocess.Popen([BINARY], env={**env, "TRACING_EXPORTER": "none"}, cwd=work.name, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
check("a new service is ready when it knows its clients", ready(), True)
learning.terminate()
check("and stops cleanly", learning.wait(20), 0)
twist["own"] = "USER"  # The platform names no service account.
service = subprocess.Popen([BINARY], env=env, cwd=work.name, stdout=log, stderr=log)
try:
    for _ in range(100):
        try:
            if Browser().ask("GET", "/health/ready")[0] == 200: break
        except OSError: time.sleep(0.1)
        if service.poll() is not None: sys.exit("the service stopped: " + open(log.name).read())
    same = {"Sec_Fetch_Site": "same-origin"}
    ada = Browser()
    check("a page without a session goes to the sign-in", ada.ask("GET", "/orders", Sec_Fetch_Mode="navigate")[:2], (302, "/auth/login?returnTo=%2Forders"))
    back, asked = ada.start()
    check("the sign-in completes and returns", ada.ask("GET", back)[:2], (302, "/orders"))
    form, basic = seen[-1]
    check("the secret goes in the header, form-encoded", basic, "Basic " + base64.b64encode(b"app-1:s3cret%2F%2B").decode())
    session = json.loads(ada.ask("GET", "/auth/session")[2])
    check("the session is hers", (session["authenticated"], session["principal"]["id"], session["client"], session["permissions"]), (True, "prn_ada", "acme", ["orders:sales:order:cancel", "orders:sales:order:place", "orders:sales:order:read"]))
    status, _, text = ada.ask("POST", "/orders", {"customer": "Ada", "quantity": 2}, **same)
    check("she places an order", status, 201)
    order = json.loads(text)["id"]
    check("another site cannot", ada.ask("POST", "/orders", {"customer": "Eve", "quantity": 2}, Sec_Fetch_Site="cross-site")[0], 403)
    check("the order is listed", [o["id"] for o in json.loads(ada.ask("GET", "/orders?limit=5")[2])["items"]], [order])
    check("a bad parameter is refused", json.loads(ada.ask("GET", "/orders?limit=many")[2])["details"], {"limit": "INVALID: must be an integer"})
    check("every bad field is named", json.loads(ada.ask("POST", "/orders", {"customer": " "}, **same)[2])["details"],
          {"customer": "NOT_BLANK: must not be blank", "quantity": "OUT_OF_RANGE: must be between 1 and 1000"})
    check("the callback works once", json.loads(ada.ask("GET", back)[2])["error"], "LOGIN_NOT_STARTED_HERE")
    copied = dict(ada.jar)
    again, _ = ada.start()
    ada.ask("GET", again)
    old = Browser(); old.jar = copied
    check("signing in again ends the session before it", old.ask("GET", "/orders")[0], 401)
    copied = dict(ada.jar)
    out = json.loads(ada.ask("POST", "/auth/logout", **same)[2])
    check("signing out names the platform's page", out, {"loggedOut": True, "endSessionUrl": ISSUER + "/end?client_id=app-1"})
    old.jar = copied
    check("signing out revokes a copied cookie", old.ask("GET", "/orders")[0], 401)

    for what, change, want in [
        ("another nonce", {"claims": {"nonce": "x"}}, ("INVALID_ID_TOKEN", {"reason": "nonce"})),
        ("another audience", {"claims": {"aud": "app-2"}}, ("INVALID_ID_TOKEN", {"reason": "aud"})),
        ("an access token", {"claims": {"token_use": "api"}}, ("INVALID_ID_TOKEN", {"reason": "token_use"})),
        ("a broken signature", {"break": True}, ("INVALID_ID_TOKEN", {"reason": "signature"})),
        ("a platform that fails", {"status": 500}, ("PLATFORM_UNAVAILABLE", None)),
    ]:
        twist.update({"claims": {}, "break": False, "status": 200, **change})
        eve = Browser()
        answer = json.loads(eve.ask("GET", eve.start()[0])[2])
        check("refused: " + what, (answer["error"], answer.get("details")), want)
        check("  and no session", "fw_session" in eve.jar, False)
    twist.update({"claims": {}, "break": False, "status": 200})
    eve = Browser()
    path, asked = eve.start()
    codes[path.split("code=")[1].split("&")[0]] = {**asked, "code_challenge": "x"}
    check("refused: another verifier", json.loads(eve.ask("GET", path)[2])["details"], {"error": "invalid_grant"})

    bearer = "Bearer " + token({"aud": ISSUER, "token_use": "api", "scope": "orders:sales:order:read"})
    check("a bearer token still reads", Browser().ask("GET", "/orders", Authorization=bearer)[0], 200)
    check("and may not write", Browser().ask("POST", "/orders", {"customer": "A", "quantity": 1}, Authorization=bearer)[0], 403)

    def raw(method, path, body=None, **headers):
        c = http.client.HTTPConnection("127.0.0.1", PORT, timeout=15)
        c.request(method, path, body, {k.replace("_", "-"): v for k, v in headers.items()})
        r = c.getresponse()
        body = r.read()
        r.size = len(body)
        r.text = (gzip.decompress(body) if r.headers["Content-Encoding"] == "gzip" else body).decode()
        c.close()
        return r

    pre = raw("OPTIONS", "/orders", Origin="https://pages.test", Access_Control_Request_Method="POST")
    check("a preflight from an allowed origin", (pre.status, pre.headers["Access-Control-Allow-Origin"], pre.headers["Access-Control-Max-Age"]), (204, "https://pages.test", "600"))
    check("no credentials for it", pre.headers["Access-Control-Allow-Credentials"], None)
    check("nothing for another origin", raw("OPTIONS", "/orders", Origin="https://evil.test", Access_Control_Request_Method="POST").headers["Access-Control-Allow-Origin"], None)
    placer = "Bearer " + token({"aud": ISSUER, "token_use": "api", "scope": "orders:sales:order:*", "clients": ["clt_9:busy"]})
    from concurrent.futures import ThreadPoolExecutor
    other = "Bearer " + token({"aud": ISSUER, "token_use": "api", "scope": "orders:sales:order:*", "clients": ["clt_8:quiet"]})
    def place(key, quantity=1, auth=other):
        return raw("POST", "/orders", json.dumps({"customer": "Once", "quantity": quantity}), Authorization=auth, Idempotency_Key=key, Content_Type="application/json")
    with ThreadPoolExecutor(8) as pool:
        got = list(pool.map(lambda _: place("k-1"), range(8)))
    check("eight copies of one order are answered alike", ([g.status for g in got], len({g.text for g in got})), ([201] * 8, 1))
    check("one of them placed it", [g.headers["Idempotency-Replayed"] for g in got].count(None), 1)
    mine = json.loads(raw("GET", "/orders", Authorization=other).text)["items"]
    check("and there is one order", len([o for o in mine if o["customer"] == "Once"]), 1)
    again = place("k-1", quantity=2)
    check("the key cannot be used for another order", (again.status, json.loads(again.text)["error"]), (422, "IDEMPOTENCY_KEY_REUSED"))
    check("a refused order frees its key", (place("k-2", quantity=0).status, place("k-2").status), (400, 201))
    placed = json.loads(place("k-3").text)["id"]
    kept = json.loads(place("k-4").text)["id"]
    def deliver(job, order, secret="whsec", kind="warehouse:shipping:parcel:sent", path="/fc/dispatch", data=None, **more):
        body = json.dumps({"id": job, "type": kind, "attemptNumber": 1, "correlationId": "corr-9", "clientId": "clt_8", "clientCode": "quiet", "data": data or {"orderId": order}})
        at = str(int(time.time()))
        mark = hmac.new(secret.encode(), (at + body).encode(), "sha256").hexdigest()
        return raw("POST", path, body, X_Dispatch_Job_Id=job, X_Event_Type=kind, X_Logres_Client="clt_8:quiet", X_Logres_Signature=mark, X_Logres_Timestamp=at, **more)
    def order_of(id): return json.loads(raw("GET", "/orders/" + id, Authorization=other).text)
    check("a forged delivery is refused", (deliver("dj_1", placed, secret="guess").status, order_of(placed)["status"]), (401, "PLACED"))
    check("the service is ready without the platform", (raw("GET", "/health/ready").status, json.loads(raw("GET", "/health/ready").text)["checks"]["flowcatalyst"]["status"]), (200, "DOWN"))
    check("nothing runs without a service account", (deliver("dj_1", placed).status, order_of(placed)["status"]), (503, "PLACED"))
    twist["own"] = "SERVICE"
    with ThreadPoolExecutor(4) as pool:
        got = list(pool.map(lambda _: deliver("dj_1", placed), range(4)))
    check("a job delivered four times is acknowledged each time", [(g.status, g.text) for g in got], [(200, '{"ack":true}')] * 4)
    check("and ships the order once", (order_of(placed)["status"], order_of(placed)["version"]), ("SHIPPED", 2))
    gone = deliver("dj_2", "ord_gone")
    check("an order that is not there is rejected for good", (gone.status, gone.headers["FlowCatalyst-Outcome"], json.loads(gone.text)["message"]), (422, "reject", "There is no such order."))
    check("so is an event nobody handles", deliver("dj_3", kept, kind="warehouse:shipping:parcel:lost").status, 422)
    raw("POST", f"/orders/{kept}/cancel", json.dumps({"reason": "x"}), Authorization=other, Content_Type="application/json")
    check("a cancelled order is not shipped", (deliver("dj_4", kept).status, order_of(kept)["status"]), (422, "CANCELLED"))
    def ask(event, data, state="picking", stored=None, new=False, secret="whsec", code="orders:sales:delivery"):
        body = json.dumps({"protocolVersion": 1, "processCode": code, "processVersion": 1, "instance": {"id": "pmi_1", "clientId": "clt_8", "isNew": new, "state": state, "keys": {"order_id": kept}, "flags": [], "data": stored},
                           "trigger": {"kind": "EVENT", "eventId": "evt_1", "eventType": event, "occurredAt": "2026-10-09T12:00:00Z", "data": data}})
        at = str(int(time.time()))
        got = raw("POST", f"/fc/process/{code}/decide", body, X_Logres_Signature=hmac.new(secret.encode(), (at + body).encode(), "sha256").hexdigest(), X_Logres_Timestamp=at)
        return got.status, json.loads(got.text)
    begun = ask("orders:sales:order:placed", {"orderId": kept, "customer": "x", "quantity": 3}, new=True)
    check("an order starts the platform's process", begun, (200, {"outcome": "TRANSITION", "nextState": "picking", "data": {"orderId": kept, "quantity": 3, "carrier": ""}, "attributes": {"order": kept},
          "dispatchJobs": [{"code": "warehouse:pick-order", "messageGroup": kept, "payload": {"orderId": kept, "quantity": 3}}]}))
    ended = ask("warehouse:shipping:parcel:sent", {"orderId": kept, "carrier": "Fast"}, state="overdue", stored=begun[1]["data"])
    check("a parcel ends it, late too", (ended[1]["nextState"], ended[1]["data"]["carrier"]), ("sent", "Fast"))
    check("nothing comes of an event that this state does not take", ask("warehouse:shipping:parcel:sent", {}, state="sent"), (200, {"outcome": "NO_OP"}))
    check("a forged question, another manager, and data of the wrong shape", [ask("x", {}, secret="guess")[0], ask("x", {}, code="orders:sales:other")[0], ask("orders:sales:order:placed", {}, new=True)[0]], [401, 404, 400])
    def fire(instance, code="orders-summary", secret="whsec", **more):
        body = json.dumps({"jobId": "sj_1", "jobCode": code, "instanceId": instance, "firedAt": "2026-10-09T12:00:00Z", "triggerKind": "MANUAL", "tracksCompletion": True})
        at = str(int(time.time()))
        return raw("POST", "/fc/scheduled-jobs", body, X_Logres_Signature=hmac.new(secret.encode(), (at + body).encode(), "sha256").hexdigest(), X_Logres_Timestamp=at, **more)
    check("a forged firing and an unknown job are refused", (fire("i0", secret="guess").status, fire("i0", code="other").status), (401, 404))
    check("a firing is answered before it runs", (fire("i1", traceparent=f"00-{'b' * 32}-00f067aa0ba902b7-01").status, len(reports)), (202, 0))
    for _ in range(60):
        if len(reports) == 2: break
        time.sleep(0.1)
    check("its end is reported, again when the platform failed", [(r[0], r[1]["status"], r[2]) for r in reports], [("i1/complete", "SUCCESS", "Bearer eyJ")] * 2)
    check("with the job's own result", (reports[-1][1]["result"]["SHIPPED"], reports[-1][1]["result"]["CANCELLED"] > 0), (1, True))
    lost_mail = {"messageId": "m1", "type": "orders:sales:order:confirmation", "reference": "order:ord_lost", "clientCode": "quiet", "recipient": "lost@example.com", "permanent": True}
    check("a mail that bounced is heard of", deliver("dj_m1", "", kind="platform:mail:delivery:bounced", path="/fc/dispatch/mail-outcomes", data=lost_mail).text, '{"ack":true}')
    phone, thief = Device("phone.pem"), Device("thief.pem")
    def worker(typ="logres-field+jwt", **claims):
        return token({"aud": "orders", "token_use": "field", "sub": "fwu_1", "worker_code": "W1", "name": "Finn", "client_id": "clt_8", "client_identifier": "quiet",
                      "device_id": "fwd_1", "device_mode": "PERSONAL", "amr": ["pin"], "sid": "fws_1", "cnf": {"jkt": phone.jkt}, **claims}, typ)
    finn = worker()
    def field(method, path, access=finn, body=None, proof=None, device=phone):
        extra = {} if proof == "" else {"DPoP": proof or device.proof(method, path.split("?")[0], access)}
        if body: extra["Content_Type"] = "application/json"
        r = raw(method, path, json.dumps(body) if body else None, Authorization="DPoP " + access, **extra)
        r.said = (r.status, json.loads(r.text).get("error"), r.headers["WWW-Authenticate"])
        return r
    first = field("GET", "/orders")
    check("a field worker needs a nonce first", first.said, (401, "USE_DPOP_NONCE", 'DPoP error="use_dpop_nonce"'))
    phone.nonce = thief.nonce = first.headers["DPoP-Nonce"]
    got = field("GET", "/orders?limit=5")
    check("and then reads the orders of the client", (got.status, len(json.loads(got.text)["items"]) > 0, len(got.headers.get_all("DPoP-Nonce"))), (200, True, 1))
    used = phone.proof("GET", "/orders", finn)
    check("a proof is good once", (field("GET", "/orders", proof=used).status, field("GET", "/orders", proof=used).said), (200, (401, "UNAUTHENTICATED", 'DPoP error="invalid_token"')))
    refused = {
        "no proof": field("GET", "/orders", proof=""),
        "another device's proof": field("GET", "/orders", device=thief),
        "a proof for another method": field("GET", "/orders", proof=phone.proof("POST", "/orders", finn)),
        "a proof for another path": field("GET", "/orders", proof=phone.proof("GET", "/health/ready", finn)),
        "a proof for another token": field("GET", "/orders", proof=phone.proof("GET", "/orders", finn + "x")),
        "a proof two days old": field("GET", "/orders", proof=phone.proof("GET", "/orders", finn, iat=int(time.time()) - 172800)),
        "an API token as a field token": field("GET", "/orders", access=token({"aud": "orders", "token_use": "api"})),
        "a token for another application": field("GET", "/orders", access=worker(aud="other")),
        "a token that ended": field("GET", "/orders", access=worker(exp=int(time.time()) - 120)),
    }
    for what, r in refused.items(): check("refused: " + what, (r.said[:2], bool(r.headers["DPoP-Nonce"])), ((401, "UNAUTHENTICATED"), True))
    check("refused: a field token as a bearer token", raw("GET", "/orders", Authorization="Bearer " + finn).status, 401)
    check("a temporary PIN must be changed first", field("GET", "/orders", access=worker(pcr=True)).said[:2], (403, "PIN_CHANGE_REQUIRED"))
    shared, unknown = worker(device_mode="SHARED"), worker(device_mode="UNENROLLED")
    check("each device mode has its own permissions", [field("GET", "/orders", access=a).status for a in (shared, unknown)] + [field("POST", f"/orders/{kept}/cancel", access=shared, body={"reason": "x"}).status], [200, 403, 403])
    lost = json.loads(place("k-5").text)["id"]
    def cancel(access=finn): return field("POST", f"/orders/{lost}/cancel", access=access, body={"reason": "lost"})
    twist["live"] = False
    check("a revoked device cannot cancel", (cancel().said[:2], order_of(lost)["status"]), ((401, "UNAUTHENTICATED"), "PLACED"))
    twist["live"] = "down"
    check("nor can one when the platform cannot be asked", (cancel().status, order_of(lost)["status"]), (503, "PLACED"))
    twist["live"] = True
    check("a live one can, and a supervisor in the worker's place", cancel(worker(act={"sub": "fwu_boss", "typ": "field_worker", "name": "Bo"})).status, 200)
    def sync(*more, **changed):
        r = subprocess.run([BINARY, "sync", *more], env={**env, **changed}, cwd=work.name, capture_output=True, text=True, timeout=30)
        return r.returncode, r.stderr
    def rows(what): return subprocess.run(["psql", DATABASE, "-qtAc", what], capture_output=True, text=True, check=True).stdout.strip()
    pushed = json.loads(rows(f"SELECT payload FROM outbox_messages WHERE type = 'PUSH' AND message_group = 'orders:order:{placed}'"))
    check("a shipped order is pushed to its topic, once", (pushed["type"], pushed["data"], pushed["clientCode"]), ("order.updated", {"orderId": placed, "version": 2}, "quiet"))
    def with_mail(address, port=PORT):
        c = http.client.HTTPConnection("127.0.0.1", port, timeout=15)
        c.request("POST", "/orders", json.dumps({"customer": "Zoë", "quantity": 3, "email": address}), {"Authorization": other, "Content-Type": "application/json"})
        answer = c.getresponse()
        return answer.status, json.loads(answer.read())
    def phone(who, path, number=None, method="PUT"):
        r = raw("GET" if number is None else method, path, None if number is None else json.dumps({"phone": number}), Authorization=who, Content_Type="application/json")
        return r.status, r.text
    reader = "Bearer " + token({"aud": ISSUER, "token_use": "api", "scope": "orders:sales:contact:read", "clients": ["clt_9:quiet"]})
    at = "/orders/" + placed + "/phone"
    twist["vault"] = "down"
    check("without the key's store no number is stored", (phone(other, at, "+27 82 555 0101")[0], rows(f"SELECT phone_sealed IS NULL FROM orders WHERE id = '{placed}'")), (503, "t"))
    twist["vault"] = "up"
    check("a wrong number is refused, without repeating it", (lambda r: (r[0], "zero-eight" in r[1]))(phone(other, at, "zero-eight")), (400, False))
    check("the first number makes the client's key", (phone(other, at, "+27 82 555 0101")[0], list(vault)), (204, ["quiet"]))
    dump = subprocess.run(["pg_dump", "--inserts", DATABASE], capture_output=True, text=True).stdout or rows("SELECT string_agg(t::text, ' ') FROM orders t") + rows("SELECT string_agg(t::text, ' ') FROM outbox_messages t")
    check("the database has only a sealed text", ("fwp1." + vault["quiet"].split(":")[0] + "." in dump, "555" + " 0101" in dump, vault["quiet"].split(":")[1] in dump), (True, False, False))
    check("only who may reads the number", (phone(other, at)[0], json.loads(phone(reader, at)[1])), (403, {"phone": "+27 82 555 0101", "erased": False}))
    check("and finds the order by it", (json.loads(phone(reader, "/orders/find-by-phone", "+27825550101", "POST")[1]), json.loads(phone(reader, "/orders/find-by-phone", "+27825550102", "POST")[1])), ({"ids": [placed]}, {"ids": []}))
    status, answer = with_mail("zoe@example.com")
    mail = json.loads(rows("SELECT payload FROM outbox_messages WHERE type = 'MAIL'"))
    check("an order with an address writes its mail, once", (status, mail["type"], mail["to"], mail["clientCode"]), (201, "orders:sales:order:confirmation", [{"address": "zoe@example.com"}], "quiet"))
    check("a bad address is the caller's mistake", (with_mail("zoe")[0], rows("SELECT count(*) FROM outbox_messages WHERE type = 'MAIL'")), (400, "1"))
    post = socketserver.ThreadingTCPServer(("127.0.0.1", 0), Post)
    threading.Thread(target=post.serve_forever, daemon=True).start()
    smtp = {"MAIL_DRIVER": "smtp", "MAIL_SMTP_HOST": "127.0.0.1", "MAIL_SMTP_PORT": str(post.server_address[1]), "MAIL_SMTP_FROM": "Orders <noreply@orders.example>",
            "MAIL_SMTP_USERNAME": "u", "MAIL_SMTP_PASSWORD": "s3cret-mail", "MAIL_SMTP_TLS": "none", "HTTP_PORT": str(PORT + 1), "LOGRES_SYNC_ON_BOOT": "true"}
    direct = subprocess.Popen([BINARY], env={**env, **smtp}, cwd=work.name, stdout=log, stderr=log)
    sent_before = len(synced)
    try:
        for _ in range(100):
            try:
                with_mail("", PORT + 1)
                break
            except OSError: time.sleep(0.1)
        status, _ = with_mail("zoe@example.com", PORT + 1)
        check("it sent the definitions first, and serves although the platform refused some", (len(synced) - sent_before, status), (11, 201))
        got = Post.kept[0]
        check("the service sends its mail itself over SMTP", (status, got["asked"][1:]), (201, ["AUTH PLAIN " + base64.b64encode(b"\0u\0s3cret-mail").decode(), "MAIL FROM:<noreply@orders.example>", "RCPT TO:<zoe@example.com>", "DATA"]))
        check("with its headers", ("To: <zoe@example.com>\r\n" in got["text"], "MIME-Version: 1.0\r\n" in got["text"]), (True, True))
        check("and writes no row for it", rows("SELECT count(*) FROM outbox_messages WHERE type = 'MAIL'"), "1")
        check("an order stands when its mail is refused", (with_mail("refused@example.com", PORT + 1)[0], len(Post.kept)), (201, 1))
    finally:
        direct.terminate()
        del synced[sent_before:]
        check("that service stops cleanly too", direct.wait(20), 0)
    odd = subprocess.run([BINARY], env={**env, **smtp, "APP_ENV": "production", "MAIL_SMTP_FROM": ""}, cwd=work.name, capture_output=True, text=True, timeout=20)
    check("it does not start with a bad mail setting, and names each", (odd.returncode != 0, "mail.smtp.from" in odd.stderr, "mail.smtp.tls" in odd.stderr), (True, True, True))
    def ticket(topics, auth=other): return raw("POST", "/api/push/ticket", json.dumps({"topics": topics}), Authorization=auth, Content_Type="application/json")
    got = ticket(["orders:order:" + placed])
    head, claims = [json.loads(base64.urlsafe_b64decode(p + "==")) for p in json.loads(got.text)["ticket"].split(".")[:2]]
    check("who may read orders gets a ticket for one", (got.status, got.headers["Cache-Control"], head["kid"], claims["iss"], claims["client"], claims["topics"], claims["exp"] - claims["iat"]),
          (200, "no-store", "k9", "orders", "quiet", ["orders:order:" + placed], 120))
    def said_no(r): return r.status, json.loads(r.text)["error"]
    nobody = "Bearer " + token({"aud": ISSUER, "token_use": "api", "scope": "other:x:y"})
    check("who may not does not", said_no(ticket(["orders:order:" + placed], nobody)), (403, "TOPIC_FORBIDDEN"))
    check("one topic too many refuses all", said_no(ticket(["orders:order:1", "orders:secret"])), (403, "TOPIC_FORBIDDEN"))
    check("a pattern is no topic", said_no(ticket(["orders:order:{id}"])), (400, "VALIDATION"))
    check("nor is nothing", said_no(ticket([])), (400, "VALIDATION"))
    check("nor a body that is not JSON", said_no(raw("POST", "/api/push/ticket", "{", Authorization=other, Content_Type="application/json")), (400, "VALIDATION"))
    page = Browser()
    page.ask("GET", page.start()[0])
    check("a page of this site gets one with its session", page.ask("POST", "/api/push/ticket", {"topics": ["orders:order:1"]}, **same)[0], 200)
    check("another site does not", page.ask("POST", "/api/push/ticket", {"topics": ["orders:order:1"]}, Sec_Fetch_Site="cross-site")[0], 403)
    check("a ticket needs a caller", raw("POST", "/api/push/ticket", "{}", Content_Type="application/json").status, 401)
    check("the body has a limit", ticket(["orders:" + "x" * 66000]).status, 413)
    code, said = sync("--dry-run")
    check("a dry run sends nothing", (code, synced, "SUBSCRIPTIONS would send 3: parcel-sent, mail-outcomes, client-lifecycle" in said), (0, [], True))
    code, said = sync()
    check("sync sends each kind once", (code, [s[0].split("/")[4] for s in synced]), (0, ["roles", "event-types", "mail-types", "connections", "subscriptions", "processes", "scheduled-jobs", "push", "meters", "process-scenarios", "resources"]))
    check("the roles with what they may do", {r["name"]: r["permissions"] for r in synced[0][1]["roles"]}, {"clerk": ["orders:sales:order:read", "orders:sales:order:place", "orders:sales:order:cancel"], "viewer": ["orders:sales:order:read"], "support": ["orders:sales:order:read", "orders:sales:contact:read", "orders:admin:colours:edit"] + ["orders:admin:workflows:" + a for a in ("view", "inspect-payload", "retry", "cancel", "signal")] + ["orders:admin:flags:" + a for a in ("view", "manage-client", "manage")] + ["orders:admin:%s:%s" % (s, a) for s, all in (("partitions", ("view", "manage")), ("platform-config", ("view", "manage", "reveal", "all-clients")), ("clients", ("view", "manage"))) for a in all], "agent": ["orders:admin:mcp:call", "orders:sales:order:read", "orders:sales:order:place"]})
    check("so agents can get tokens", "so no agent gets a token" in said, False)
    check("and the address that agents get tokens for", synced[10][:2], ("/api/applications/orders/resources/sync", {"resources": [{"uri": APP + "/mcp", "name": "orders tools"}]}))
    check("the workflow's diagram too", (lambda p: (p["code"], p["diagramType"], p["body"].splitlines()[1]))(synced[5][1]["processes"][0]), ("orders:workflow:chase-parcel", "mermaid", "    [*] --> s_await_parcel"))
    check("and the process manager's, with the scenario it is the default of", (lambda p, s: (p["code"], p["tags"], s["defaultManagerCode"], s["allowedDispatchCodes"]))(synced[5][1]["processes"][1], synced[9][1]["scenarios"][0]),
          ("orders:sales:delivery", ["process-manager", "scenario:orders:sales:order-to-door"], "orders:sales:delivery", ["warehouse:pick-order", "warehouse:put-back"]))
    check("and says what came of the rules", "PUSH sent=4 created=7" in said, True)
    check("the meters", synced[8][1]["meters"], [{"code": "orders:sales:order:placed", "name": "Orders placed", "description": "One for each order, also when it is cancelled later.", "unit": "count"}])
    check("with the topic rules and the public key only", (synced[7][1]["rules"], synced[7][1]["keys"]["keys"][0]["kid"], "d" in synced[7][1]["keys"]["keys"][0]), ([{"pattern": "orders:long-run:{principal}:{run}", "requires": [], "public": False}] + [{"pattern": p, "requires": ["orders:sales:order:read"], "public": False} for p in ("orders:order:{id}", "orders:desk", "orders:workflow:{run}")], "k9", False))
    check("with this service as the target", (synced[4][1]["subscriptions"][0]["target"], synced[6][1]["jobs"][0]["targetUrl"]), (APP + "/fc/dispatch", APP + "/fc/scheduled-jobs"))
    check("the mail types with them", synced[2][1]["mailTypes"], [{"code": "orders:sales:order:confirmation", "name": "Order confirmation", "description": "Says that an order was placed.", "repeatWindowSeconds": 600}, {"code": "orders:sales:order:receipt", "name": "Receipt", "description": "Has a link to the receipt of an order.", "repeatWindowSeconds": 600}])
    synced.clear()
    twist["deny"] = "event-types"
    code, said = sync()
    check("a kind that is refused fails the sync, after the others", (code, len(synced), "EVENT_TYPES FAILED 403 FORBIDDEN no" in said), (1, 11, True))
    check("a service cannot hold the streams itself", (lambda r: (r[0], "push gateway" in r[1]))(sync(PUSH_DRIVER="postgres")), (1, True))
    check("a path without an address is refused", sync(LOGRES_SUBSCRIPTION_TARGET_BASE_URL="")[0], 1)

    # A photo goes from the client to the store by a signed link, and comes back by another.
    def photo(size, kind="image/png", bearer=other, order=placed): return raw("POST", f"/orders/{order}/photo", json.dumps({"contentType": kind, "size": size}), Authorization=bearer, Content_Type="application/json")
    def follow(url, method="GET", body=None, **headers): return raw(method, url[len(APP):], body, **headers)
    picture = os.urandom(3 << 20)
    check("no link for a file that is too large or no picture", sorted(json.loads(photo(10485761, "text/html").text)["details"]), ["contentType", "size"])
    check("nor for another client's order", photo(1, order=order).status, 404)
    # An operator changes two flags for one client, while the service runs.
    watched = "Bearer " + token({"aud": ISSUER, "token_use": "api", "scope": "orders:sales:order:*", "clients": ["clt_6:watched"]})
    def seen(): return raw("POST", "/orders", json.dumps({"customer": "Seen", "quantity": 1}), Authorization=watched, Content_Type="application/json")
    hers = json.loads(seen().text)["id"]
    hers_is = rows(f"SELECT client_id FROM orders WHERE id = '{hers}'")
    check("a flag is what the code says", photo(1, bearer=watched, order=hers).status, 201)
    check("the flags are declared, the framework's own too", rows("SELECT string_agg(flag_key || ' ' || governance, ', ' ORDER BY flag_key) FROM fw_feature_flags"), "orders.parcel-photos CLIENT_MANAGED, tracing-capture OPERATORS_ONLY")
    def flags(method="GET", path="", body=None, bearer=None):
        r = raw(method, "/api/admin/flags" + path, None if body is None else json.dumps(body), Authorization=bearer, Content_Type="application/json")
        return r.status, json.loads(r.text) if r.text else None
    def may(*actions, **claims): return "Bearer " + token({"aud": ISSUER, "token_use": "api", "sub": "prn_flags", "scope": " ".join("orders:admin:flags:" + a for a in actions), "clients": ["clt_6:watched"], **claims})
    chief, boss = may("view", "manage-client"), may("view", "manage-client", "manage", tier="ANCHOR", clients=["clt_9:busy"])
    PHOTOS, CAPTURE = "/orders.parcel-photos", "/tracing-capture"
    HERS = f"{PHOTOS}/clients/{hers_is}"
    listed = [[f["key"] for f in flags(bearer=x)[1]["items"]] for x in (chief, boss)]
    check("a client's administrator sees the flags that are theirs to change", listed, [["orders.parcel-photos"], ["orders.parcel-photos", "tracing-capture"]])
    check("and no others by name", (flags(path=CAPTURE, bearer=chief)[0], flags(path="/none", bearer=boss)[1]["error"]), (404, "FLAG_NOT_FOUND"))
    code, flag = flags("PUT", HERS, {"value": False, "setValue": True}, chief)
    check("they switch one off for their client", (code, flag["clientOverrides"], flag["codeDefault"], flag["version"], "rules" in flag), (200, [{"clientId": hers_is, "locked": False, "value": False}], True, 1, False))
    r = photo(1, bearer=watched, order=hers)
    check("which holds at once, and for no other client", (r.status, json.loads(r.text)["error"], photo(1).status), (409, "PHOTOS_OFF", 201))
    def said(answer): return answer[0], answer[1].get("error")
    check("but not for another client, an operators' flag, a lock, or everybody", [said(flags(*x, chief)) for x in (("PUT", PHOTOS + "/clients/clt_8", {"value": False, "setValue": True}), ("PUT", f"{CAPTURE}/clients/{hers_is}", {"value": True, "setValue": True}), ("PUT", HERS, {"locked": False}), ("PATCH", PHOTOS, {"killed": True}))],
          [(403, "CLIENT_FORBIDDEN"), (403, "FLAG_OPERATORS_ONLY"), (403, "FLAG_OPERATORS_ONLY"), (403, "FORBIDDEN")])
    check("the operators' permission is not enough without being one", said(flags("PATCH", PHOTOS, {"killed": True}, may("manage"))), (403, "FLAG_OPERATORS_ONLY"))
    check("a lock leaves the value, and holds", (flags("PUT", HERS, {"locked": True}, boss)[1]["clientOverrides"], said(flags("PUT", HERS, {"value": True, "setValue": True}, chief)), said(flags("DELETE", HERS, None, chief))),
          ([{"clientId": hers_is, "locked": True, "value": False}], (403, "FLAG_LOCKED"), (403, "FLAG_LOCKED")))
    rule = {"id": "some", "clauses": [{"attribute": "client", "op": "neq", "values": ["clt_1"]}], "rollout": {"percent": 100}, "value": False}
    check("what a flag cannot be is refused", [said(flags("PATCH", PHOTOS, x, boss)) for x in ({"setDefault": True, "defaultOverride": "yes"}, {"setDefault": True}, {"defaultOverride": 7}, {"setRules": True, "rules": [{**rule, "rollout": {"percent": 101}}]}, {"setRules": True, "rules": [{**rule, "clauses": [{"attribute": "x", "op": "eq", "values": ["1"]}]}]})], [(400, "VALIDATION")] * 5)
    check("a rule for everybody", (flags("PATCH", PHOTOS, {"setRules": True, "rules": [rule]}, boss)[1]["rules"], photo(1).status), ([rule], 409))
    check("an operator asks why", flags("POST", PHOTOS + "/simulate", {"client": "clt_2"}, boss)[1], {"key": "orders.parcel-photos", "value": False, "reason": "GLOBAL_RULE", "ruleId": "some"})
    check("the rule goes, and the kill switch and the default are kept apart", (flags("PATCH", PHOTOS, {"setRules": True, "killed": True, "setDefault": True, "defaultOverride": False}, boss)[1]["defaultOverride"], flags("POST", PHOTOS + "/simulate", {"client": "clt_2"}, boss)[1]["reason"]), (False, "KILLED"))
    check("and all of it is undone", (lambda f: [f.get(k) for k in ("killed", "defaultOverride", "rules")])(flags("PATCH", PHOTOS, {"killed": False, "clearDefault": True}, boss)[1]), [False, None, None])
    check("a flag of the code stays", said(flags("DELETE", PHOTOS, None, boss)), (400, "VALIDATION"))
    rows("INSERT INTO fw_feature_flags (flag_key, value_type, code_default, in_code, salt) VALUES ('orders.old', 'BOOL', 'false', FALSE, 'x')")
    check("one that it no longer has goes", (flags("DELETE", "/orders.old", None, boss), flags(path="/orders.old", bearer=boss)[0]), ((204, None), 404))
    check("an operator watches a client", flags("PUT", f"{CAPTURE}/clients/{hers_is}", {"value": True, "setValue": True}, boss)[0], 200)
    check("a client's own value goes again", [len(flags(m, PHOTOS + "/clients/clt_gone", b, boss)[1]["clientOverrides"]) for m, b in (("PUT", {"value": False, "setValue": True}), ("DELETE", None))], [2, 1])
    # What another service on the database changes is heard: without the notice it would hold after 30 seconds.
    changed_at = time.monotonic()
    rows(f"DELETE FROM fw_feature_flag_overrides WHERE flag_key = 'orders.parcel-photos'; UPDATE fw_feature_flag_revisions SET revision = revision + 1; SELECT pg_notify('fw_flags_changed', '')")
    for _ in range(100):
        if photo(1, bearer=watched, order=hers).status == 201: break
        time.sleep(0.1)
    check("a change by another service is heard", (photo(1, bearer=watched, order=hers).status, time.monotonic() - changed_at < 5), (201, True))
    rows("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query LIKE 'LISTEN%' AND pid <> pg_backend_pid()")
    def in_log(text): return text in open(log.name).read()
    for _ in range(100):
        if in_log("flags are announced again"): break
        time.sleep(0.1)
    check("a listener that lost its connection says so, and comes back", (in_log("changes of the feature flags are not announced"), in_log("flags are announced again")), (True, True))
    told = [json.loads(x) for x in rows("SELECT payload FROM outbox_messages WHERE type = 'AUDIT_LOG' AND payload::jsonb->>'entityType' = 'FeatureFlag' ORDER BY id").splitlines()]
    check("every change has its audit row", (told[0]["operation"], told[0]["entityId"], told[0]["principalId"], told[0]["applicationCode"], json.loads(told[0]["operationData"]), {t["operation"] for t in told}),
          ("SetFeatureFlagClientOverride", "orders.parcel-photos", "prn_flags", "orders", {"clientId": hers_is, "value": False}, {"SetFeatureFlagClientOverride", "DeleteFeatureFlagClientOverride", "UpdateFeatureFlag", "DeleteFeatureFlag"}))
    check("the log says who changed what", "flag orders.parcel-photos: setAdminFlagClientOverride for " + hers_is + " by prn_flags" in open(log.name).read(), True)
    captured = seen().headers["traceparent"].split("-")
    check("and its traces are kept", captured[3], "01")
    link = json.loads(photo(len(picture)).text)
    check("the link", (link["method"], link["url"].startswith(APP + "/object-stores/photos?v=1&key=orders%2F" + placed), link["contentType"]), ("PUT", True, "image/png"))
    check("a link that was changed", json.loads(follow(link["url"].replace("len=", "len=1"), "PUT", picture, Content_Type="image/png").text)["error"], "SIGNED_URL_INVALID")
    check("another length or type", [follow(link["url"], "PUT", b, Content_Type=t).status for b, t in ((b"x", "image/png"), (picture, "text/html"))], [400, 400])
    check("more than the store takes", follow(link["url"], "PUT", b"", Content_Type="image/png", Content_Length=str(64 * 1024 * 1024 + 1)).status, 413)
    check("no photo yet", follow(raw("GET", f"/orders/{placed}/photo", Authorization=other).headers["Location"]).status, 404)
    check("three megabytes go up", (lambda r: (r.status, r.text))(follow(link["url"], "PUT", picture, Content_Type="image/png")), (200, ""))
    r = raw("GET", f"/orders/{placed}/photo", Authorization=other)
    shown = http.client.HTTPConnection("127.0.0.1", PORT, timeout=15); shown.request("GET", r.headers["Location"][len(APP):]); got = shown.getresponse(); data = got.read()
    check("and come back, shut in", (r.status, got.status, data == picture, got.getheader("Content-Type"), got.getheader("Content-Security-Policy"), got.getheader("X-Content-Type-Options"), got.getheader("Cache-Control")), (302, 200, True, "image/png", "sandbox; default-src 'none'", "nosniff", "private, no-store"))
    shown.request("HEAD", r.headers["Location"][len(APP):]); got = shown.getresponse(); got.read()
    check("a link answers HEAD", (got.status, got.getheader("Content-Length")), (200, str(len(picture))))
    check("a link to read does not write", follow(r.headers["Location"], "PUT", "x", Content_Type="image/png").status, 403)
    check("no signature is in the log", "sig=" in open(log.name).read(), False)

    # An export for the bookkeeping, who check it with openssl and the published key.
    odd = json.loads(raw("POST", "/orders", json.dumps({"customer": '=1+1, "Émile"', "quantity": 3}), Authorization=other, Content_Type="application/json").text)["id"]
    r = raw("GET", "/orders/export", Authorization=other, Accept_Encoding="gzip")
    data = r.text.encode()
    check("the export is a file of the client's orders", (r.status, r.headers["Content-Type"], odd + ',"\'=1+1, ""Émile""",3,PLACED\r\n' in r.text, order in r.text), (200, "text/csv; charset=utf-8", True, False))
    check("with its digests", r.headers["Content-Digest"], f"sha-256=:{base64.b64encode(hashlib.sha256(data).digest()).decode()}:, sha-512=:{base64.b64encode(hashlib.sha512(data).digest()).decode()}:")
    unb64 = lambda text: base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))
    manifest = json.loads(unb64(r.headers["X-FC-Signature-Manifest"]))
    said = json.loads(unb64(manifest["payloadCanonical"]))
    check("the manifest says whose file it is", (said["issuer"], said["clientId"], said["purpose"], [(f["path"], f["sizeBytes"], f["sha256"]) for f in said["files"]]), (APP, "quiet", "export.orders", [("orders.csv", len(data), b64(hashlib.sha256(data).digest()))]))
    keys = raw("GET", "/.well-known/file-signing-keys.json")
    listed = json.loads(keys.text)["keys"]
    check("the key is published", (keys.status, keys.headers["Cache-Control"], [(k["kid"], k["alg"], sorted(k)) for k in listed]), (200, "public, max-age=300", [("files-1", "EdDSA", ["alg", "crv", "kid", "kty", "use", "x"])]))
    def signed(payload):
        for name, content in (("pub.der", bytes.fromhex("302a300506032b6570032100") + unb64(listed[0]["x"])), ("said", b"fc-file-sig/v1\0" + payload), ("sig", unb64(manifest["signatures"][0]["sig"]))):
            with open(os.path.join(work.name, name), "wb") as f: f.write(content)
        return subprocess.run(["openssl", "pkeyutl", "-verify", "-rawin", "-pubin", "-keyform", "DER", "-inkey", "pub.der", "-in", "said", "-sigfile", "sig"], cwd=work.name, capture_output=True).returncode == 0
    check("and openssl accepts its signature", (signed(unb64(manifest["payloadCanonical"])), signed(unb64(manifest["payloadCanonical"]) + b" ")), (True, False))
    check("nobody exports without a sign-in", raw("GET", "/orders/export").status, 401)
    # While the orders are locked an export waits for them, and the client's next one is refused at once.
    with ThreadPoolExecutor(2) as pool:
        lock = pool.submit(rows, "BEGIN; LOCK TABLE orders IN ACCESS EXCLUSIVE MODE; SELECT pg_sleep(2); COMMIT")
        time.sleep(0.7)
        first = pool.submit(raw, "GET", "/orders/export", Authorization=other)
        time.sleep(0.4)
        second = raw("GET", "/orders/export", Authorization=other)
        lock.result()
        check("a client makes one export at a time", (second.status, json.loads(second.text)["error"], second.headers["Retry-After"], first.result().status), (429, "CONCURRENCY_LIMITED", "1", 200))
    check("and the next one after that", raw("GET", "/orders/export", Authorization=other).status, 200)
    check("the breaker of the platform is reported", json.loads(raw("GET", "/health/ready").text)["checks"]["http-client:flowcatalyst"]["informational"], True)

    # A receipt goes to somebody without an account, as a link in a mail.
    def receipt(order, to, bearer=other): return raw("POST", f"/orders/{order}/receipt", json.dumps({"email": to}), Authorization=bearer, Content_Type="application/json")
    def newest(): return json.loads(rows("SELECT payload FROM outbox_messages WHERE type = 'MAIL' ORDER BY id DESC LIMIT 1"))
    bought = json.loads(raw("POST", "/orders", json.dumps({"customer": "Zoë", "quantity": 3}), Authorization=other, Content_Type="application/json").text)["id"]
    check("no receipt of another client's order", (receipt(order, "zoe@example.com").status, rows("SELECT count(*) FROM fw_document_links")), (404, "0"))
    check("nor to a wrong address, and no link either", (receipt(bought, "zoe").status, rows("SELECT count(*) FROM fw_document_links")), (400, "0"))
    check("a receipt is mailed", (receipt(bought, "zoe@example.com").status, newest()["type"]), (204, "orders:sales:order:receipt"))
    where = newest()["text"].split(": ")[1]
    link_id, secret = where.split("/")[-1].split("?k=")
    r = follow(where)
    check("its link leads to the document", (where.startswith(APP + "/document-links/dl_"), r.status, r.headers["Cache-Control"], r.headers["Referrer-Policy"]), (True, 303, "private, no-store", "no-referrer"))
    got = follow(r.headers["Location"])
    check("which is the receipt", (got.status, got.text, got.headers["Content-Disposition"]), (200, f"Order {bought}\nZoë\n3 pieces\n", 'attachment; filename="receipt.txt"'))
    check("the database has the secret's hash only", rows("SELECT client_id || ' ' || uses || ' ' || (token_hash = sha256(decode('" + base64.urlsafe_b64decode(secret + "=").hex() + "', 'hex'))) FROM fw_document_links"), "quiet 1 true")
    check("nor do the event and the audit", rows(f"SELECT count(*) || ' ' || count(*) FILTER (WHERE type <> 'MAIL') FROM outbox_messages WHERE payload::text LIKE '%{secret}%'"), "1 0")
    check("only GET opens it", [follow(where, m).status for m in ("HEAD", "POST", "OPTIONS")] + [rows("SELECT uses FROM fw_document_links")], [405, 405, 405, "1"])
    def bare(r): return r.status, r.text, sorted((k, v) for k, v in r.headers.items() if k.lower() not in ("x-correlation-id", "traceparent", "date", "ratelimit-remaining", "ratelimit-reset"))
    guessed = bare(follow(where[:-1] + ("A" if where[-1] != "A" else "E")))
    check("a wrong link says nothing", (guessed[0], "The link is not valid or has expired" in guessed[1], bought in guessed[1]), (404, True, False))
    check("cancelling the order ends it", (raw("POST", f"/orders/{bought}/cancel", '{"reason": "wrong size"}', Authorization=other, Content_Type="application/json").status, bare(follow(where)) == guessed), (200, True))
    check("and a cancelled order has none", json.loads(receipt(bought, "zoe@example.com").text)["error"], "ORDER_CANCELLED")
    check("the log has the link's id and not its secret", (link_id in open(log.name).read(), secret in open(log.name).read()), (True, False))

    # Tools for agents. A token for the endpoint opens nothing else, and one for the platform opens no tool.
    def agent(scope="orders:admin:mcp:call orders:sales:order:*", **claims):
        return token({"aud": APP + "/mcp", "token_use": "api", "type": "SERVICE", "sub": "svc_agent", "scope": scope, "clients": ["clt_7:agents"], **claims})
    MCP = agent()
    def mcp(method, params=None, bearer=MCP, id=1, **headers):
        body = {"jsonrpc": "2.0", "id": id, "method": method, **({} if params is None else {"params": params})}
        r = raw("POST", "/mcp", json.dumps(body), Authorization="Bearer " + bearer, Content_Type="application/json", **headers)
        r.json = json.loads(r.text) if r.text else None
        return r
    def use(tool, arguments, **more):
        r = mcp("tools/call", {"name": tool, "arguments": arguments}, **more)
        return r.json["result"], r.json["result"]["content"][0]["text"]
    where = f'resource_metadata="{APP}/.well-known/oauth-protected-resource/mcp"'
    r = raw("POST", "/mcp", "{}")
    check("an agent without a token is told where to sign in", (r.status, r.headers["WWW-Authenticate"]), (401, "Bearer " + where))
    check("nor does a token for the platform open it", mcp("ping", bearer=bearer.split()[1]).status, 401)
    check("nor a session", page.ask("POST", "/mcp", {}, **same)[0], 401)
    check("a token for the endpoint opens nothing else", raw("GET", "/orders", Authorization="Bearer " + MCP).status, 401)
    told = json.loads(raw("GET", "/.well-known/oauth-protected-resource/mcp").text)
    check("the metadata", told, {"resource": APP + "/mcp", "authorization_servers": [ISSUER], "scopes_supported": ["orders:admin:mcp:call", "orders:sales:order:read", "orders:sales:order:place", "orders:sales:order:cancel"], "bearer_methods_supported": ["header"], "resource_name": "orders"})
    r = mcp("ping", bearer=agent("orders:sales:order:*"))
    check("every method needs the endpoint's permission", (r.status, r.headers["WWW-Authenticate"]), (403, 'Bearer error="insufficient_scope", scope="orders:admin:mcp:call", ' + where))
    check("a page of another origin may not call it", mcp("ping", Origin="https://pages.test").status, 403)
    check("there is no stream", raw("GET", "/mcp", Authorization="Bearer " + MCP).status, 405)
    r = mcp("initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "t", "version": "1"}}).json["result"]
    check("the handshake", (r["protocolVersion"], r["capabilities"], r["serverInfo"], r["instructions"][:10]), ("2025-06-18", {"tools": {}}, {"name": "orders", "version": "1"}, "The orders"))
    check("an unknown revision gets the newest of the old", mcp("initialize", {"protocolVersion": "1999-01-01"}).json["result"]["protocolVersion"], "2025-11-25")
    check("a notification", (lambda r: (r.status, r.text))(raw("POST", "/mcp", '{"jsonrpc":"2.0","method":"notifications/initialized"}', Authorization="Bearer " + MCP)), (202, ""))
    listed = mcp("tools/list").json["result"]["tools"]
    check("every tool for who may use all", [t["name"] for t in listed], ["list_orders", "get_order", "place_order", "cancel_order"])
    check("only what the caller may use", [t["name"] for t in mcp("tools/list", bearer=agent("orders:admin:mcp:call orders:sales:order:read")).json["result"]["tools"]], ["list_orders", "get_order"])
    printed = subprocess.run([sys.argv[1], "mcp-tools"], capture_output=True, text=True)
    check("the command prints that list", (printed.returncode, json.loads(printed.stdout)["tools"] == listed), (0, True))
    r = mcp("tools/call", {"name": "place_order", "arguments": {}}, bearer=agent("orders:admin:mcp:call orders:sales:order:read"))
    check("a tool without its permission", (r.status, 'scope="orders:sales:order:place"' in r.headers["WWW-Authenticate"]), (403, True))
    made, text = use("place_order", {"body": {"customer": "Agent", "quantity": 3}})
    order = made["structuredContent"]["id"]
    check("an agent places an order", (json.loads(text) == made["structuredContent"], made["structuredContent"]["status"], "isError" in made), (True, "PLACED", False))
    check("the audit row names the agent", rows(f"SELECT count(*) FROM outbox_messages WHERE type = 'AUDIT_LOG' AND payload LIKE '%{order}%' AND payload LIKE '%svc_agent%'"), "1")
    check("a query argument", len(use("list_orders", {"limit": 1})[0]["structuredContent"]["items"]), 1)
    check("another client's order is not there", json.loads(use("get_order", {"id": placed})[1])["error"], "ORDER_NOT_FOUND")
    bad, text = use("place_order", {"body": {"customer": "", "quantity": 0}})
    check("the route's own checks answer the model", (bad["isError"], json.loads(text)["error"], sorted(json.loads(text)["details"])), (True, "VALIDATION", ["customer", "quantity"]))
    check("what has no place in the request", json.loads(use("get_order", {"id": {}, "x": 1})[1])["details"], {"id": "INVALID: must be a string, a number or a boolean", "x": "UNKNOWN: the tool takes no such argument"})
    check("what is missing", (json.loads(use("get_order", {})[1])["details"], json.loads(use("cancel_order", {"id": order})[1])["details"]), ({"id": "REQUIRED: is required"}, {"body": "REQUIRED: is required"}))
    check("an id that is a path stays one", json.loads(use("get_order", {"id": "../health/ready"})[1])["error"], "ORDER_NOT_FOUND")
    check("an unknown tool", mcp("tools/call", {"name": "x"}).json["error"], {"code": -32602, "message": "Unknown tool: x"})
    check("an unknown method", (lambda r: (r.status, r.json["error"]["code"]))(mcp("resources/list")), (200, -32601))
    for what, body, want in [("not JSON", "{", -32700), ("a batch", "[]", -32600), ("no version", '{"id":1,"method":"ping"}', -32600), ("an id that is a list", '{"jsonrpc":"2.0","id":[],"method":"ping"}', -32600), ("more after it", '{"jsonrpc":"2.0","id":1,"method":"ping"} x', -32700)]:
        r = raw("POST", "/mcp", body, Authorization="Bearer " + MCP)
        check("refused: " + what, (r.status, json.loads(r.text)["error"]["code"]), (400, want))
    meta = {"_meta": {"io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}}}
    r = mcp("server/discover", meta, Mcp_Protocol_Version="2026-07-28", Mcp_Method="server/discover").json["result"]
    check("the revision without a handshake", (r["resultType"], r["supportedVersions"][0], r["cacheScope"], r["_meta"]["io.modelcontextprotocol/serverInfo"]["name"]), ("complete", "2026-07-28", "public", "orders"))
    r = mcp("tools/call", {**meta, "name": "get_order", "arguments": {"id": order}}, Mcp_Protocol_Version="2026-07-28", Mcp_Method="tools/call", Mcp_Name="=?base64?Z2V0X29yZGVy?=")
    check("a call by it", (r.status, r.json["result"]["structuredContent"]["id"]), (200, order))
    check("its headers must agree", [(r.status, r.json["error"]["code"]) for r in (mcp("tools/list", meta), mcp("tools/list", meta, Mcp_Protocol_Version="2026-07-28", Mcp_Method="ping"), mcp("tools/call", {**meta, "name": "get_order"}, Mcp_Protocol_Version="2026-07-28", Mcp_Method="tools/call", Mcp_Name="x"))], [(400, -32020)] * 3)
    # An official client can be tried as well: a program that takes the address, a token and the id of an order.
    if os.environ.get("MCP_CLIENT"):
        tried = subprocess.run([os.environ["MCP_CLIENT"], APP + "/mcp", MCP, order], capture_output=True, text=True, timeout=30)
        check("an official client", (tried.returncode, tried.stdout + tried.stderr), (0, "ok\n"))
    lines = [x for x in open(log.name).read().splitlines() if x.startswith("tool call ")]
    check("a call is one line, without its data", ("tool=place_order operation=placeOrder status=201 took_ms=" in lines[0], any("Agent" in x or order in x for x in lines)), (True, False))
    busy = agent(sub="svc_busy")
    with ThreadPoolExecutor(8) as pool: statuses = list(pool.map(lambda _: mcp("ping", bearer=busy).status, range(75)))
    check("the endpoint has a limit for each agent", (429 in statuses, mcp("ping").status), (True, 200))
    chased, unsent = [json.loads(place(k).text)["id"] for k in ("w-1", "w-2")]
    def runs(order, what): return rows(f"SELECT {what} FROM fw_workflow_runs r JOIN fw_workflow_attributes a ON a.run_id = r.id WHERE a.name = 'order_id' AND a.value = '{order}'")
    def wake(order, secret="whsec", path="/fc/dispatch/workflows"):
        """Delivers the order's newest wake-up as the platform does."""
        job, sent = rows(f"SELECT id || '|' || payload FROM outbox_messages WHERE type = 'DISPATCH_JOB' AND payload LIKE '%{runs(order, 'r.id')}%' ORDER BY id DESC LIMIT 1").split("|", 1)
        sent = json.loads(sent)
        body = json.dumps({"id": job, "type": sent["code"], "attemptNumber": 1, "clientId": "clt_8", "clientCode": "quiet", "data": json.loads(sent["payload"])})
        at = str(int(time.time()))
        r = raw("POST", path, body, X_Dispatch_Job_Id=job, X_Event_Type=sent["code"], X_Logres_Client="clt_8:quiet", X_Logres_Timestamp=at,
                X_Logres_Signature=hmac.new(secret.encode(), (at + body).encode(), "sha256").hexdigest())
        return r.status, r.text, sent
    check("a new order starts its workflow", runs(chased, "state || ' ' || current_state || ' ' || started_by"), "QUEUED await-parcel prn_ada")
    check("whose wake-ups have an address of their own", wake(chased, secret="guess")[2]["targetUrl"], APP + "/fc/dispatch/workflows")
    check("a forged wake-up moves nothing", (wake(chased, secret="guess")[0], runs(chased, "state")), (401, "QUEUED"))
    check("a signed one does", (wake(chased)[:2], runs(chased, "state")), ((200, '{"ack":true}'), "WAITING"))
    check("a wait of two days is scheduled", (wake(chased)[:2], "scheduledFor" in wake(chased)[2], runs(chased, "state")), ((200, '{"ack":true}'), True, "WAITING"))
    deliver("dj_w1", chased)
    check("the parcel's news is a signal in the use case's transaction", (wake(chased)[0], runs(chased, "state || ' ' || output")), (200, 'COMPLETED {"status": "SHIPPED"}'))
    wake(unsent)
    rows(f"UPDATE fw_workflow_runs SET wake_at = now() - interval '1 second' WHERE id = '{runs(unsent, 'r.id')}'")
    check("an order that waits too long is reported", (wake(unsent)[0], runs(unsent, "state || ' ' || output"), rows(f"SELECT count(*) FROM outbox_messages WHERE type = 'EVENT' AND payload LIKE '%order:late%{unsent}%'")), (200, 'COMPLETED {"status": "LATE"}', "1"))
    check("the log says how a run ended, and nothing of its data", (f"{runs(unsent, 'r.id')} chase-parcel ended: COMPLETED" in open(log.name).read(), unsent in open(log.name).read()), (True, False))
    # The courier's own service is asked where a parcel is: signed in, and again when it could not answer.
    def track(order, *says):
        courier_says[:], asked_courier[:] = says, []
        r = raw("GET", f"/orders/{order}/parcel", Authorization=other, X_Correlation_Id="corr-parcel")
        return r.status, json.loads(r.text).get("place") or json.loads(r.text)["error"], len(asked_courier)
    parcel = json.loads(place("parcel-1").text)["id"]
    check("the courier says where a parcel is", track(parcel), (200, "Durban", 1))
    sent = asked_courier[0][1]
    check("who asks, and for what", (asked_courier[0][0], sent["Authorization"], sent["User-Agent"], sent["X-Correlation-Id"], sent["traceparent"] is not None), (parcel, "Bearer eyJ-courier", "flowcatalyst-framework-httpclient", "corr-parcel", True))
    check("the token is asked for once, and once more when it is refused", (track(parcel, 401), courier_tokens), ((200, "Durban", 2), [{"grant_type": "client_credentials", "client_id": "orders", "client_secret": "s3cret-courier"}] * 2))
    check("a courier that is busy is asked again, and not for ever", (track(parcel, 503, 503), track(parcel, 503, 503, 503)), ((200, "Durban", 3), (500, "INTERNAL", 3)))
    check("what it does not know, and an order that is not there", (track(parcel, 404), track("ord_none")), ((404, "PARCEL_UNKNOWN", 1), (404, "ORDER_NOT_FOUND", 0)))
    check("a redirect is not followed", track(parcel, 302), (500, "INTERNAL", 1))
    log.seek(0)
    check("the log says why the courier gave no answer, and nothing of what it sent", (log.read().count("route=trackParcel code=INTERNAL cause=courier GET /parcels/{id}: answered "), "canary" in raw("GET", f"/orders/{parcel}/parcel", Authorization=other).text), (2, False))
    # A courier without an account reports the parcel by a signed address.
    by_courier = json.loads(place("courier-1").text)["id"]
    wake(by_courier)
    def courier(order, bearer=other): return raw("POST", f"/orders/{order}/courier-link", Authorization=bearer)
    def report(url, body='{"status": "SHIPPED"}', method="POST"): return raw(method, url[len(APP):], body, Content_Type="application/json")
    address = json.loads(courier(by_courier).text)["url"]
    check("the courier's address", (address.startswith(APP + "/workflow-webhooks/"), courier(order).status), (True, 404))
    check("one that was changed answers nothing", (report(address[:-3] + ("AAA" if address[-3:] != "AAA" else "BBB")).status, report(address, "{nonsense").status, report(address, '"\\u0000"').status, runs(by_courier, "state")), (403, 400, 400, "WAITING"))
    check("nor does a GET", report(address, None, "GET").status, 405)
    told = report(address)
    check("the courier's report is stored", (told.status, told.text, told.headers["Cache-Control"], rows(f"SELECT resumed_by FROM fw_workflow_resumes WHERE run_id = '{runs(by_courier, 'r.id')}'")), (202, "", "no-store", "svc_workflow_webhook"))
    check("and ends the wait", (wake(by_courier)[0], runs(by_courier, "state || ' ' || output")), (200, 'COMPLETED {"status": "SHIPPED"}'))
    check("a second report finds no wait", report(address).status, 404)
    check("no log line has the address", address.split("/")[-1][:40] in open(log.name).read(), False)
    # Operators see runs, their ledger and, when that is written down, their payloads; and they step in by hand.
    def operator(*actions, clients=["clt_8:quiet"], **claims): return "Bearer " + token({"aud": ISSUER, "token_use": "api", "scope": " ".join("orders:admin:workflows:" + a for a in actions), "clients": clients, **claims})
    def admin(path="", bearer=operator("view"), body=None):
        r = raw("GET" if body is None else "POST", "/api/admin/workflows" + path, None if body in (None, "") else json.dumps(body), Authorization=bearer, Content_Type="application/json")
        return r.status, json.loads(r.text) if r.text else None
    stuck = json.loads(place("stuck-1").text)["id"]
    wake(stuck)
    run = runs(stuck, "r.id")
    check("the list needs its permission", admin(bearer=other)[0], 403)
    found = admin(f"?attr=order_id={stuck}")[1]["items"]
    check("a run by its attribute", [(r["id"], r["state"], r["currentState"], r["attributes"], r["activeWaits"][0]["token"], "input" in r) for r in found], [(run, "WAITING", "await-parcel", {"order_id": stuck}, "parcel:" + stuck, False)])
    first = admin("?workflow=chase-parcel&limit=2")[1]
    second = admin(f"?workflow=chase-parcel&limit=2&after={first['nextCursor']}")[1]
    check("page after page, newest first", (len(first["items"]), first["items"][0]["id"], first["items"][1]["id"] > second["items"][0]["id"]), (2, run, True))
    check("filters", (admin("?state=FAILED")[1]["items"], admin("?since=2100-01-01T00:00:00Z")[1]["items"], admin("?since=today")[0], admin("?attr=order_id=none")[1]), ([], [], 400, {"items": []}))
    rows(f"UPDATE fw_workflow_runs SET wake_at = now() - interval '1 hour' WHERE id = '{run}'")
    check("what is overdue", [r["id"] for r in admin("?overdue=true")[1]["items"]], [run])
    check("the definitions", [(d["name"], d["initialState"], d["allowManualSignal"]) for d in admin("/definitions")[1]["items"]], [("chase-parcel", "await-parcel", True)])
    seen = admin("/" + run)[1]
    check("a run in detail", (seen["run"]["id"], [(t["stateName"], t["outcome"]) for t in seen["transitions"]], "    class s_await_parcel current\n" in seen["mermaid"]), (run, [("await-parcel", "WAIT")], True))
    abroad = operator("view", "cancel", clients=["clt_9:busy"])
    check("another client's operator finds nothing", (admin("/" + run, abroad)[0], admin("/" + run + "/cancel", abroad, {"reason": "x"})[0], admin(f"?attr=order_id={stuck}", abroad)[1]), (404, 404, {"items": []}))
    check("the platform's own operator does", admin("/" + run, operator("view", clients=["clt_9:busy"], tier="ANCHOR"))[0], 200)
    def audits(operation): return rows(f"SELECT payload FROM outbox_messages WHERE type = 'AUDIT_LOG' AND payload LIKE '%{operation}%{run}%' OR type = 'AUDIT_LOG' AND payload LIKE '%{run}%{operation}%'").splitlines()
    check("no payload without its own permission", (admin(f"/{run}/payload")[0], audits("InspectWorkflowPayload")), (403, []))
    check("whoever reads it is written down", (admin(f"/{run}/payload", operator("inspect-payload"))[1]["input"], len(audits("InspectWorkflowPayload"))), ({"orderId": stuck}, 1))
    check("only a failed run is retried", admin(f"/{run}/retry", operator("retry"), {"reason": "x"})[1]["error"], "WORKFLOW_NOT_FAILED")
    before = int(runs(stuck, "dispatch_seq"))
    check("a wake-up by hand", (admin(f"/{run}/wake", operator("retry"), "")[0], int(runs(stuck, "dispatch_seq")) - before), (200, 1))
    hand = operator("signal")
    foreign = json.loads(place("stuck-2").text)["id"]
    wake(foreign)
    check("another run's token is not this run's", (admin(f"/{run}/signal", hand, {"token": "parcel:" + foreign, "payload": {"status": "SHIPPED"}, "reason": "x"})[1]["error"], runs(foreign, "state")), ("WORKFLOW_WAIT_NOT_FOUND", "WAITING"))
    check("a signal needs a reason", admin(f"/{run}/signal", hand, {"token": "parcel:" + stuck})[0], 400)
    check("an answer by hand", (admin(f"/{run}/signal", hand, {"token": "parcel:" + stuck, "payload": {"status": "SHIPPED"}, "reason": "the courier called"})[0], wake(stuck)[0], runs(stuck, "state || ' ' || output"), "the courier called" in audits("OperatorSignalWorkflow")[0]), (200, 200, 'COMPLETED {"status": "SHIPPED"}', True))
    ended = runs(foreign, "r.id")
    check("a cancel", (admin(f"/{ended}/cancel", operator("cancel"), {"reason": "wrong order"})[1]["cancelRequested"], wake(foreign)[0], runs(foreign, "state || ' ' || cancel_reason")), (True, 200, "CANCELLED wrong order"))
    rows(f"UPDATE fw_workflow_runs SET state = 'FAILED', error_code = 'X', finished_at = now(), output = NULL WHERE id = '{run}'")
    back = admin(f"/{run}/retry", operator("retry"), {"reason": "fixed"})[1]
    check("a retry", (back["state"], "errorCode" in back, "finishedAt" in back, [t["outcome"] for t in admin("/" + run)[1]["transitions"]][-1]), ("RUNNING", False, False, "OPERATOR_RETRY"))
    check("and it waits again", (wake(stuck)[0], runs(stuck, "state")), (200, "WAITING"))
    # The same by the pages, whose forms work without a script.
    def page(path="", bearer=operator("view"), **form):
        r = raw("POST" if form else "GET", "/admin/workflows" + path, urlencode(form) if form else None, Authorization=bearer, Content_Type="application/x-www-form-urlencoded")
        return r.status, r.headers["Location"], r.text
    listed = page(f"?attr=order_id={stuck}")
    check("the page lists runs", (listed[0], f'<a href="/admin/workflows/{run}" ' in listed[2], f'value="order_id={stuck}"' in listed[2], page(bearer=other)[0]), (200, True, True, 403))
    newest = page("?workflow=chase-parcel&limit=1")[2]
    older = [a for a in re.findall('href="/admin/workflows([^"]*)"', newest) if "after=" in a][0].replace("&amp;", "&")
    check("and the older ones by a link with its filters", ("workflow=chase-parcel" in older, "limit=1" in older, runs(stuck, "r.id") in newest, runs(stuck, "r.id") in page(older)[2]), (True, True, False, True))
    viewed = page("/" + run)[2]
    check("a page shows what its reader may do", (">await-parcel</span></p>" in viewed, "OPERATOR_RETRY" in viewed, 'action="/admin/workflows/' in viewed, "<fc-push" in viewed), (True, True, False, True))
    everything = operator("view", "inspect-payload", "retry", "cancel", "signal")
    offered = page("/" + run, everything)[2]
    check("and an operator's has the forms", [f'action="/admin/workflows/{run}/{a}"' in offered for a in ("retry", "wake", "cancel", "payload", "signal")], [False, True, True, True, True])
    check("a form needs its permission too", page(f"/{run}/cancel", reason="x")[0], 403)
    check("the payloads by a form are written down", ("{&quot;orderId&quot;" in page(f"/{run}/payload", everything, x="1")[2], len(audits("InspectWorkflowPayload"))), (True, 2))
    bad = page(f"/{run}/signal", everything, token="parcel:" + stuck, payload="{no", reason="<b>why</b>")
    check("a mistake is said on the page", (bad[0], "The answer must be valid JSON." in bad[2], runs(stuck, "state")), (400, True, "WAITING"))
    check("a cancel by a form leads back to the run", page(f"/{run}/cancel", everything, reason="<script>x</script>")[:2], (303, "/admin/workflows/" + run))
    check("what somebody typed is only text", ("&lt;script&gt;x" in page("/" + run)[2], "<script>x" in page("/" + run)[2]), (True, False))
    beside = page(f"/{run}/drawer", everything)
    check("the same beside the list, whose forms answer there", (beside[0], "data: selector #workflow-run\n" in beside[2], "?in=drawer" in beside[2], 'id="fw-page"' in beside[2], f'data-refresh-url="/admin/workflows/{run}/drawer"' in beside[2]), (200, True, True, False, True))
    again = page(f"/{run}/wake?in=drawer", everything, x="1")
    check("a form beside it leads nowhere", (again[0], again[1], "data: selector #workflow-run\n" in again[2]), (200, None, True))
    check("and needs the same permissions", [page(f"/{run}/drawer", other)[0], page(f"/{run}/drawer", abroad)[0], page(f"/{run}/cancel?in=drawer", reason="x")[0]], [403, 404, 403])
    check("only the operators' pages let a script write styles", ["style-src 'self' 'unsafe-inline'" in raw("GET", x, Authorization=who).headers["Content-Security-Policy"] for x, who in (("/admin/workflows", everything), (f"/orders/{stuck}/page", other))], [True, False])
    check("another client's page is not there", page("/" + run, abroad)[0], 404)
    def delivery(order): return raw("GET", f"/orders/{order}/page", Authorization=other).text
    check("an order's page says how far its delivery is", (re.search('<li aria-current="step"><span class="[^"]*">Waiting for the parcel</span></li>', delivery(stuck)) is not None, 'data-state="waiting"' in delivery(stuck), "orders:workflow:" + run in delivery(stuck)), (True, True, True))
    buyer = json.loads(place("page-1").text)["id"]
    reader = "Bearer " + token({"aud": ISSUER, "token_use": "api", "scope": "orders:sales:order:read", "clients": ["clt_8:quiet"]})
    check("only who may cancel has the button", ['id="cancel-order"' in raw("GET", f"/orders/{buyer}/page", Authorization=x).text for x in (other, reader)], [True, False])
    def on_page(bearer): return raw("POST", f"/orders/{buyer}/page/cancel", "", Authorization=bearer, Content_Type="application/x-www-form-urlencoded")
    check("and only they can", on_page(reader).status, 403)
    done = on_page(other)
    check("the page cancels, and leads back", (done.status, done.headers["Location"], 'id="cancel-order"' in delivery(buyer), "&quot;CANCELLED&quot;" in delivery(buyer)), (303, f"/orders/{buyer}/page", False, True))
    def desk(path="", bearer=other, **form):
        r = raw("POST" if form else "GET", "/desk/orders" + path, urlencode(form) if form else None, Authorization=bearer, **({"Content_Type": "application/x-www-form-urlencoded"} if form else {}))
        return r.status, r.headers.get("Location"), r.text
    seen = desk()[2]
    check("the list of orders has a button for who may place one", (f'href="/orders/{buyer}/page"' in seen, 'href="/desk/orders/new"' in seen, 'href="/desk/orders/new"' in desk(bearer=reader)[2], desk("/new", reader)[0]), (True, True, False, 403))
    check("without a script the dialog is a page", ('id="new-order"' in desk("/new")[2], 'data-topics="orders:desk"' in desk("/new")[2], 'data-topics="orders:desk"' in seen), (True, False, True))
    check("and an order leads back to the list", desk("/new", customer="By <hand>", quantity="3", email="")[:2], (303, "/desk/orders?said=placed"))
    back = desk("?said=placed")[2]
    check("which says so, and escapes", ("By &lt;hand&gt;" in back, "By <hand>" in back, back.count("Order placed."), desk("?said=<b>x")[2].count("<b>x")), (True, False, 1, 0))
    bad = desk("/new", customer="Eve", quantity="many")
    check("a mistake keeps what was typed", (bad[0], 'value="Eve"' in bad[2], 'id="quantity-err" role="alert"' in bad[2], "must be a whole number" in bad[2]), (400, True, True, True))
    check("an open page gets it as changes", (lambda r: (r.status, r.headers["Content-Type"].split(";")[0], r.text.count("event: "), 'id="fw-page"' in r.text))(raw("POST", "/desk/orders/new", "customer=&quantity=1", Authorization=other, Content_Type="application/x-www-form-urlencoded", Datastar_Request="true")), (200, "text/event-stream", 2, False))
    found = desk("?q=BY+%3Chand%3E&status=PLACED")[2]
    check("the list can be searched and filtered", (found.count("<tr"), "By &lt;hand&gt;" in found, 'value="BY &lt;hand&gt;"' in found, '<option value="PLACED" selected>' in found, '<span class="fc-badge">1</span>' in found, 'class="fc-btn fc-btn-text"' in found), (2, True, True, True, True, True))
    check("and what is no choice is no filter", ("Clear All" in desk("?status=x&size=7&size=1000000")[2], desk("?q=%25")[2].count("No order matches.")), (False, 1))
    ids = [o["id"] for o in json.loads(raw("GET", "/orders", Authorization=other).text)["items"]]
    older = desk(f"?before={ids[1]}&size=10")[2]
    check("a page starts after the last order of the one before", (f"/orders/{ids[1]}/page" in older, f"/orders/{ids[2]}/page" in older, 'href="/desk/orders?size=10"' in older), (False, True, True))
    check("who may not cancel has no menu for it", ("/cancel" in desk(bearer=reader)[2], desk(f"/{ids[0]}/cancel", reader)[0]), (False, 403))
    def af(path, **more): return raw("GET", path, Authorization=other, Accept_Language="af-ZA, en;q=0.5", **more).text
    listed, asked = af("/desk/orders"), af("/desk/orders/new", Datastar_Request="true")
    check("a reader of Afrikaans gets the pages in it", ('<html lang="af"' in listed, "Nuutste eerste" in listed, "Soek kliënte" in listed, "Meer aksies vir" in listed, "Newest first" in listed, "Nuwe bestelling" in asked, "Kanselleer" in asked), (True, True, True, True, False, True, True))
    check("and nobody gets a key or a control character", [p for p in ("/desk/orders", f"/orders/{ids[0]}/page", f"/desk/orders/{ids[0]}/cancel") for t in (af(p), raw("GET", p, Authorization=other).text) if any(c in t for c in "\1\2\3\4") or ">kit." in t or ">app." in t or '"kit.' in t or '"app.' in t], [])
    mine = "Bearer " + token({"aud": ISSUER, "token_use": "api", "scope": "orders:sales:order:*", "clients": ["clt_1:acme"]})
    paint = lambda who, light, dark: raw("PUT", "/colours", json.dumps({"light": light, "dark": dark}), Authorization=who, Content_Type="application/json")
    painter = "Bearer " + token({"aud": ISSUER, "token_use": "api", "scope": "orders:admin:colours:*", "clients": ["clt_1:acme"]})
    check("only who may changes the colours", (paint(mine, "#7c3aed", "#a78bfa").status, "client/theme.css" in raw("GET", "/desk/orders", Authorization=mine).text), (403, False))
    bad = paint(painter, "red}body{display:none", "#a78bfa")
    check("and only to a colour", (bad.status, "COLOUR_INVALID" in bad.text, "red}" in bad.text), (400, True, False))
    check("to these", [paint(painter, "#111111", "#eeeeee").status, paint(painter, "#7c3aed", "#a78bfa").status], [204, 204])
    sheet = re.search(r'/fw-ui/client/theme[.]css[?]v=[0-9a-f]{12}', raw("GET", "/desk/orders", Authorization=mine).text)
    got = raw("GET", sheet.group(0) if sheet else "/none", Authorization=mine)
    check("a client has its own colours", (got.status, got.headers["Cache-Control"], got.text.split("}")[0]), (200, "private, max-age=31536000, immutable", ":root{--primary:#7c3aed"))
    whole, small = raw("GET", "/desk/orders", Authorization=mine), raw("GET", "/desk/orders", Authorization=mine, Accept_Encoding="gzip, deflate, br")
    check("a page is compressed for who reads gzip", (whole.headers["Content-Encoding"], small.headers["Content-Encoding"], small.headers["Vary"], small.text == whole.text, small.size * 3 < whole.size), (None, "gzip", "Accept-Encoding", True, True))
    css = raw("GET", "/fw-ui/kit.css", Accept_Encoding="gzip")
    again = raw("GET", "/fw-ui/kit.css", Accept_Encoding="gzip", If_None_Match=css.headers["ETag"])
    check("and so is a file, with a tag of its own", (css.headers["Content-Encoding"], css.headers["ETag"][-4:], again.status, again.headers["ETag"] == css.headers["ETag"], again.size), ("gzip", '-gz"', 304, True, 0))
    check("an answer in JSON is not", raw("GET", "/orders", Authorization=mine, Accept_Encoding="gzip").headers["Content-Encoding"], None)
    check("and another client has none", ("client/theme.css" in raw("GET", "/desk/orders", Authorization=other).text, raw("GET", "/fw-ui/client/theme.css", Authorization=other).status), (False, 404))
    check("without a script the question is a page", (lambda t: ('id="cancel-order"' in t, f'action="/desk/orders/{ids[0]}/cancel"' in t))(desk(f"/{ids[0]}/cancel")[2]), (True, True))
    check("and leads back to the list", (desk(f"/{ids[0]}/cancel", x="1")[:2], f'href="/desk/orders/{ids[0]}/cancel"' in desk()[2]), ((303, "/desk/orders"), False))
    check("a list tells its readers of a new order", rows("SELECT count(*) > 0 FROM outbox_messages WHERE type = 'PUSH' AND message_group = 'orders:desk'"), "t")
    check("and when it is over", 'data-state="completed"' in delivery(by_courier), True)
    trace, span = "4bf92f3577b34da6a3ce929d0e0e4736", "00f067aa0ba902b7"
    joined = raw("POST", "/orders", json.dumps({"customer": "Traced", "quantity": 1}), Authorization=other, Content_Type="application/json", traceparent=f"00-{trace}-{span}-01", tracestate="vendor=a")
    _, same, step, flags = joined.headers["traceparent"].split("-")
    check("an order joins its caller's trace, as a step of its own", (same, step != span, flags), (trace, True, "00"))
    traced = json.loads(joined.text)["id"]
    kept = json.loads(rows(f"SELECT headers FROM outbox_messages WHERE type = 'EVENT' AND payload LIKE '%.{traced}%'"))
    _, same, writer, _ = kept["traceparent"].split("-")
    check("its event carries the trace on, from the step that wrote it", ((same, writer not in (step, span)), kept["tracestate"].split(",")[0][:4], kept["tracestate"].split(",")[1]), ((trace, True), "fw=t", "vendor=a"))
    check("the event's delivery is in the same trace", deliver("dj_t1", traced, **kept).headers["traceparent"].split("-")[1], trace)
    check("and so are the rows that it writes", rows(f"SELECT count(*) FROM outbox_messages WHERE payload LIKE '%{traced}%' AND headers->>'traceparent' LIKE '00-{trace}-%' AND type = 'PUSH'"), "1")
    tracer = "Bearer " + token({"aud": ISSUER, "token_use": "api", "scope": "orders:sales:order:* orders:admin:tracing:capture", "clients": ["clt_8:quiet"]})
    asked = raw("POST", "/orders", json.dumps({"customer": "Asked", "quantity": 1}), Authorization=tracer, Content_Type="application/json", X_Trace_Keep="1").headers["traceparent"].split("-")
    signed = deliver("dj_t3", json.loads(place("t-3").text)["id"], traceparent=f"00-{'a' * 32}-{span}-01").headers["traceparent"].split("-")
    check("a trace is kept for who may ask, and for a signed delivery that is kept", (asked[3], signed[1]), ("01", "a" * 32))
    late = deliver("dj_t2", traced, traceparent=kept["traceparent"], tracestate=f"fw=t{int(time.time()) - 3700}")
    check("a delivery hours later is not", late.headers["traceparent"].split("-")[1] == trace, False)
    fresh = [raw("GET", p).headers["traceparent"] for p in ("/health/ready", "/nowhere")]
    check("every answer names a trace, errors too", (len(set(fresh)), [len(f) for f in fresh]), (2, [55, 55]))
    def ready():
        r = raw("GET", "/health/ready")
        return r.status, json.loads(r.text)
    def until(want):
        for _ in range(80):
            if ready() == want: return want
            time.sleep(0.1)
        return ready()
    # Every order of a client in one file, by a run of several steps.
    rows("INSERT INTO orders (id, client_id, version, customer, quantity, status) SELECT 'ord_arch' || lpad(n::text, 5, '0'), 'archive', 1, CASE n WHEN 250 THEN '=1+1' ELSE 'C' || n END, 1, 'PLACED' FROM generate_series(1, 250) n")
    def of(who, client="clt_7:archive"): return "Bearer " + token({"aud": ISSUER, "token_use": "api", "scope": "orders:sales:order:read", "clients": [client], "sub": who})
    keeper, colleague = of("prn_keeper"), of("prn_colleague")
    def archive(bearer=keeper): return raw("POST", "/orders/archive", "", Authorization=bearer)
    asked_for = archive()
    run = json.loads(asked_for.text)
    where = asked_for.headers["Location"]
    check("an archive is accepted, and made later", (asked_for.status, where, run["state"], run["canCancel"]), (202, "/api/long-runs/" + run["id"], "QUEUED", True))
    check("one at a time", (archive().status, json.loads(archive().text)["error"]), (409, "LONG_RUN_LIMIT"))
    check("whoever started it reads it, and nobody else", [raw("GET", where, Authorization=x).status for x in (keeper, colleague, of("prn_keeper", "clt_8:quiet"))], [200, 404, 404])
    def do_run(id, secret="whsec", what="seq", to="long-runs"):
        """Delivers the run's newest job of a kind as the platform does."""
        job, sent = rows(f"SELECT id || '|' || payload FROM outbox_messages WHERE type = 'DISPATCH_JOB' AND payload LIKE '%{id}%' AND payload LIKE '%{what}%' ORDER BY id DESC LIMIT 1").split("|", 1)
        sent = json.loads(sent)
        body = json.dumps({"id": job, "type": sent["code"], "attemptNumber": 1, "clientId": "clt_7", "clientCode": "archive", "data": json.loads(sent["payload"])})
        at = str(int(time.time()))
        r = raw("POST", "/fc/dispatch/" + to, body, X_Dispatch_Job_Id=job, X_Event_Type=sent["code"], X_Logres_Client="clt_7:archive", X_Logres_Timestamp=at,
                X_Logres_Signature=hmac.new(secret.encode(), (at + body).encode(), "sha256").hexdigest())
        return r.status, json.loads(r.text), sent["targetUrl"]
    def shown(id, bearer=keeper): return raw("GET", f"/desk/orders/archives/{id}", Authorization=bearer).text
    before = shown(run["id"])
    check("its page listens to its own topic, and can stop it", (f'data-topics="orders:long-run:prn_keeper:{run["id"]}"' in before, f'data-refresh-url="/ui/long-runs/{run["id"]}/refresh"' in before, "Archive of the orders" in before, f'/ui/long-runs/{run["id"]}/cancel' in before), (True, True, True, True))
    # An open page without a push holds a stream. More of them than there are workers keep nobody waiting.
    def stream(id, bearer=keeper):
        c = http.client.HTTPConnection("127.0.0.1", PORT, timeout=20)
        c.request("GET", f"/ui/long-runs/{id}/live", headers={"Authorization": bearer, "Accept-Encoding": "gzip"})
        return c.getresponse()
    held = [stream(run["id"]) for _ in range(12)]
    first = held[0].read1(100000).decode()
    check("a stream begins with the run as it is", (held[0].status, held[0].getheader("Content-Type"), held[0].getheader("X-Seroni-Again"), held[0].getheader("Content-Encoding"), 'data-state="queued"' in first), (200, "text/event-stream", None, None, True))
    began = time.monotonic()
    check("and keeps no worker", ([raw("GET", where, Authorization=keeper).status for _ in range(20)], time.monotonic() - began < 2), ([200] * 20, True))
    check("a stranger has none", stream(run["id"], colleague).status, 404)
    check("a forged job does nothing", (do_run(run["id"], secret="guess")[0], json.loads(raw("GET", where, Authorization=keeper).text)["state"]), (401, "QUEUED"))
    check("a signed one makes it", do_run(run["id"]), (200, {"ack": True}, APP + "/fc/dispatch/long-runs"))
    made = json.loads(raw("GET", where, Authorization=keeper).text)
    check("in three steps", (made["state"], made["steps"], made["progress"], made["result"], made["resultObject"]["fileName"]), ("SUCCEEDED", 3, {"done": 250, "total": 250}, {"orders": 250}, "orders.csv"))
    rest = [h.read().decode() for h in held]
    check("the streams end with the end of the run", {(r.count('data-state="succeeded"'), r.rstrip().endswith('"queued"'), h.isclosed()) for r, h in zip(rest, held)}, {(1, False, True)})
    check("and none begins after it", stream(run["id"]).status, 204)
    whole = raw("GET", made["resultObject"]["href"], Authorization=keeper)
    lines = whole.text.split("\r\n")
    check("every order is in the file once, and none of them runs in a spreadsheet", (whole.status, whole.headers["Content-Disposition"], len(lines), len(set(lines)), lines[250]), (200, 'attachment; filename="orders.csv"', 252, 252, "ord_arch00250,'=1+1,1,PLACED"))
    check("which nobody else gets", raw("GET", made["resultObject"]["href"], Authorization=colleague).status, 404)
    check("the page has the file, and listens no more", (f'href="{made["resultObject"]["href"]}"' in shown(run["id"]), "orders:long-run:" in shown(run["id"])), (True, False))
    check("its end is an event, and the audit row names it", rows(f"SELECT count(*) FILTER (WHERE type = 'EVENT' AND payload LIKE '%orders:long-run:run:ended%') || ' ' || count(*) FILTER (WHERE type = 'AUDIT_LOG' AND payload::jsonb->>'entityId' = '{run['id']}' AND payload::jsonb->>'entityType' = 'LongRun') FROM outbox_messages WHERE payload LIKE '%{run['id']}%'"), "1 1")
    pressed = raw("POST", "/desk/orders/archive", "", Authorization=keeper, Content_Type="application/x-www-form-urlencoded")
    second = pressed.headers["Location"].split("/")[-1]
    stopped = raw("POST", f"/ui/long-runs/{second}/cancel", "", Authorization=keeper)
    check("the button starts another, which is stopped on its page", (pressed.status, stopped.status, "data-state=\"queued\"" in stopped.text, do_run(second)[0], json.loads(raw("GET", f"/api/long-runs/{second}", Authorization=keeper).text)["state"]), (303, 200, True, 200, "CANCELLED"))
    mine = [r["id"] for r in json.loads(raw("GET", "/api/long-runs", Authorization=keeper).text)["items"]]
    check("a list of one's own", (mine, json.loads(raw("GET", "/api/long-runs", Authorization=colleague).text)["items"]), ([second, run["id"]], []))
    up, info = {"status": "UP"}, {"informational": True}
    checks = {"database:main": up, "flowcatalyst": {**up, **info}, "outbox": {**up, **info}, "flags": {**up, **info}, "tracing": {**up, **info}, "background:object-stores-upload-cleanup": {**up, **info}, "background:fw-workflows-repair": {**up, **info}, "background:partitions": {**up, **info}, "background:long-runs-repair": {**up, **info}, "background:metering-refusals": {**up, **info}, "background:client-lifecycle-reconcile": {**up, **info}, "client-lifecycle": up, "client-lifecycle-freshness": {**up, **info}, "partitions:fw_long_runs": up,
              **{f"partitions:fw_workflow_{t}": up for t in ("runs", "transitions", "resumes", "attributes")}, "partitions:fw_document_links": up}
    check("the service lives", (raw("GET", "/health/live").status, raw("GET", "/health/live").text), (200, '{"status":"UP"}'))
    checks["http-client:flowcatalyst"] = {"status": "UP", "informational": True}
    check("it is ready, and says of what", until((200, {"status": "UP", "checks": checks})), (200, {"status": "UP", "checks": checks}))
    rows("UPDATE outbox_messages SET created_at = created_at - interval '1 hour' WHERE status = 0")
    for _ in range(80):
        if ready()[1]["status"] != "UP": break
        time.sleep(0.1)
    code, body = ready()
    check("an outbox that nobody empties is said, and the service stays ready", (code, body["status"], body["checks"]["outbox"]["status"], body["checks"]["outbox"]["reason"][:42]), (200, "DEGRADED", "DOWN", "the oldest undelivered outbox row has waite"[:42]))
    rows("UPDATE outbox_messages SET created_at = created_at + interval '1 hour' WHERE status = 0")
    def metrics():
        text = raw("GET", "/metrics", Authorization="Bearer never-kept-metrics").text
        return {line.rsplit(" ", 1)[0]: float(line.rsplit(" ", 1)[1]) for line in text.splitlines() if not line.startswith("#")}
    spent = "Bearer " + token({"aud": ISSUER, "token_use": "api", "scope": "orders:sales:order:*", "clients": ["clt_5:spent"]})
    def spend(): return raw("POST", "/orders", json.dumps({"customer": "Over", "quantity": 1}), Authorization=spent, Content_Type="application/json")
    no = [spend(), spend()]
    detail = json.loads(no[0].text)
    check("a client that used up its quota is told until when", ([r.status for r in no], detail["error"], detail["details"]["meter"], detail["details"]["window"], 900 < int(no[0].headers["Retry-After"]) <= 1000, "quota\"" in no[0].text),
          ([429, 429], "QUOTA_EXCEEDED", "orders:sales:order:placed", "MONTH", True, False))
    check("the platform was asked once for it", [q for q in questions if q["clientCode"] == "spent"], [{"meter": "orders:sales:order:placed", "quantity": 1, "clientCode": "spent"}])
    check("and no order was placed", rows("SELECT count(*) FROM orders WHERE customer = 'Over'"), "0")
    check("every order that was placed is counted once, for its client", rows("SELECT string_agg(o.id || o.client_id, ',' ORDER BY o.id) = (SELECT string_agg((u.payload::jsonb->>'reference') || u.client_id, ',' ORDER BY u.payload::jsonb->>'reference') FROM outbox_messages u WHERE u.type = 'USAGE') FROM orders o WHERE o.id NOT LIKE 'ord_arch%'"), "t")
    rows("UPDATE outbox_messages SET status = 2, error_message = 'METER_NOT_FOUND: no meter' WHERE id = (SELECT min(id) FROM outbox_messages WHERE type = 'USAGE')")
    REFUSED = 'fw_usage_refused_total{meter="orders:sales:order:placed",code="METER_NOT_FOUND"}'
    for _ in range(150):
        if REFUSED in metrics(): break
        time.sleep(0.1)
    check("a record that the platform refused is counted", metrics().get(REFUSED), 1.0)
    RECORDED = 'fw_usage_recorded_total{meter="orders:sales:order:placed"}'
    DONE = 'fw_usecase_runs_total{usecase="place-order",outcome="committed"}'
    # Who the platform has suspended, or never put this service on for, gets nothing.
    def reads(code, **claims): return Browser().ask("GET", "/orders", Authorization="Bearer " + token({"aud": ISSUER, "token_use": "api", "scope": "orders:sales:order:*", "clients": ["clt_x:" + code], **claims}))
    def announce():
        body = json.dumps({"id": "dj_said", "type": "platform:lifecycle:client:changed", "attemptNumber": 1, "data": {"clientId": "clt_archive"}})
        at = str(int(time.time()))
        return raw("POST", "/fc/dispatch/client-lifecycle", body, X_Dispatch_Job_Id="dj_said", X_Event_Type="platform:lifecycle:client:changed", X_Logres_Timestamp=at, X_Logres_Signature=hmac.new(b"whsec", (at + body).encode(), "sha256").hexdigest()).text
    check("a client is served", reads("archive")[0], 200)
    check("one that the platform does not list is not", (reads("stranger")[0], json.loads(reads("stranger")[2])["error"]), (403, "CLIENT_NOT_SERVED"))
    clients["archive"].update(status="SUSPENDED", revision=2)
    check("the platform suspends it", (announce(), reads("archive")[0], json.loads(reads("archive")[2])["error"], reads("archive", tier="ANCHOR")[0]), ('{"ack":true}', 403, "CLIENT_SUSPENDED", 200))
    # Its mailed links go too, by a run of the service.
    rows("INSERT INTO fw_document_links (id, client_id, token_hash, store, object_key, reference, created_at, expires_at, correlation_id) SELECT left(max(id), -1) || CASE right(max(id), 1) WHEN '0' THEN '1' ELSE '0' END, 'archive', sha256('x'), 'photos', 'k', 'r', now(), now() + interval '1 day', 'c' FROM fw_document_links")
    hooks = rows("SELECT run_id FROM fw_clients WHERE client_id = 'archive'")
    check("its links are closed, although it is suspended", (rows("SELECT count(*) FROM fw_document_links WHERE client_id = 'archive'"), do_run(hooks), rows("SELECT count(*) FROM fw_document_links WHERE client_id = 'archive'"), rows("SELECT count(*) FROM fw_document_links")),
          ("1", (200, {"ack": True}, APP + "/fc/dispatch/long-runs"), "0", "1"))
    clients["archive"].update(status="ACTIVE", revision=3)
    check("and lets it back", (announce(), reads("archive")[0]), ('{"ack":true}', 200))
    # Its administrator takes everything along, and again when it leaves.
    taker = "Bearer " + token({"aud": ISSUER, "token_use": "api", "scope": "orders:client:data:export", "clients": ["clt_7:archive"], "sub": "prn_taker"})
    def exported(): return raw("GET", "/api/client-export", Authorization=taker)
    check("who may not cannot export a client", (raw("POST", "/api/client-export", "", Authorization=keeper).status, raw("GET", "/api/client-export", Authorization=keeper).status, exported().status), (403, 403, 404))
    begun = raw("POST", "/api/client-export", "", Authorization=taker)
    taken = json.loads(begun.text)["id"]
    check("who may gets it later", (begun.status, begun.headers["Location"], do_run(taken)[0]), (202, "/api/long-runs/" + taken, 200))
    whole = json.loads(exported().text)
    one = whole["files"][0]
    check("one file, with every order", (whole["run"]["state"], len(whole["files"]), one["hook"], one["name"], one["contentType"]), ("SUCCEEDED", 1, "orders", "orders-1.csv", "text/csv; charset=utf-8"))
    link = raw("GET", "/api/client-export/files/orders/orders-1.csv", Authorization=taker)
    check("its address works for a while, and only whoever may gets it", (link.status, link.headers["Cache-Control"], link.headers["Referrer-Policy"], raw("GET", "/api/client-export/files/orders/manifest.json", Authorization=taker).status, raw("GET", "/api/client-export/files/orders/orders-1.csv", Authorization=keeper).status),
          (302, "private, no-store", "no-referrer", 404, 403))
    got = raw("GET", link.headers["Location"].removeprefix(APP))
    check("and gives the file", (got.status, len(got.text.split("\r\n")), hashlib.sha256(got.text.encode()).hexdigest() == one["sha256"]), (200, int(rows("SELECT count(*) FROM orders WHERE client_id = 'archive'")) + 2, True))
    clients["archive"].update(status="INACTIVE", enabled=False, revision=4, offboarding={"id": "cof_e2e", "announcedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "offboardDate": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + 90 * 86400))})
    check("a client that leaves is refused, but not its export", (announce(), reads("archive")[0], exported().status), ('{"ack":true}', 403, 200))
    last = rows("SELECT latest_export_run_id FROM fw_clients WHERE client_id = 'archive'")
    check("which is made by itself", (last != taken, do_run(last)[0], rows("SELECT state || ' ' || (export_run_id = latest_export_run_id) FROM fw_clients WHERE client_id = 'archive'"), json.loads(exported().text)["run"]["state"]), (True, 200, "OFFBOARDING true", "SUCCEEDED"))
    kept_file = json.loads(exported().text)["files"][0]["key"]
    link = raw("GET", "/api/client-export/files/orders/orders-1.csv", Authorization=taker).headers["Location"].removeprefix(APP)
    del clients["archive"]["offboarding"]
    clients["archive"].update(status="ACTIVE", enabled=True, revision=5)
    check("it stays after all", (announce(), reads("archive")[0], raw("GET", link).status), ('{"ack":true}', 200, 200))
    check("so its files are deleted", (do_run("cleanup", what="client-lifecycle:cleanup", to="client-lifecycle"), raw("GET", link).status, exported().status, kept_file.startswith("clients/archive/exports/" + last)), ((200, {"ack": True}, APP + "/fc/dispatch/client-lifecycle"), 404, 404, True))
    # Operators of the platform see every client; nobody else does.
    def desk(method, path, body="", tier="ANCHOR"):
        r = raw(method, "/api/admin/clients" + path, body, Content_Type="application/json", Authorization="Bearer " + token({"aud": ISSUER, "token_use": "api", "scope": "orders:admin:clients:view orders:admin:clients:manage", "clients": ["clt_8:quiet"], "sub": "prn_desk", **({"tier": tier} if tier else {})}))
        return r.status, json.loads(r.text)
    listed = {c["client"]: c["state"] for c in desk("GET", "")[1]["items"]}
    check("an operator sees the clients", (listed["archive"], len(listed) > 3, desk("GET", "", tier=None)[1]["error"]), ("ACTIVE", True, "FORBIDDEN"))
    check("and compares them with the platform", (desk("POST", "/reconcile")[1]["listed"], desk("POST", "/archive/retry")[1]["error"], desk("POST", "/archive/purge-without-export", '{"confirm":"archive"}')[1]["error"], desk("POST", "/archive/purge-without-export", '{"confirm":"x"}')[0]), (len(clients), "NOTHING_TO_RESTART", "NOTHING_TO_FORCE", 422))
    check("whose near date they confirm with its code", [desk("POST", "/archive/confirm-date", said)[1]["error"] for said in ('{"confirm":"x"}', '{"confirm":"archive"}')], ["CONFIRMATION_MISMATCH", "NOTHING_TO_CONFIRM"])
    # The tables that are cut into partitions hold the rows of every client, so they are for operators too.
    def cut(method, path="", body="", tier="ANCHOR"):
        r = raw(method, "/api/admin/partitions" + path, body, Content_Type="application/json", Authorization="Bearer " + token({"aud": ISSUER, "token_use": "api", "scope": "orders:admin:partitions:view orders:admin:partitions:manage", "clients": ["clt_8:quiet"], "sub": "prn_desk", **({"tier": tier} if tier else {})}))
        return r.status, json.loads(r.text)
    tables = {t["name"]: t for t in cut("GET")[1]["tables"]}
    check("an operator sees the tables with partitions", (len(tables), all(t["healthy"] for t in tables.values()), tables["public.fw_long_runs"]["retention"], cut("GET", tier=None)[1]["error"]), (6, True, {"kind": "DROP", "after": "PT4368H"}, "FORBIDDEN"))
    check("makes partitions for old rows", (cut("POST", "/fw_long_runs/ensure", '{"from":"2020-01-06T00:00:00Z","to":"2020-01-13T00:00:00Z"}'), cut("GET", "/fw_long_runs")[1]["partitions"][0]["position"], cut("GET", "/nothing")[1]["error"]), ((200, {"created": 2, "alreadyDue": 2}), "PAST", "PARTITION_TABLE_NOT_FOUND"))
    check("and lets the old ones go", (cut("POST", "/passes", '{"table":"fw_long_runs"}'), (lambda p: (p["dropped"], p["trigger"], p["actor"]))(cut("GET", "/public.fw_long_runs")[1]["lastPass"])), ((200, {"results": [{"table": "public.fw_long_runs", "created": 0, "dropped": 2, "archived": 0, "failed": []}]}), (2, "MANUAL", "prn_desk")))
    # What the platform keeps for the service, through the operators' API.
    def kept(method, path="", body="", may="view manage reveal"):
        r = raw(method, "/api/admin/platform-config" + path, body, Content_Type="application/json", Authorization="Bearer " + token({"aud": ISSUER, "token_use": "api", "scope": " ".join("orders:admin:platform-config:" + a for a in may.split()), "clients": ["clt_8:quiet"], "sub": "prn_desk"}))
        return r.status, json.loads(r.text) if r.text else None
    secret = json.dumps({"value": "s3cret-e2e", "valueType": "SECRET"})
    check("an operator sets a secret of their client", (lambda s, b: (s, b["value"], b["clientId"]))(*kept("PUT", "/secrets/sftp-password?clientId=quiet", secret)), (200, "***", "quiet"))
    check("and a value for everybody", (kept("PUT", "/mail/sender", '{"value":"a@b.test","valueType":"PLAIN"}')[1]["value"], for_whom), ("a@b.test", ["prn_desk", "prn_desk"]))
    check("the list does not show the secret", [(i["property"], i["value"]) for i in kept("GET")[1]["items"]], [("sftp-password", "***"), ("sender", "a@b.test")])
    check("which is shown when asked for, with a permission of its own", (kept("POST", "/secrets/sftp-password/reveal?clientId=quiet")[1]["value"], kept("POST", "/secrets/sftp-password/reveal?clientId=quiet", may="view manage")[1]["error"]), ("s3cret-e2e", "FORBIDDEN"))
    check("another client's is not theirs", [kept(m, "/secrets/sftp-password" + p + "?clientId=busy", b)[1]["error"] for m, p, b in (("PUT", "", secret), ("DELETE", "", ""), ("POST", "/reveal", ""))], ["CLIENT_FORBIDDEN"] * 3)
    check("it is deleted, once and again", (kept("DELETE", "/secrets/sftp-password?clientId=quiet"), kept("DELETE", "/secrets/sftp-password?clientId=quiet")[0], [k[1] for k in config]), ((204, None), 204, ["sender"]))
    # And in the end it leaves, and everything of it is deleted.
    his = rows("SELECT id FROM orders WHERE client_id = 'archive' ORDER BY id LIMIT 1")
    rows("UPDATE orders SET phone_sealed = NULL WHERE client_id = 'archive'")
    # A workflow of it goes on.
    rows("INSERT INTO fw_workflow_runs (id, client_id, workflow, state, current_state, correlation_id, created_at, updated_at) SELECT max(id) || 'x', 'archive', 'chase-parcel', 'WAITING', 'await-parcel', 'c', now(), now() FROM fw_workflow_runs")
    kept_runs = rows("SELECT count(*) FROM fw_workflow_runs WHERE client_id <> 'archive'")
    clients["archive"].update(status="INACTIVE", enabled=False, revision=6, offboarding={"id": "cof_e2e2", "announcedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "offboardDate": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + 90 * 86400))})
    announce()
    last = rows("SELECT latest_export_run_id FROM fw_clients WHERE client_id = 'archive'")
    kept_orders = rows("SELECT count(*) FROM orders WHERE client_id <> 'archive'")
    def timer(): return do_run("cof_e2e2", what="client-lifecycle:purge", to="client-lifecycle")[:2]
    def standing(): return rows("SELECT state || ' ' || coalesce(failure_code, '-') FROM fw_clients WHERE client_id = 'archive'")
    check("its timer is set for three days before the date, and does nothing earlier", (rows("SELECT ((payload::jsonb->>'scheduledFor')::timestamptz - now()) BETWEEN interval '86 days' AND interval '87 days' FROM outbox_messages WHERE payload LIKE '%client-lifecycle:purge:cof_e2e2%'"), timer(), leaving), ("t", (200, {"ack": True}), []))
    rows("UPDATE fw_clients SET purge_at = now() - interval '1 minute', version = version + 1 WHERE client_id = 'archive'")
    check("nor before the client has its export", (timer(), standing(), leaving), ((200, {"ack": True}), "OFFBOARDING EXPORT_NOT_DONE", []))
    do_run(last)
    check("which has its workflows too", rows("SELECT string_agg(f->>'name', ',' ORDER BY f->>'name') FROM fw_long_runs r, jsonb_array_elements(r.checkpoint->'files') f WHERE r.id = '%s' AND f->>'hook' = 'workflows'" % last), "runs-0000.ndjson")
    twist["claim"] = "CANCELLED"
    check("nor when the platform says no", (timer(), standing(), leaving), ((200, {"ack": True}), "OFFBOARDING CLAIM_REFUSED", [("cof_e2e2/claim", {})]))
    twist["claim"] = "ACCEPTED"
    check("the purge begins", (timer(), standing()), ((200, {"ack": True}), "PURGING -"))
    purge = rows("SELECT run_id FROM fw_clients WHERE client_id = 'archive'")
    check("and deletes everything of this client", (do_run(purge)[0], standing(), rows("SELECT count(*) FROM orders WHERE client_id = 'archive'"), rows("SELECT count(*) FROM orders WHERE client_id <> 'archive'"), rows("SELECT string_agg(kind, ',') FROM fw_long_runs WHERE client_id = 'archive'")), (200, "PURGED -", "0", kept_orders, "client-lifecycle"))
    check("its workflows too", (rows("SELECT count(*) FROM fw_workflow_runs WHERE client_id = 'archive'"), rows("SELECT count(*) FROM fw_workflow_runs")), ("0", kept_runs))
    proof = json.loads(rows("SELECT to_jsonb(p) FROM fw_client_purges p"))
    counts = {f"{h['point']} {h['name']}": h["count"] for h in proof["hooks"]}
    check("which its proof says", (proof["offboarding_id"], proof["purge_run_id"], proof["key_destroyed_at"] is not None, proof["forced_by"], int(counts["on-purge orders"]) >= 250, counts["on-purge workflows"], counts["key data-key"], counts["objects objects:photos:clients/{client}/exports/"]), ("cof_e2e2", purge, True, None, True, 1, 1, 3))
    check("the platform is told", (do_run(proof["id"], what="client-lifecycle:report", to="client-lifecycle")[:2], [p for p, _ in leaving], sorted(leaving[-1][1]), rows("SELECT reported_at IS NOT NULL FROM fw_client_purges")), ((200, {"ack": True}), ["cof_e2e2/claim", "cof_e2e2/claim", "cof_e2e2/report"], ["keyDestroyedAt", "noCopyAfter", "purgeStartedAt", "purgedAt"], "t"))
    check("an operator reads the proof", (lambda d: (d["client"]["state"], [p["id"] for p in d["proofs"]]))(desk("GET", "/archive")[1]), ("PURGED", [proof["id"]]))
    check("nobody of it gets in, not to its export either", (reads("archive")[0], exported().status, reads("archive", tier="ANCHOR")[0]), (403, 403, 403))
    before = [metrics()[name] for name in (DONE, "orders_pieces_total", RECORDED)]
    # Several connections, so several of the service's workers: they share one budget.
    began = time.monotonic()
    with ThreadPoolExecutor(8) as pool:
        got = list(pool.map(lambda _: Browser().ask("POST", "/orders", {"customer": "A", "quantity": 1}, Authorization=placer)[0], range(80)))
    # The budget grows by five a second meanwhile.
    check("a client that places too many orders is stopped", (50 <= got.count(201) <= 51 + 5 * (time.monotonic() - began), got.count(201) + got.count(429)), (True, 80))
    for path in ("/made-up-1", "/made-up-2"): raw("GET", path)
    check("the metrics need their token", [raw("GET", "/metrics", **h).status for h in ({}, {"Authorization": "Bearer x"}, {"Authorization": other})], [401] * 3)
    shown = raw("GET", "/metrics", Authorization="Bearer never-kept-metrics")
    value = metrics().get
    check("and are Prometheus's", (shown.status, shown.headers["Content-Type"]), (200, "text/plain; version=0.0.4; charset=utf-8"))
    check("they count the orders, the pieces, and what the client used", (value(DONE) - before[0], value("orders_pieces_total") - before[1], value(RECORDED) - before[2]), (got.count(201),) * 3)
    check("the limiter's refusals", value('fw_http_rate_limited_total{limiter="place-order"}'), float(got.count(429)))
    check("the database: its connections, and no statement that failed", (value('fw_db_pool_connections{database="main",state="max"}') > 0, value('fw_db_pool_wait_duration_seconds_count{database="main"}') > 80, value('fw_db_query_duration_seconds_count{database="main",query="COMMIT"}') > 50, [k for k in metrics() if "query_errors" in k]), (True, True, True, []))
    check("the flags", (value("fw_tracing_capture_clients"), value("fw_tracing_capture_all"), value('fw_flags_evaluations_total{flag="orders.parcel-photos",reason="CLIENT_OVERRIDE"}') >= 2), (1.0, 0.0, True))
    check("the mails", value('fw_mail_messages_total{type="orders:sales:order:confirmation"}'), 1.0)
    check("and unknown paths as one", value('fw_http_server_requests_total{method="GET",route="<unmatched>",status="404"}'), 3.0)
    check("another client is not", Browser().ask("POST", "/orders", {"customer": "A", "quantity": 1}, Authorization=other)[0], 201)
    tries = [Browser().ask("GET", "/auth/login")[0] for _ in range(21)]
    check("sign-in attempts are limited", tries[-1], 429)
    unscoped = {"aud": ISSUER, "token_use": "api", "clients": ["clt_8:quiet"], "sub": "prn_unscoped"}
    roles_only = ["Bearer " + token({**unscoped, "roles": r}) for r in (["other:clerk"], ["other:clerk"], [])]
    check("roles that are not mapped give nothing", [raw("GET", "/orders", Authorization=t).status for t in roles_only], [403] * 3)
finally:
    service.terminate()
    check("it stops cleanly", service.wait(20), 0)
told = [s for _, _, spans in batches[1:] for s in spans]
def spans_of(id):
    """The spans of a trace, each as its name and its parent's."""
    mine = [s for s in told if s["traceId"] == id]
    names = {s["spanId"]: s["name"] for s in mine}
    return [s["name"] + (" < " + names[s["parentSpanId"]] if s.get("parentSpanId") in names else "") for s in mine]
check("the collector is told who sends", (batches[0][0], [a["value"]["stringValue"] for a in batches[0][1] if a["key"] in ("service.name", "deployment.environment.name")]), ("never-kept-key", ["orders", "local"]))
check("a batch that it refused is sent again", batches[0][2] == batches[1][2], True)
check("the trace that was asked for: a request, its use case, its statements", [x for x in spans_of(asked[1]) if not x.startswith("db ")] + [x for x in spans_of(asked[1]) if "COMMIT" in x],
      ["usecase place-order < POST /orders", "POST /orders", "db COMMIT < usecase place-order"])
check("the trace of a client that is watched", "usecase place-order < POST /orders" in spans_of(captured[1]), True)
check("the trace of a delivery", [x for x in spans_of("a" * 32) if not x.startswith("db ")], ["usecase ship-order < dispatch warehouse:shipping:parcel:sent", "dispatch warehouse:shipping:parcel:sent < POST /fc/dispatch", "POST /fc/dispatch"])
check("a job is a trace of its own, linked to the firing that is kept", [([x["traceId"] for x in s.get("links", [])], s["traceId"] != "b" * 32, spans_of(s["traceId"])) for s in told if s["name"] == "job orders-summary"],
      [(["b" * 32], True, ["db SELECT < job orders-summary", "job orders-summary"])])
check("a statement says which database it asked", {tuple(sorted(a["key"] for a in s["attributes"] if a["key"] in ("fw.db.instance", "db.namespace", "server.address"))) for s in told if s["name"].startswith("db ")}, {("db.namespace", "fw.db.instance", "server.address")})
check("the others are not sent, unless they failed", [s["name"] for s in told if s["traceId"] == trace], [])
check("nothing of an order, a mail or a person is in a span", [w for w in ("Asked", "Seen", "Once", "Traced", "Ada", "@", "eyJ", "s3cret", "never-kept", traced) if w in json.dumps(told)], [])
log.seek(0)
text = log.read()
check("a mail that failed is in the log, without its recipient", ("the server answered 550" in text, "refused@example.com" in text), (True, False))
check("and one that bounced, by its reference", ("the mail about order:ord_lost cannot be delivered" in text, "lost@example.com" in text), (True, False))
check("and the log says why, once", text.count("gives no permissions here"), 1)
check("a setting under its older name is read, and said once by each of the two that ran", text.count("FLOWCATALYST_CLIENT_ID is an older name; set LOGRES_CLIENT_ID instead"), 2)
check("no secret, token or code is in the log", [s for s in ("s3cret", "eyJ", "never-kept", "code=ey", "PRIVATE") if s in text], [])
if failures: print(text[-4000:])
sys.exit(1 if failures else 0)
