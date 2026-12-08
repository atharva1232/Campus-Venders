"""Browser test: website features that match the mobile app (real server/index.js on the
in-memory stand-in). Usage:
  PORT=10088 ADMIN_EMAIL=boss@gmail.com node test/e2e-server.js > /tmp/parity.log &
  python3 test/e2e_app_parity.py http://127.0.0.1:10088 /tmp/parity.log [chrome]"""
import json, os, re, sys, time, urllib.request, urllib.parse
from playwright.sync_api import sync_playwright

BASE, LOG = sys.argv[1], sys.argv[2]
CHROME = sys.argv[3] if len(sys.argv) > 3 else None
SHOTS = os.environ.get("SHOTS", "/tmp/parity-shots"); os.makedirs(SHOTS, exist_ok=True)
checks, errors = [], []
def check(name, ok, detail=""):
    checks.append((name, bool(ok))); print(("PASS " if ok else "FAIL ") + name, ("· " + str(detail)[:160]) if detail and not ok else "")
def api(m, p, body=None, tok=None, vt=None, form=None):
    h = {"content-type": "application/json"}
    if tok: h["authorization"] = "Bearer " + tok
    if vt: h["x-vendor-token"] = vt
    data = json.dumps(body).encode() if body is not None else None
    if form is not None: h["content-type"] = "application/x-www-form-urlencoded"; data = urllib.parse.urlencode(form).encode()
    try:
        with urllib.request.urlopen(urllib.request.Request(BASE + p, method=m, headers=h, data=data)) as r:
            t = r.read().decode();
            try: return json.loads(t)
            except Exception: return {"html": t, "status": r.status}
    except urllib.error.HTTPError as e:
        t = e.read().decode()
        try: return {**json.loads(t), "status": e.code}
        except Exception: return {"error": t[:200], "status": e.code}
def log_after(pattern, since):
    for _ in range(30):
        txt = open(LOG).read()[since:]
        m = re.findall(pattern, txt)
        if m: return m[-1]
        time.sleep(0.3)
    return None
def signup(email, name, phone):
    d = api("POST", "/api/mobile/auth/send-code", {"email": email, "details": {"name": name, "cls": "CSE 1st yr", "phone": phone}})
    v = api("POST", "/api/mobile/auth/verify", {"email": email, "code": d.get("devCode")})
    if v.get("pendingToken"): v = api("POST", "/api/mobile/auth/finish", {"pendingToken": v["pendingToken"], "name": name, "cls": "CSE 1st yr", "phone": phone})
    return v.get("token")

