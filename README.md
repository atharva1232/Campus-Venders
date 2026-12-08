# Campus Vendor Directory (DTL EL · RVCE)

A website that connects RVCE students with vendors near campus: tea stalls, print shops, tiffin centres, stationery shops and tailors.
Team: Aarush Sequeira, Atharva Patil, Akshay B, Anjney Rohit Shah · SDG 9 & SDG 17

## Features
- **Live status board**: each shop shows Open / Busy / Closed, people in queue, expected wait, and when it opens or closes
- **Search and filters**: search by shop or item ("dosa", "xerox"), filter by category, show only open shops, sort by wait, distance or rating
- **Menu and prices**: grouped menus, out-of-stock items struck through, timings, call and WhatsApp buttons
- **Food pre-order**: add to cart, choose a pickup time, get a token (e.g. `A-101`), and watch it move Sent → Preparing → Ready → Collected
- **Print job upload**: attach a PDF (pages are counted automatically), pick copies, colour, sides and binding, see a live price estimate, and choose a pickup slot
- **Vendor dashboard**: one-tap status, queue counter, announcement, accept/ready/collected for orders, download print files, edit stock and prices, add items, share status on WhatsApp
- **Feedback**: students rate a shop after collecting an order
- **QR poster**: a printable poster at `#/poster`
- **₹0 stack**: plain HTML/CSS/JS with no build step, plus Google Sheets as an optional free data layer

## How it's built
**One Render web service** does everything: it serves the website pages and the API (`server/`, Node.js + Express).
Everything it connects to is set with environment variables on that service:
- **Data**: MongoDB Atlas, free M0 cluster (student accounts, shops, menus, orders, print files, feedback, warnings, blocks)
- **Emails**: 6-digit sign-in codes sent through Brevo from atharvap3212@gmail.com
- **Code**: https://github.com/atharva1232/Campus-Venders (every push to `main` redeploys)

