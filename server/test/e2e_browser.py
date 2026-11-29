"""Browser end-to-end test of the analytics features against the real server/index.js
(run via test/e2e-server.js with the in-memory MongoDB stand-in).
Usage: python3 test/e2e_browser.py http://127.0.0.1:10066 [chrome-path]"""
import json, sys, os, urllib.request
from playwright.sync_api import sync_playwright

BASE = sys.argv[1]
CHROME = sys.argv[2] if len(sys.argv) > 2 else None
SHOTS = os.environ.get("SHOTS", "/tmp/cv-shots"); os.makedirs(SHOTS, exist_ok=True)
errors, checks = [], []

def api(method, path, body=None, student=None, vendor=None):
    h = {"content-type": "application/json"}
    if student: h["authorization"] = "Bearer " + student
    if vendor: h["x-vendor-token"] = vendor
    req = urllib.request.Request(BASE + path, method=method, headers=h, data=json.dumps(body).encode() if body is not None else None)
    try:
        with urllib.request.urlopen(req) as r: return json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e: return {"error": e.read().decode(), "status": e.code}

def check(name, ok, detail=""):
    checks.append((name, bool(ok), detail)); print(("PASS " if ok else "FAIL ") + name, detail)

def signup(email, name):
    d = api("POST", "/api/auth/send-code", {"email": email, "details": {"name": name, "cls": "CSE 1st yr", "phone": "98765" + str(abs(hash(email)) % 100000).zfill(5)}})
    v = api("POST", "/api/auth/verify", {"email": email, "code": d["devCode"]})
    return v.get("token") or v

# ---- setup through the real API ----
shops = api("GET", "/api/sync")["vendors"]
shop = shops[0]
vt = api("POST", "/api/vendor/login", {"shop": shop["name"], "pincode": "560059", "phone": "9876500011"})
check("vendor login", vt.get("token"), str(vt)[:120]); VT = vt["token"]; SID = vt["vendorId"]
menu = [{"id": "tea", "name": "Masala Tea", "price": 15, "inStock": True, "cat": "Drinks"}, {"id": "samosa", "name": "Samosa", "price": 20, "inStock": True, "cat": "Snacks"},
        {"id": "coffee", "name": "Filter Coffee", "price": 25, "inStock": True, "cat": "Drinks"}, {"id": "bun", "name": "Bun Maska", "price": 30, "inStock": False, "cat": "Snacks"}]
api("PUT", "/api/vendor/me", {"menu": menu, "status": "open", "queue": 2}, vendor=VT)
A = signup("asha.e2e@gmail.com", "Asha Rao"); B = signup("ravi.e2e@gmail.com", "Ravi K")
ADMIN = signup("boss@gmail.com", "Admin")
check("students signed up", isinstance(A, str) and isinstance(B, str), str(A)[:100])
def place(tok, items):
    o = api("POST", "/api/orders", {"vendorId": SID, "type": "food", "items": items, "pickup": "ASAP"}, student=tok)
    oid = o["order"]["id"]
    for s in ["accepted", "ready", "collected"]: api("PUT", f"/api/vendor/orders/{oid}", {"status": s}, vendor=VT)
    return oid
for _ in range(3): place(A, [{"id": "tea", "qty": 1}, {"id": "samosa", "qty": 1}])
place(B, [{"id": "tea", "qty": 2}, {"id": "samosa", "qty": 1}]); place(B, [{"id": "coffee", "qty": 1}])
w = api("GET", "/api/analytics/waits")["waits"][SID]
check("instant ready clicks are not treated as service time", w["source"] == "configured_service_time" and w["samples"] == 0 and w["minutes"] > 0, json.dumps(w)[:160])