with sync_playwright() as p:
    b = p.chromium.launch(executable_path=CHROME, args=["--no-sandbox"]) if CHROME else p.chromium.launch()
    def newpage(w=1280, h=900, mobile=False):
        pg = b.new_context(viewport={"width": w, "height": h}, is_mobile=mobile).new_page()
        pg.on("pageerror", lambda e: errors.append("pageerror: " + str(e)))
        pg.on("console", lambda m: m.type == "error" and "fonts" not in m.text and "40" not in m.text and "status of 503" not in m.text and errors.append("console: " + m.text))
        return pg
    g = newpage(); g.goto(BASE + "/"); g.wait_for_selector(".welcome")
    check("guest welcome like the app", "Your campus, within reach." in g.inner_text(".welcome"))
    check("feature carousel has 3 slides", g.locator(".slide").count() == 3)
    check("4 service cards incl. track order", g.locator(".svc").count() == 4)
    g.screenshot(path=f"{SHOTS}/1-home-guest.png")
    g.click("[data-lang='hi']"); g.wait_for_timeout(300)
    check("Hindi switches the home copy", "कैंपस सेवाएँ" in g.inner_text("main"))
    g.reload(); g.wait_for_selector(".langbar")
    check("language remembered after reload", g.locator("[data-lang='hi'].on").count() == 1)
    g.click("[data-lang='kn']"); g.wait_for_timeout(200)
    check("Kannada works too", "ಕ್ಯಾಂಪಸ್ ಸೇವೆಗಳು" in g.inner_text("main"))
    g.click("[data-lang='en']")
    g.click(".svc[href='#/explore/printing']"); g.wait_for_selector("#grid")
    names = g.locator(".vcard h3").all_inner_texts()
    check("Print & Xerox service filters shops", names and all(re.search(r"print|xerox", n, re.I) for n in names), names)

    # merchant applies (website form) → admin approves from the emailed link → Gmail-code login
    since = len(open(LOG).read())
    g.goto(BASE + "/#/dashboard/new"); g.wait_for_selector("#newShop")
    g.fill("#newShop [name=name]", "Parity Tiffin"); g.fill("#newShop [name=category]", "Food"); g.fill("#newShop [name=location]", "Gate 2")
    g.fill("#newShop [name=phone]", "9876501234"); g.fill("#newShop [name=ownerEmail]", "owner.parity@gmail.com")
    g.click("#newShop button[type=submit]"); g.wait_for_selector("text=Application received")
    check("shop application submitted for admin review", True)
    approve = log_after(r"Approve: (\S+)", since)
    check("admin review link emailed (dev log)", approve, "no link in log")
    path = approve.replace("http://127.0.0.1:10088", "").replace(BASE, "") if approve else ""
    q = urllib.parse.parse_qs(urllib.parse.urlparse(approve).query) if approve else {}
    r = api("POST", urllib.parse.urlparse(approve).path, form={"token": q.get("token", [""])[0], "action": "approved"}) if approve else {}
    check("admin approves the shop", "html" in r and "approv" in r["html"].lower(), r)
    g.goto(BASE + "/#/dashboard"); g.wait_for_selector("#vlogin")
    g.fill("#vlogin [name=shop]", "Parity Tiffin"); g.fill("#vlogin [name=email]", "owner.parity@gmail.com")
    g.click("#vlogin button.primary"); g.wait_for_selector("#vlogin [name=code]")
    code = re.search(r"\d{6}", g.inner_text("#vlogin")).group(0)
    g.fill("#vlogin [name=code]", code); g.click("#vlogin button.primary"); g.wait_for_selector(".helper", timeout=15000)
    check("merchant Gmail-code sign-in opens the dashboard", "Parity Tiffin" in g.inner_text("main"))
    VT = g.evaluate("localStorage.getItem('cvd_vendor_token')"); SID = g.evaluate("location.hash.split('/')[2]")
    api("PUT", "/api/vendor/me", {"status": "open", "menu": [{"id": "idli", "name": "Idli Vada", "price": 40, "inStock": True, "cat": "Breakfast"}, {"id": "dosa", "name": "Masala Dosa", "price": 60, "inStock": True, "cat": "Breakfast"}]}, vt=VT)

    # student orders with the app's endpoint, cancels, gets a warning, fee shown next time
    stu = signup("riya.parity@gmail.com", "Riya Menon", "9123400001")
    s = newpage(); s.goto(BASE + "/"); s.evaluate(f"localStorage.setItem('cvd_student_token', {json.dumps(stu)})"); s.reload()
    s.wait_for_selector(".greet"); check("signed-in greeting 'Hi, Riya'", "Hi, Riya" in s.inner_text(".greet"))
    s.goto(BASE + f"/#/vendor/{SID}"); s.wait_for_selector(".menu"); s.click("[data-qty='dosa']"); s.click(".cartbar .btn")
    s.wait_for_selector("#checkout"); s.click("#checkout button[type=submit]"); s.wait_for_selector(".token-card")
    oid = s.evaluate("location.hash.split('/')[2]")
    check("order placed through /api/mobile/orders", oid.startswith("mo-"), oid)
    s.click("#cancelOrder"); s.click(".modal [data-m='1']"); s.wait_for_timeout(1200)
    check("student can cancel before acceptance", "cancelled this order" in s.inner_text("main"), s.inner_text("main")[:200])
    s.goto(BASE + "/#/account"); s.wait_for_selector(".trust")
    tt = s.inner_text(".trust")
    check("trust score panel like the app", "Your trust score" in tt and "1 cancelled" in tt and "Warnings: 1" in tt, tt)
    check("privacy and delete-account links", s.locator("a[href$='/api/mobile/privacy']").count() >= 1 and s.locator("a[href$='/api/mobile/delete-account']").count() == 1)
    check("privacy page served on the website", "App privacy" in api("GET", "/api/mobile/privacy").get("html", ""))
    check("delete-account page served on the website", "Delete your student account" in api("GET", "/api/mobile/delete-account").get("html", ""))
    s.screenshot(path=f"{SHOTS}/2-account-trust.png", full_page=True)
    s.goto(BASE + f"/#/vendor/{SID}"); s.wait_for_selector(".menu"); s.click("[data-qty='idli']"); s.click(".cartbar .btn"); s.wait_for_selector("#checkout")
    check("checkout warns about the 5% fee", "5% fee" in s.inner_text("#checkout"))
    s.click("#checkout button[type=submit]"); s.wait_for_selector(".token-card")
    check("order shows the warning fee line", "Warning fee for the shop (5%)" in s.inner_text("main"))
    oid2 = s.evaluate("location.hash.split('/')[2]")

    # merchant sees customer trust and bonus, then marks a missed pickup
    g.goto(BASE + f"/#/dashboard/{SID}"); g.wait_for_selector(".order", timeout=15000)
    ot = g.inner_text(".list")
    check("merchant sees customer trust", "Customer trust:" in ot and "1 cancelled" in ot, ot[:200])
    check("merchant sees the 5% bonus", "includes 5% merchant bonus" in ot)
    api("PUT", f"/api/mobile/vendor/orders/{oid2}", {"status": "accepted"}, vt=VT); api("PUT", f"/api/mobile/vendor/orders/{oid2}", {"status": "ready"}, vt=VT)
    g.reload(); g.wait_for_selector("[data-tab='ready']"); g.click("[data-tab='ready']"); g.wait_for_selector("[data-noshow]")
    g.click("[data-noshow]"); g.click(".modal [data-m='1']"); g.wait_for_timeout(1200)
    me = api("GET", "/api/sync", tok=stu)["me"]
    check("missed pickup records warning 2 (app rule)", me["strikes"] == 2 and me["warningFeePercent"] == 10, me)
    g.screenshot(path=f"{SHOTS}/3-merchant-dashboard.png", full_page=True)

    # shop helper (local answers without the Qwen key)
    speech_calls = [0]
    g.on("request", lambda r: "/assistant/speech" in r.url and speech_calls.__setitem__(0, speech_calls[0] + 1))
    g.fill("#hq", "today's sales"); g.click("#hask"); g.wait_for_selector(".helper-reply", timeout=15000)
    check("shop helper answers", len(g.inner_text(".helper-reply")) > 5, g.inner_text(".helper-reply"))
    g.fill("#hq", "menu"); g.click("#hask"); g.wait_for_timeout(1500)
    check("server voice asked only once when not configured", speech_calls[0] == 1, speech_calls[0])
    g.click("[data-lang-h='hi']"); g.wait_for_timeout(300)
    check("helper switches to Hindi", "आवाज़ से दुकान चलाएँ" in g.inner_text(".helper"))
    g.click("[data-lang-h='en']")

    # team feedback emailed like the app
    s.goto(BASE + "/#/about"); s.wait_for_selector("#teamFb")
    since = len(open(LOG).read())
    s.fill("#teamFb textarea", "The website now matches the app. Nice work!"); s.click("#teamFb button"); s.wait_for_timeout(800)
    check("team feedback emailed to admin", log_after(r"Email to boss@gmail.com", since))

    m = newpage(390, 844, True); m.goto(BASE + "/"); m.wait_for_selector(".welcome")
    for route in ["/#/", "/#/explore/food", "/#/dashboard", "/#/about"]:
        m.goto(BASE + route); m.wait_for_timeout(700)
        check("phone layout fits: " + route, not m.evaluate("document.documentElement.scrollWidth > innerWidth + 1"))
    m.goto(BASE + "/"); m.wait_for_timeout(500); m.screenshot(path=f"{SHOTS}/4-phone-home.png")
    b.close()
check("no browser errors", not errors, "; ".join(errors)[:300])
print(f"\n{sum(ok for _, ok in checks)}/{len(checks)} checks passed")
sys.exit(0 if all(ok for _, ok in checks) else 1)
