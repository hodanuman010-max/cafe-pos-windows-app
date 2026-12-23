const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const VIRTUAL_PRINTER_RE = /^(microsoft print to pdf|microsoft xps document writer|fax|onenote|send to onenote|adobe pdf|foxit.*pdf|cutepdf|bullzip|anydesk printer)/i;
const THERMAL_PRINTER_RE = /(pos|thermal|receipt|epson|tm-t|tvs|rp-?3|xprinter|xp-|rugtek|bixolon|star|rongta|tsc|sewoo|58mm|80mm|usb)/i;

const PS_GET_DEFAULT_PRINTER = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class WinSpoolQuery {
  [DllImport("winspool.drv", EntryPoint = "GetDefaultPrinterW", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool GetDefaultPrinter(StringBuilder pszBuffer, ref int pcchBuffer);
}
"@
$len = 0
[WinSpoolQuery]::GetDefaultPrinter($null, [ref]$len) | Out-Null
if ($len -gt 0) {
  $sb = New-Object System.Text.StringBuilder($len)
  if ([WinSpoolQuery]::GetDefaultPrinter($sb, [ref]$len)) {
    Write-Output $sb.ToString()
  }
}
`;

const PS_LIST_CIM_PRINTERS = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$items = Get-CimInstance -ClassName Win32_Printer -ErrorAction SilentlyContinue | Select-Object Name, Default, WorkOffline, PortName, DriverName, PrinterStatus
if ($null -eq $items) { Write-Output '[]'; exit 0 }
@($items) | ConvertTo-Json -Compress
`;

const PS_RAW_PRINT = `
Add-Type -TypeDefinition @"
using System;
using System.IO;
using System.Runtime.InteropServices;
public static class WinSpoolRaw {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public class DOC_INFO_1 {
    [MarshalAs(UnmanagedType.LPWStr)] public string pDocName;
    [MarshalAs(UnmanagedType.LPWStr)] public string pOutputFile;
    [MarshalAs(UnmanagedType.LPWStr)] public string pDataType;
  }
  [DllImport("winspool.drv", EntryPoint = "OpenPrinterW", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool OpenPrinter(string pPrinterName, out IntPtr phPrinter, IntPtr pDefault);
  [DllImport("winspool.drv", EntryPoint = "ClosePrinter", SetLastError = true)]
  public static extern bool ClosePrinter(IntPtr hPrinter);
  [DllImport("winspool.drv", EntryPoint = "StartDocPrinterW", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern int StartDocPrinter(IntPtr hPrinter, int level, [In] DOC_INFO_1 di);
  [DllImport("winspool.drv", EntryPoint = "EndDocPrinter", SetLastError = true)]
  public static extern bool EndDocPrinter(IntPtr hPrinter);
  [DllImport("winspool.drv", EntryPoint = "StartPagePrinter", SetLastError = true)]
  public static extern bool StartPagePrinter(IntPtr hPrinter);
  [DllImport("winspool.drv", EntryPoint = "EndPagePrinter", SetLastError = true)]
  public static extern bool EndPagePrinter(IntPtr hPrinter);
  [DllImport("winspool.drv", EntryPoint = "WritePrinter", SetLastError = true)]
  public static extern bool WritePrinter(IntPtr hPrinter, byte[] pBytes, int dwCount, out int dwWritten);

  public static int SendFile(string printerName, string filePath) {
    byte[] bytes = File.ReadAllBytes(filePath);
    IntPtr hPrinter;
    if (!OpenPrinter(printerName, out hPrinter, IntPtr.Zero)) {
      throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    }
    try {
      DOC_INFO_1 di = new DOC_INFO_1();
      di.pDocName = "Cafe Good Samaritans POS";
      di.pDataType = "RAW";
      int jobId = StartDocPrinter(hPrinter, 1, di);
      if (jobId == 0) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
      try {
        if (!StartPagePrinter(hPrinter)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        try {
          int written = 0;
          if (!WritePrinter(hPrinter, bytes, bytes.Length, out written)) {
            throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
          }
          if (written != bytes.Length) throw new Exception("Partial spooler write (" + written + "/" + bytes.Length + ")");
        } finally {
          EndPagePrinter(hPrinter);
        }
      } finally {
        EndDocPrinter(hPrinter);
      }
      return jobId;
    } finally {
      ClosePrinter(hPrinter);
    }
  }
}
"@
$printerName = $env:CGS_PRINT_NAME
$filePath = $env:CGS_PRINT_FILE
$job = [WinSpoolRaw]::SendFile($printerName, $filePath)
Write-Output $job
`;

function encodePowerShellCommand(script) {
  return Buffer.from(String(script), 'utf16le').toString('base64');
}

function runPowerShell(script, extraEnv = {}) {
  const encoded = encodePowerShellCommand(script);
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { env: { ...process.env, ...extraEnv }, timeout: 20000, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          const msg = String(stderr || err.message || 'PowerShell execution failed').trim();
          reject(new Error(msg));
          return;
        }
        resolve(String(stdout || '').trim());
      }
    );
  });
}

function getRegistryDefaultPrinter() {
  if (process.platform !== 'win32') return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(
      'reg.exe',
      ['query', 'HKCU\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Windows', '/v', 'Device'],
      { timeout: 5000, windowsHide: true },
      (err, stdout) => {
        if (err || !stdout) return resolve(null);
        const match = String(stdout).match(/Device\s+REG_SZ\s+([^\r\n]+)/i);
        if (!match) return resolve(null);
        const name = match[1].split(',')[0].trim();
        resolve(name || null);
      }
    );
  });
}

