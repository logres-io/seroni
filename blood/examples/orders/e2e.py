#!/usr/bin/env python3
"""Runs the built orders service against a stand-in platform that signs real RS256 tokens.

    python3 e2e.py ./orders-service postgres://user:password@127.0.0.1:5432/an_empty_database?sslmode=disable

Needs openssl. Exits 1 when a check fails.
"""
import base64, hashlib, hmac, http.client, http.server, json, os, subprocess, sys, tempfile, threading, time
from urllib.parse import parse_qs, urlencode, urlsplit

BINARY, DATABASE = os.path.abspath(sys.argv[1]), sys.argv[2]
PORT, PLATFORM = 18080, 18099
ISSUER, APP = f"http://127.0.0.1:{PLATFORM}", f"http://127.0.0.1:{PORT}"
work = tempfile.TemporaryDirectory()
KEY = os.path.join(work.name, "key.pem")
subprocess.run(["openssl", "genrsa", "-out", KEY, "2048"], check=True, capture_output=True)
b64 = lambda raw: base64.urlsafe_b64encode(raw).rstrip(b"=").decode()
modulus = subprocess.run(["openssl", "rsa", "-in", KEY, "-noout", "-modulus"], check=True, capture_output=True, text=True).stdout.strip().split("=")[1]


def token(claims):
    now = int(time.time())
    body = {"iss": ISSUER, "iat": now, "exp": now + 600, "sub": "prn_ada", "type": "USER", "tier": "CLIENT", "clients": ["clt_1:acme"], **claims}
    signed = b64(b'{"alg":"RS256","kid":"k1"}') + "." + b64(json.dumps(body).encode())
    return signed + "." + b64(subprocess.run(["openssl", "dgst", "-sha256", "-sign", KEY], input=signed.encode(), check=True, capture_output=True).stdout)


codes, seen, reports, synced = {}, [], [], []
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
        if self.path == "/keys":
            return self.answer(200, {"keys": [{"kty": "RSA", "kid": "k1", "use": "sig", "alg": "RS256", "n": b64(bytes.fromhex(modulus)), "e": "AQAB"}]})
        self.answer(404, {})

    def do_POST(self):
        if self.path.startswith("/api/scheduled-jobs/"):
            reports.append((self.path.removeprefix("/api/scheduled-jobs/instances/"), json.loads(self.rfile.read(int(self.headers["Content-Length"]))), self.headers["Authorization"][:10]))
            return self.answer(500 if len(reports) == 1 else 200, {})
        if self.path.startswith("/api/applications/"):
            synced.append((self.path, json.loads(self.rfile.read(int(self.headers["Content-Length"]))), self.headers["Authorization"][:10]))
            return self.answer(403 if "/docs/" in self.path or twist.get("deny") in self.path.split("/") else 200, {"created": 1, "error": "FORBIDDEN", "message": "no"})
        form = {k: v[0] for k, v in parse_qs(self.rfile.read(int(self.headers["Content-Length"])).decode()).items()}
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


def check(what, got, want):
    print(("ok   " if got == want else "FAIL ") + what + ("" if got == want else f": {got!r}, not {want!r}"))
    if got != want: failures.append(what)


env = {**os.environ, "APP_ENV": "local", "HTTP_PORT": str(PORT), "DATABASE_INSTANCES_MAIN_URL": DATABASE, "AUTH_ISSUER": ISSUER,
       "AUTH_CLIENT_ID": "app-1", "AUTH_CLIENT_SECRET": "s3cret/+", "AUTH_PUBLIC_BASE_URL": APP, "AUTH_PROXIES": "0", "LOGRES_CLIENT_ID": "svc-1", "LOGRES_CLIENT_SECRET": "own", "LOGRES_RECEIVERS_SIGNING_SECRET": "whsec",
       "HTTP_CORS_ALLOWED_ORIGINS": "https://pages.test"}
