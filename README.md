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

## Project Structure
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
