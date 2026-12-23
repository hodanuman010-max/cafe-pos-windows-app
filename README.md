# Café Good Samaritans POS (Windows Desktop App)

Standalone offline-first Desktop POS application for Windows, built with Electron, Node.js, embedded SQLite (`sql.js`), and direct Windows thermal receipt / KOT printing.

**Built by Numan Hoda**

---

## Features
- **Offline-First 1+ Year SQLite Storage:** Local SQLite database (`cafe_pos.sqlite3`) with relational tables for orders, KOTs, settled bills, payments, reservations, customers, menu items, and daily automated backups.
- **Direct Windows Thermal Receipt & KOT Printing:** Byte-for-byte ESC/POS generator (`80mm` & `58mm`) with monochrome brand logo rasterization, multi-source Windows printer resolution (`webContents.getPrintersAsync()`, Windows Registry `Device`, Win32 `GetDefaultPrinterW`, `Win32_Printer` CIM, and automatic USB/thermal printer detection), plus silent Electron HTML fallback printing for GDI-only drivers.
- **Settle With or Without Printing:** Settlement modal supports both **Settle & Print** and **Settle without printing** (with `Not printed` tracking & instant print/reprint from Reports).
- **12-Table Floor Map, Kitchen Queue, Bookings, Online Orders, Menu & Reports:** Zero-login fast access designed for counter POS operation.

---

## Live Web Edition & Interactive Studio

Open [`index.html`](./index.html) directly in any browser (or via GitHub Pages) to run the full standalone POS showcase without installing anything:

- **White-Label Studio (`Customize POS`):** Live-edit Café Name, Tagline, Address, Merchant UPI ID, Tax Rate, Custom Logo, 4 Visual Themes (Espresso Cream, Matcha Botanical, Terracotta Roastery, Midnight Bistro), Feature Toggles, and 1-click **Load Demo Café Rush**.
- **Dynamic Offline UPI QR Codes:** Pure-JS ISO-18004 QR generator embedded directly into Checkout and Thermal Receipts.
- **Split Payment & Equal Guest Split:** Mix Cash + UPI + Card on one bill or divide totals evenly per guest (`÷2 / ÷3 / ÷4`).
- **Smart Order Pairings & Guest Loyalty:** Contextual 1-tap upsell suggestions inside the order drawer plus VIP/repeat-visit badges.
- **WhatsApp Digital Receipt Share & Shift Cash Reconciliation:** Instant itemized WhatsApp bills, hourly peak-rush analytics chart, and shift cash drawer close calculator.
- **Settle With or Without Printing:** Toggle paperless settlements alongside browser/thermal printing and optional 4-digit Staff PIN Lock.

---

## Project Structure
- `index.html` — Standalone Web Edition & Live Feature Studio (GitHub Pages ready).
- `electron/main.js` — Electron desktop shell, backend startup, native printer lookup, and silent fallback HTML printing.
- `backend/server.js` — Local HTTP API server (`/api/state`, `/api/print`, `/api/print/status`, `/api/auth/status`).
- `backend/db.js` — Embedded SQLite persistence (`sql.js`) + daily backups.
- `backend/escpos.js` — 80mm / 58mm ESC/POS bill and KOT byte stream builder.
- `backend/winprint.js` — Windows spooler RAW printing & multi-source printer resolution.
- `renderer/index.html` — POS UI and state client.
- `build/` — Windows `.ico` / `.png` icons and NSIS installer custom script.

---

## Running & Building Locally

```bash
npm install
npm start
```

To build the Windows installer (`dist/Cafe Good Samaritans POS Setup <version>.exe`) and portable executable:

```bash
npm run build:win
```

Download prebuilt Windows installers from the [GitHub Releases](../../releases) page.