## Mobile app
An Android and iOS app is being built with Expo and React Native on the separate [`app-dev` branch](https://github.com/atharva1232/Campus-Venders/tree/app-dev/app). The app follows the website's campus colors and includes student OTP sign-in, shop browsing, food and print orders, order tracking, and merchant shop registration with email approval. The mobile app was implemented by Anjney Rohit Shah.

To keep the current website deployment unchanged, the app's API is configured as a separate Render service in [`render.yaml`](https://github.com/atharva1232/Campus-Venders/blob/app-dev/render.yaml). Before using the app, deploy that service with the existing MongoDB and Brevo settings plus the shop-review inbox, then set `EXPO_PUBLIC_API_URL` for the app to the new service URL. Setup notes are in the [mobile app README](https://github.com/atharva1232/Campus-Venders/blob/app-dev/app/README.md).

## Run it on your computer
```bash
cd server
npm install
npm start     # open http://localhost:10000
```
Without `MONGODB_URI` it uses a temporary in-memory MongoDB (downloaded once, ~600 MB), and sign-in codes appear on screen instead of being emailed.

### Render service settings
| Setting | Value |
|---|---|
| Runtime | Node |
| Build command | `cd server && npm ci --omit=optional` |
| Start command | `node server/index.js` |

| Environment variable | Value |
|---|---|
| `MONGODB_URI` | MongoDB Atlas connection string (`mongodb+srv://…`) |
| `BREVO_API_KEY` | Brevo API key (SMTP & API → API Keys) |
| `BREVO_SENDER_EMAIL` | `atharvap3212@gmail.com` (a verified sender in Brevo) |

In MongoDB Atlas → Network Access, allow `0.0.0.0/0` (Render's free plan has no fixed IP address).

## Demo script (for the evaluation)
1. Open the site in **two browser tabs**. Use one as the student and one as the vendor (**For vendors**, demo PIN `1234`).
2. Student: open *Amma's Tiffin Mane*, add a Masala Dosa, then pre-order. A token number appears.
3. Vendor: the order appears under **New**. Tap **Accept**, then **Mark ready**. The student tab updates by itself and shows "Ready!".
4. Vendor: switch the shop to **Busy**, add people to the queue, or mark an item out of stock. The directory updates straight away.
5. Student: on **Print job**, upload a PDF. The page count and price fill in. The print shop's dashboard gets the file to download.
6. **Reset demo** in the footer restores the sample data.

> Demo data is saved in the browser (localStorage), so both tabs must be in the same browser. A real deployment would put orders in a shared database.

## Hosting free (GitHub Pages)
```bash
git init && git add . && git commit -m "Campus Vendor Directory"
git branch -M main
git remote add origin https://github.com/<your-username>/campus-vendors.git
git push -u origin main
```
On GitHub, go to Settings → Pages → Deploy from branch → `main` / root. Netlify Drop and Vercel also work: drag the folder in.

## Going live with Google Sheets
1. Create a Google Sheet with two tabs. Import `sheets/vendors.csv` into one and `sheets/menu.csv` into the other.
2. File → Share → **Publish to web**. Publish each tab as **CSV** and copy both links.
3. Paste the links into `js/config.js` (`SHEET_VENDORS_CSV`, `SHEET_MENU_CSV`).
4. Vendors (or your team, after a WhatsApp message) edit `status`, `queue`, `note` or `in_stock` in the Sheet. The site re-reads it every 60 seconds.

Column notes: `status` = open / busy / closed · `hours` = `07:00-10:30;12:00-15:00` · `in_stock` = yes / no · add `print_bw` and `print_color` (₹ per page) to turn on print jobs for a shop.

In Sheets mode the Sheet is the source of truth. Dashboard edits only stay until the next refresh.

## Files
```
index.html        page shell
css/style.css     styles (mobile-first)
js/config.js      settings: Sheets links, demo PIN
js/data.js        sample vendors
js/store.js       saved state + Google Sheets loader
js/app.js         all pages and routing
sheets/*.csv      templates for Google Sheets
```

## Known limits (worth mentioning in the Test phase)
- The vendor PIN is for the demo only. Real login would need a backend (e.g. Firebase or Supabase).
- Files over about 3 MB can't be kept in demo storage. The order still goes through, but the vendor can't download the file.
- Vendors are sample data. Replace them with the real shops from your survey mapping.

## Analytics and research models (branch `web-analytics-upgrade`)

The website now includes the five models from the team's research paper, each with its research baseline and an advanced model compared on the same chronological data:
- live wait estimates on shop cards
- "Recommended for you", "Order again", "Popular", "Trending" and "Bought together" on the home page
- a merchant **Analytics** page (sales, queue, 7-day forecast, customers, trust bands)
- an administrator **Research analytics** page with CSV/JSON export

No real-world accuracy has been measured yet. Pages say "limited history" until enough orders exist.

Details, methodology, deviations, API and schema: [`server/analytics/README.md`](server/analytics/README.md). Environment variables: [`server/.env.example`](server/.env.example).

```bash
cd server && npm ci && npm test   # unit + API tests
npm run analytics:benchmark        # pipeline check on synthetic data (not accuracy)
```

## Website matches the mobile app (v1.0.0 APK)

The website now uses the same server endpoints and rules as the Campus Vendors Android app (`app-dev`, APK 1.0.0):

| App feature | On the website |
|---|---|
| Home: "Your campus, within reach.", greeting, feature carousel, Food / Print / Campus shops / Track order, next pickup | Home page (`#/`), Explore with service filters (`#/explore/food`, `/printing`, `/campus`) |
| English, हिन्दी, ಕನ್ನಡ | Language switch on Home and in the shop helper (remembered in the browser) |
| Orders through `/api/mobile/orders` (idempotent `requestId`, warning fee) | Food pre-orders and PDF print jobs |
| Cancel before acceptance; 3 warnings with 5/10/15% shop fee, then a ban | Cancel button on the order page; warning and fee shown at checkout and on the account page |
| Trust score (score, level, collected / cancelled / missed) | Account page; merchants see customer trust on each order |
| Merchant Gmail-code sign-in for approved shops | Shop → Merchant sign-in (older pincode + phone login kept for shops listed before applications) |
| Register a shop → admin approval by email | Shop → Apply to list your shop |
| Mark missed pickup, merchant bonus | Merchant dashboard |
| Voice / text shop helper (`/api/mobile/vendor/assistant`) | "Talk to your shop helper" on the dashboard; voice input via the browser (Chrome/Edge); spoken replies via ElevenLabs when configured, otherwise the browser's voice |
| Feedback emailed to the admin, Privacy and Delete account | About → Message the team; Account → Privacy and account data / Delete account |
| Bottom tabs Home · Explore · Orders · Shop · About | Same tab bar on phones |

Browser test for these features: `node test/e2e-server.js` then `python3 test/e2e_app_parity.py http://127.0.0.1:PORT /path/to/server.log`.