async function getWin32DefaultPrinter() {
  if (process.platform !== 'win32') return null;
  try {
    const out = await runPowerShell(PS_GET_DEFAULT_PRINTER);
    return out ? out.split(/\r?\n/)[0].trim() || null : null;
  } catch {
    return null;
  }
}

async function listCimPrinters() {
  if (process.platform !== 'win32') return [];
  try {
    const out = await runPowerShell(PS_LIST_CIM_PRINTERS);
    if (!out) return [];
    const parsed = JSON.parse(out);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

function normalizePrinterRecord(p) {
  if (!p) return null;
  const name = String(p.name || p.Name || p.deviceName || '').trim();
  if (!name) return null;
  return {
    name,
    isDefault: Boolean(p.isDefault ?? p.Default),
    workOffline: Boolean(p.workOffline ?? p.WorkOffline),
    portName: String(p.portName || p.PortName || ''),
    driverName: String(p.driverName || p.DriverName || ''),
    status: p.status ?? p.PrinterStatus ?? 0,
  };
}

function selectBestPrinter({ electronPrinters = [], regDefault = null, win32Default = null, cimPrinters = [] } = {}) {
  const combined = [];
  const seen = new Set();

  for (const raw of [...electronPrinters, ...cimPrinters]) {
    const rec = normalizePrinterRecord(raw);
    if (!rec) continue;
    const key = rec.name.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      combined.push(rec);
    }
  }

  // 1. Respect explicit Windows default from any reliable source, preferring physical over virtual if two disagree
  const elDefault = combined.find((p) => p.isDefault && !VIRTUAL_PRINTER_RE.test(p.name));
  if (elDefault) return { printer: elDefault.name, source: 'electron-default', printers: combined };

  if (win32Default && !VIRTUAL_PRINTER_RE.test(win32Default)) {
    return { printer: win32Default, source: 'winspool-default', printers: combined };
  }

  if (regDefault && !VIRTUAL_PRINTER_RE.test(regDefault)) {
    return { printer: regDefault, source: 'registry-default', printers: combined };
  }

  // 2. If Windows marked even a non-USB default (still genuine default), check any default before guessing
  const anyElDefault = combined.find((p) => p.isDefault);
  if (win32Default) return { printer: win32Default, source: 'winspool-default', printers: combined };
  if (regDefault) return { printer: regDefault, source: 'registry-default', printers: combined };
  if (anyElDefault) return { printer: anyElDefault.name, source: 'electron-default', printers: combined };

  // 3. Auto-pick connected physical/thermal printer so printing never fails just because Default flag is unset
  const physical = combined.filter((p) => !VIRTUAL_PRINTER_RE.test(p.name));
  const onlineThermal = physical.find(
    (p) => !p.workOffline && (THERMAL_PRINTER_RE.test(p.name) || THERMAL_PRINTER_RE.test(p.portName) || THERMAL_PRINTER_RE.test(p.driverName))
  );
  if (onlineThermal) return { printer: onlineThermal.name, source: 'auto-thermal-online', printers: combined };

  const onlinePhysical = physical.find((p) => !p.workOffline);
  if (onlinePhysical) return { printer: onlinePhysical.name, source: 'auto-physical-online', printers: combined };

  const anyThermal = physical.find(
    (p) => THERMAL_PRINTER_RE.test(p.name) || THERMAL_PRINTER_RE.test(p.portName) || THERMAL_PRINTER_RE.test(p.driverName)
  );
  if (anyThermal) return { printer: anyThermal.name, source: 'auto-thermal', printers: combined };

  if (physical.length > 0) return { printer: physical[0].name, source: 'auto-physical', printers: combined };
  if (combined.length > 0) return { printer: combined[0].name, source: 'auto-fallback', printers: combined };

  return { printer: null, source: 'none', printers: combined };
}

async function resolveWindowsPrinter(getElectronPrinters = null) {
  let electronPrinters = [];
  if (typeof getElectronPrinters === 'function') {
    try {
      const list = await getElectronPrinters();
      if (Array.isArray(list)) electronPrinters = list;
    } catch {}
  }

  if (process.platform !== 'win32') {
    return selectBestPrinter({ electronPrinters });
  }

  const [regDefault, win32Default, cimPrinters] = await Promise.all([
    getRegistryDefaultPrinter(),
    getWin32DefaultPrinter(),
    listCimPrinters(),
  ]);

  return selectBestPrinter({ electronPrinters, regDefault, win32Default, cimPrinters });
}

async function getWindowsDefaultPrinter(getElectronPrinters = null) {
  const res = await resolveWindowsPrinter(getElectronPrinters);
  return res.printer;
}

async function printWindowsRaw(rawBytes, printerName) {
  if (process.platform !== 'win32') {
    const err = new Error('Direct USB receipt printing requires Windows.');
    err.code = 'NOT_WINDOWS';
    throw err;
  }
  const tmpFile = path.join(
    os.tmpdir(),
    `cgs-raw-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.bin`
  );
  fs.writeFileSync(tmpFile, Buffer.from(rawBytes));
  try {
    const out = await runPowerShell(PS_RAW_PRINT, {
      CGS_PRINT_NAME: printerName,
      CGS_PRINT_FILE: tmpFile,
    });
    const jobId = Number(out.split(/\s+/).pop());
    return Number.isFinite(jobId) ? jobId : 0;
  } finally {
    try {
      fs.unlinkSync(tmpFile);
    } catch {}
  }
}

module.exports = {
  encodePowerShellCommand,
  selectBestPrinter,
  resolveWindowsPrinter,
  getWindowsDefaultPrinter,
  printWindowsRaw,
};
