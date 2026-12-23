const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, dialog, Menu, nativeImage } = require('electron');
const { createPosServer } = require('../backend/server');
const { receiptLines } = require('../backend/escpos');

let mainWindow = null;
let backend = null;

function writeLog(line) {
  try {
    const dir = app.getPath('userData');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'startup.log'), `[${new Date().toISOString()}] ${line}\n`);
  } catch {}
}

// Avoid blank/invisible Chromium GPU frames on older Windows counter PCs.
app.disableHardwareAcceleration();

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
  process.exit(0);
}

app.setAppUserModelId('com.cafegoodsamaritans.pos');

app.on('second-instance', () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
});

function resolveAppIcon(rendererDir) {
  const candidates = [
    path.join(__dirname, '..', 'build', 'app-icon.png'),
    path.join(process.resourcesPath || '', 'icon.ico'),
    path.join(rendererDir, 'good-samaritans-logo.png'),
  ];
  for (const p of candidates) {
    try {
      if (p && fs.existsSync(p)) {
        const img = nativeImage.createFromPath(p);
        if (!img.isEmpty()) return img;
      }
    } catch {}
  }
  return undefined;
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildThermalReceiptHtml({ kind, payload, logoPath }) {
  const settings = (payload && payload.settings) || {};
  const is58 = settings.printer === '58mm';
  const cols = is58 ? 32 : 42;
  const pageWidthMm = is58 ? 58 : 80;
  let logoTag = '';
  if (kind === 'bill' && logoPath && fs.existsSync(logoPath)) {
    const b64 = fs.readFileSync(logoPath).toString('base64');
    logoTag = `<div class="logo-wrap"><img src="data:image/png;base64,${b64}" alt=""></div>`;
  }
  const rowsHtml = receiptLines(payload, kind)
    .map(([align, text, size]) => {
      const cls = ['line', align === 'center' ? 'center' : 'left', size || 'normal'].join(' ');
      return `<div class="${cls}">${text ? escapeHtml(text) : '&nbsp;'}</div>`;
    })
    .join('');

  return `<!doctype html><html><head><meta charset="utf-8"><style>
@page{size:${pageWidthMm}mm auto;margin:2mm}
*{box-sizing:border-box}
html,body{margin:0;padding:0;background:#fff;color:#000;width:${pageWidthMm - 4}mm}
body{font-family:'Consolas','Courier New',monospace;font-size:${is58 ? '10.5px' : '11.5px'};line-height:1.25;font-weight:700}
.receipt{width:${cols}ch;max-width:100%;margin:0 auto;padding:2mm 0}
.logo-wrap{text-align:center;margin:0 0 6px}
.logo-wrap img{width:${is58 ? '115px' : '165px'};height:auto;image-rendering:pixelated}
.line{white-space:pre;letter-spacing:0}
.line.center{text-align:center}
.line.left{text-align:left}
.line.tall{font-size:1.35em;line-height:1.2;font-weight:800}
.line.double{font-size:1.45em;line-height:1.2;font-weight:800;letter-spacing:.03em}
</style></head><body><div class="receipt">${logoTag}${rowsHtml}</div></body></html>`;
}

async function silentPrintViaElectron({ kind, payload, printer, logoPath }) {
  const html = buildThermalReceiptHtml({ kind, payload, logoPath });
  const win = new BrowserWindow({
    show: false,
    width: 380,
    height: 760,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  try {
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    await new Promise((resolve) => setTimeout(resolve, 120));
    await new Promise((resolve, reject) => {
      const opts = {
        silent: true,
        printBackground: true,
        margins: { marginType: 'none' },
      };
      if (printer) opts.deviceName = printer;
      win.webContents.print(opts, (success, failureReason) => {
        if (success) resolve();
        else reject(new Error(failureReason || 'Windows silent print failed.'));
      });
    });
    return { printer: printer || 'Windows Default Printer' };
  } finally {
    if (!win.isDestroyed()) win.destroy();
  }
}

async function bootApp() {
  writeLog('bootApp started');
  const dataDir = path.join(app.getPath('userData'), 'pos-data');
  const rendererDir = path.join(__dirname, '..', 'renderer');

  backend = await createPosServer({
    dataDir,
    rendererDir,
    port: 0,
    getElectronPrinters: () => {
      if (!mainWindow || mainWindow.isDestroyed()) return Promise.resolve([]);
      return mainWindow.webContents.getPrintersAsync();
    },
    silentFallbackPrint: silentPrintViaElectron,
  });
  writeLog(`backend ready at ${backend.url}`);

  Menu.setApplicationMenu(null);

  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1024,
    minHeight: 700,
    show: true,
    title: 'Café Good Samaritans · POS',
    icon: resolveAppIcon(rendererDir),
    backgroundColor: '#f6f4ef',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  writeLog('BrowserWindow created');

  mainWindow.webContents.on('will-prevent-unload', (event) => {
    event.preventDefault();
  });

  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    if (!backend || !targetUrl.startsWith(backend.url)) {
      event.preventDefault();
    }
  });

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  mainWindow.show();
  mainWindow.focus();

  await mainWindow.loadURL(backend.url);
  writeLog('renderer URL loaded');

  let isClosing = false;
  mainWindow.on('close', async (event) => {
    if (isClosing) return;
    event.preventDefault();
    isClosing = true;
    try {
      await Promise.race([
        mainWindow.webContents.executeJavaScript(
          '(async () => { if (window.data && typeof window.syncNow === "function") { await window.syncNow(false); } })()'
        ),
        new Promise((resolve) => setTimeout(resolve, 1500)),
      ]);
    } catch {}
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.destroy();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(bootApp).catch(async (err) => {
  const detail = String(err && err.stack ? err.stack : err);
  writeLog('FATAL bootApp error: ' + detail);
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      const errHtml = `<!doctype html><html><body style="font:14px Segoe UI,sans-serif;padding:28px;background:#f6f4ef;color:#22241f"><h2>Café Good Samaritans POS failed to start</h2><pre style="white-space:pre-wrap;background:#fff;padding:12px;border:1px solid #ddd">${detail.replace(/</g, '&lt;')}</pre></body></html>`;
      await mainWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(errHtml));
      return;
    }
  } catch {}
  dialog.showErrorBox('Café Good Samaritans POS Failed to Start', detail);
  app.quit();
});

app.on('window-all-closed', async () => {
  if (backend) {
    try {
      await backend.close();
    } catch {}
  }
  app.quit();
});