log = open(os.path.join(work.name, "log"), "w+")
service = subprocess.Popen([BINARY], env=env, cwd=work.name, stdout=log, stderr=log)
try:
    for _ in range(100):
        try:
            if Browser().ask("GET", "/health")[0] == 200: break
        except OSError: time.sleep(0.1)
    same = {"Sec_Fetch_Site": "same-origin"}
    ada = Browser()
    check("a page without a session goes to the sign-in", ada.ask("GET", "/orders", Sec_Fetch_Mode="navigate")[:2], (302, "/auth/login?returnTo=%2Forders"))
    back, asked = ada.start()
    check("the sign-in completes and returns", ada.ask("GET", back)[:2], (302, "/orders"))
    form, basic = seen[-1]
    check("the secret goes in the header, form-encoded", basic, "Basic " + base64.b64encode(b"app-1:s3cret%2F%2B").decode())
    session = json.loads(ada.ask("GET", "/auth/session")[2])
    check("the session is hers", (session["authenticated"], session["principal"]["id"], session["client"], session["permissions"]), (True, "prn_ada", "acme", ["orders:order:*"]))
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

    bearer = "Bearer " + token({"aud": ISSUER, "token_use": "api", "scope": "orders:order:read"})
    check("a bearer token still reads", Browser().ask("GET", "/orders", Authorization=bearer)[0], 200)
    check("and may not write", Browser().ask("POST", "/orders", {"customer": "A", "quantity": 1}, Authorization=bearer)[0], 403)

    def raw(method, path, body=None, **headers):
        c = http.client.HTTPConnection("127.0.0.1", PORT, timeout=15)
        c.request(method, path, body, {k.replace("_", "-"): v for k, v in headers.items()})
        r = c.getresponse()
        r.text = r.read().decode()
        c.close()
        return r

    pre = raw("OPTIONS", "/orders", Origin="https://pages.test", Access_Control_Request_Method="POST")
    check("a preflight from an allowed origin", (pre.status, pre.headers["Access-Control-Allow-Origin"], pre.headers["Access-Control-Max-Age"]), (204, "https://pages.test", "600"))
    check("no credentials for it", pre.headers["Access-Control-Allow-Credentials"], None)
    check("nothing for another origin", raw("OPTIONS", "/orders", Origin="https://evil.test", Access_Control_Request_Method="POST").headers["Access-Control-Allow-Origin"], None)
    placer = "Bearer " + token({"aud": ISSUER, "token_use": "api", "scope": "orders:order:*", "clients": ["clt_9:busy"]})
    from concurrent.futures import ThreadPoolExecutor
    other = "Bearer " + token({"aud": ISSUER, "token_use": "api", "scope": "orders:order:*", "clients": ["clt_8:quiet"]})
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
    def deliver(job, order, secret="whsec", kind="warehouse:shipping:parcel:sent"):
        body = json.dumps({"id": job, "type": kind, "attemptNumber": 1, "correlationId": "corr-9", "clientId": "clt_8", "clientCode": "quiet", "data": {"orderId": order}})
        at = str(int(time.time()))
        mark = hmac.new(secret.encode(), (at + body).encode(), "sha256").hexdigest()
        return raw("POST", "/fc/dispatch", body, X_Dispatch_Job_Id=job, X_Event_Type=kind, X_Logres_Client="clt_8:quiet", X_Logres_Signature=mark, X_Logres_Timestamp=at)
    def order_of(id): return json.loads(raw("GET", "/orders/" + id, Authorization=other).text)
    check("a forged delivery is refused", (deliver("dj_1", placed, secret="guess").status, order_of(placed)["status"]), (401, "PLACED"))
    twist["own"] = "USER"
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
    def fire(instance, code="orders-summary", secret="whsec"):
        body = json.dumps({"jobId": "sj_1", "jobCode": code, "instanceId": instance, "firedAt": "2026-10-09T12:00:00Z", "triggerKind": "MANUAL", "tracksCompletion": True})
        at = str(int(time.time()))
        return raw("POST", "/fc/scheduled-jobs", body, X_Logres_Signature=hmac.new(secret.encode(), (at + body).encode(), "sha256").hexdigest(), X_Logres_Timestamp=at)
    check("a forged firing and an unknown job are refused", (fire("i0", secret="guess").status, fire("i0", code="other").status), (401, 404))
    check("a firing is answered before it runs", (fire("i1").status, len(reports)), (202, 0))
    for _ in range(60):
        if len(reports) == 2: break
        time.sleep(0.1)
    check("its end is reported, again when the platform failed", [(r[0], r[1]["status"], r[2]) for r in reports], [("i1/complete", "SUCCESS", "Bearer eyJ")] * 2)
    check("with the job's own result", (reports[-1][1]["result"]["SHIPPED"], reports[-1][1]["result"]["CANCELLED"] > 0), (1, True))
    def sync(*more, **changed):
        r = subprocess.run([BINARY, "sync", *more], env={**env, "LOGRES_SUBSCRIPTION_TARGET_BASE_URL": APP, **changed}, cwd=work.name, capture_output=True, text=True, timeout=30)
        return r.returncode, r.stderr
    code, said = sync("--dry-run")
    check("a dry run sends nothing", (code, synced, "SUBSCRIPTIONS would send 1: parcel-sent" in said), (0, [], True))
    code, said = sync()
    check("sync sends each kind once", (code, [s[0].split("/")[4] for s in synced]), (0, ["roles", "event-types", "connections", "subscriptions", "scheduled-jobs"]))
    check("with this service as the target", (synced[3][1]["subscriptions"][0]["target"], synced[4][1]["jobs"][0]["targetUrl"]), (APP + "/fc/dispatch", APP + "/fc/scheduled-jobs"))
    synced.clear()
    twist["deny"] = "event-types"
    code, said = sync()
    check("a kind that is refused fails the sync, after the others", (code, len(synced), "EVENT_TYPES FAILED 403 FORBIDDEN no" in said), (1, 5, True))
    check("a path without an address is refused", sync(LOGRES_SUBSCRIPTION_TARGET_BASE_URL="")[0], 1)
    # Several connections, so several of the service's workers: they share one budget.
    with ThreadPoolExecutor(8) as pool:
        got = list(pool.map(lambda _: Browser().ask("POST", "/orders", {"customer": "A", "quantity": 1}, Authorization=placer)[0], range(80)))
    check("a client that places too many orders is stopped", (50 <= got.count(201) <= 55, got.count(201) + got.count(429)), (True, 80))
    check("another client is not", Browser().ask("POST", "/orders", {"customer": "A", "quantity": 1}, Authorization=other)[0], 201)
    tries = [Browser().ask("GET", "/auth/login")[0] for _ in range(21)]
    check("sign-in attempts are limited", tries[-1], 429)
finally:
    service.terminate()
    check("it stops cleanly", service.wait(20), 0)
log.seek(0)
text = log.read()
check("no secret, token or code is in the log", [s for s in ("s3cret", "eyJ", "never-kept", "code=ey", "PRIVATE") if s in text], [])
if failures: print(text[-4000:])
sys.exit(1 if failures else 0)