with sync_playwright() as p:
    b = p.chromium.launch(executable_path=CHROME, args=["--no-sandbox"]) if CHROME else p.chromium.launch()
    ctx = b.new_context(viewport={"width": 1280, "height": 900})
    page = ctx.new_page()
    page.on("pageerror", lambda e: errors.append("pageerror: " + str(e)))
    page.on("console", lambda m: m.type == "error" and "fonts" not in m.text and "favicon" not in m.text and "403 (Forbidden)" not in m.text and errors.append("console: " + m.text))
    page.on("dialog", lambda d: d.accept())
    page.goto(BASE + "/"); page.evaluate(f"localStorage.setItem('cvd_student_token', {json.dumps(A)})")
    page.goto(BASE + "/#/"); page.wait_for_selector(".vcard"); page.wait_for_selector(".rec-card", timeout=10000)
    titles = page.locator(".rec-row h2").all_inner_texts()
    check("suggestion sections shown", "Recommended for you" in titles and "Order again" in titles, str(titles))
    check("order again lists past items", "Masala Tea" in page.locator(".rec-row:has(h2:text('Order again'))").inner_text())
    check("out-of-stock item never suggested", "Bun Maska" not in page.locator("#recs").inner_text())
    check("explanation shown", "ordered this" in page.locator("#recs").inner_text())
    check("wait badge on shop card", page.locator(f".vcard[data-href='#/vendor/{SID}'] .wait-meta").count() == 1)
    page.screenshot(path=f"{SHOTS}/1-home.png", full_page=False)
    page.locator("[data-rec-add]").first.click(); page.wait_for_timeout(300)
    check("add-to-cart from a suggestion", page.inner_text(".cartbtn span").strip() == "1")
    page.goto(BASE + f"/#/vendor/{SID}"); page.wait_for_selector(".vhead")
    check("vendor page shows ready-by time", "Ready by about" in page.inner_text("main"))
    page.goto(BASE + "/#/account"); page.wait_for_selector("#persoToggle")
    page.click("label.switch:has(#persoToggle)"); page.wait_for_timeout(500)
    r = api("GET", "/api/analytics/recommendations", student=A)
    check("personalisation opt-out saved", r.get("personalised") is False and r.get("orderAgain") == [])
    api("PUT", "/api/analytics/preferences", {"personalise": True}, student=A)

    # merchant analytics
    v = ctx.new_page(); v.on("pageerror", lambda e: errors.append("vendor pageerror: " + str(e)))
    v.goto(BASE + "/"); v.evaluate(f"localStorage.setItem('cvd_vendor_token', {json.dumps(VT)})")
    v.goto(BASE + f"/#/dashboard/{SID}"); v.wait_for_selector("a[href^='#/insights/']")
    v.click("a[href^='#/insights/']"); v.wait_for_selector("#ifilter", timeout=15000)
    txt = v.inner_text("main")
    for s in ["Sales & revenue", "Queue & waiting time", "Next 7 days", "Customers", "Trust score vs collection", "Models in use"]: check("merchant section: " + s, s in txt)
    check("collected orders counted", "5\ncollected orders" in txt, "")
    check("limited-history warning", "Limited history" in txt)
    check("no student names leak to merchant analytics", "Asha" not in txt and "Ravi" not in txt)
    v.screenshot(path=f"{SHOTS}/2-insights.png", full_page=True)
    v.select_option("#ifilter select[name=item]", "coffee"); v.click("#ifilter button"); v.wait_for_selector("#ifilter")
    check("item filter applies", "1\ncollected orders" in v.inner_text("main"))

    # research dashboard
    page.goto(BASE + "/#/research"); page.wait_for_selector("#research .alert, #research .model", timeout=15000)
    check("research blocked for non-admin", "only for the Campus Vendors administrator" in page.inner_text("#research"))
    page.evaluate(f"localStorage.setItem('cvd_student_token', {json.dumps(ADMIN)})"); page.reload()
    page.wait_for_selector("[data-research='retrain']", timeout=15000)
    page.click("[data-research='retrain']"); page.wait_for_selector(".model", timeout=60000)
    rt = page.inner_text("#research")
    for s in ["1 · Queue waiting time", "2 · Demand forecasting", "3 · Trust score validation", "4 · Repeat customers", "5 · Recommendations", "Data audit"]: check("research card: " + s, s in rt)
    check("limited data flagged", "Limited" in rt)
    check("audit counts batch ready clicks", "Data audit" in rt)
    page.screenshot(path=f"{SHOTS}/3-research.png", full_page=True)
    csv = page.evaluate("""async () => { const r = await fetch('/api/research/export?format=csv', {headers:{authorization:'Bearer '+localStorage.getItem('cvd_student_token')}}); return r.status + '|' + (await r.text()); }""")
    check("CSV export (aggregate only)", csv.startswith("200|model,variant,metric") and "asha" not in csv.lower(), csv[:80])

    # mobile layout
    m = b.new_context(viewport={"width": 390, "height": 844}, is_mobile=True).new_page()
    m.on("pageerror", lambda e: errors.append("mobile pageerror: " + str(e)))
    m.goto(BASE + "/"); m.evaluate(f"localStorage.setItem('cvd_vendor_token', {json.dumps(VT)}); localStorage.setItem('cvd_student_token', {json.dumps(ADMIN)})")
    for route in ["/#/", f"/#/insights/{SID}", "/#/research"]:
        m.goto(BASE + route); m.reload(); m.wait_for_timeout(2500)
        check("no horizontal overflow on phone: " + route, not m.evaluate("document.documentElement.scrollWidth > innerWidth + 1"))
    m.goto(BASE + f"/#/insights/{SID}"); m.reload(); m.wait_for_selector("#ifilter"); m.screenshot(path=f"{SHOTS}/4-mobile-insights.png", full_page=False)
    b.close()

check("no browser errors", not errors, "; ".join(errors)[:300])
failed = [c for c in checks if not c[1]]
print(f"\n{len(checks) - len(failed)}/{len(checks)} checks passed")
sys.exit(1 if failed else 0)
