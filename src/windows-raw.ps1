# Sends a printer's own commands (ESC/POS, ZPL, TSPL...) to a Windows printer as they are, past its
# driver, and says what Windows knows of a printer's state. Run by Print Companion:
#   powershell -NoProfile -ExecutionPolicy Bypass -File windows-raw.ps1 -Data commands.bin -Title "Label 42" [-Copies 2] [-Printer "Name"] [-OutFile out.bin]
#   powershell -NoProfile -ExecutionPolicy Bypass -File windows-raw.ps1 -Status [-Printer "Name"]
# The bytes go to Windows' queue as RAW, which a printer's driver hands on untouched. Drivers of the
# newer kind (version 4, such as Microsoft Print to PDF's) drop them instead, so they are refused.
# Keep this file plain ASCII: Windows PowerShell reads a script without a byte order mark in the
# computer's own code page.
param(
  [string]$Data = '',
  [string]$Title = 'Print Companion',
  [int]$Copies = 1,
  [string]$Printer = '',
  [string]$OutFile = '',
  [switch]$Status
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$source = @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

public static class PrintCompanionRaw {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public class DocInfo { public string pDocName; public string pOutputFile; public string pDatatype; }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct PrinterInfo2 {
    public string pServerName, pPrinterName, pShareName, pPortName, pDriverName, pComment, pLocation;
    public IntPtr pDevMode;
    public string pSepFile, pPrintProcessor, pDatatype, pParameters;
    public IntPtr pSecurityDescriptor;
    public uint Attributes, Priority, DefaultPriority, StartTime, UntilTime, Status, cJobs, AveragePPM;
  }

  [DllImport("winspool.drv", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool OpenPrinter(string name, out IntPtr handle, IntPtr defaults);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool ClosePrinter(IntPtr handle);
  [DllImport("winspool.drv", SetLastError = true, CharSet = CharSet.Unicode)] static extern int StartDocPrinter(IntPtr handle, int level, [In] DocInfo info);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool EndDocPrinter(IntPtr handle);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool AbortPrinter(IntPtr handle);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool StartPagePrinter(IntPtr handle);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool EndPagePrinter(IntPtr handle);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool WritePrinter(IntPtr handle, IntPtr bytes, int count, out int written);
  [DllImport("winspool.drv", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool GetPrinter(IntPtr handle, int level, IntPtr buffer, int size, out int needed);
  [DllImport("winspool.drv", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool GetPrinterDriver(IntPtr handle, string environment, int level, IntPtr buffer, int size, out int needed);
  [DllImport("winspool.drv", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool GetDefaultPrinter(StringBuilder name, ref int size);

  const int ERROR_INVALID_PRINTER_NAME = 1801;
  const int ERROR_INVALID_DATATYPE = 1804;

  /** The printer's own name: the one given, or the default printer's. */
  public static string Resolve(string name) {
    if (!String.IsNullOrEmpty(name)) return name;
    int size = 0;
    GetDefaultPrinter(null, ref size);
    if (size == 0) throw new Exception("This computer has no default printer.");
    var text = new StringBuilder(size);
    if (!GetDefaultPrinter(text, ref size)) throw new Exception("This computer has no default printer.");
    return text.ToString();
  }

  /** Null when there is no printer by that name. */
  static IntPtr Open(string name) {
    IntPtr handle;
    if (OpenPrinter(name, out handle, IntPtr.Zero)) return handle;
    int error = Marshal.GetLastWin32Error();
    if (error == ERROR_INVALID_PRINTER_NAME) return IntPtr.Zero;
    throw new Exception("Windows did not let Print Companion use '" + name + "': " + new Win32Exception(error).Message);
  }

  /** What GetPrinter or GetPrinterDriver fills in, in a buffer of the size it asks for. */
  delegate bool Fill(IntPtr buffer, int size, out int needed);
  static IntPtr Filled(Fill fill) {
    int needed;
    fill(IntPtr.Zero, 0, out needed);
    if (needed <= 0) return IntPtr.Zero;
    IntPtr buffer = Marshal.AllocHGlobal(needed);
    if (fill(buffer, needed, out needed)) return buffer;
    Marshal.FreeHGlobal(buffer);
    return IntPtr.Zero;
  }

  static int DriverVersion(IntPtr handle) {
    IntPtr buffer = Filled((IntPtr b, int s, out int n) => GetPrinterDriver(handle, null, 2, b, s, out n));
    if (buffer == IntPtr.Zero) return 0;
    try { return Marshal.ReadInt32(buffer); } finally { Marshal.FreeHGlobal(buffer); }
  }

  static string DriverRefusal(string name) {
    return "'" + name + "' has a Windows driver that does not pass printer commands on. Install the printer maker's own driver for it (or Windows' Generic / Text Only driver), or set it up by its address on the network.";
  }

  /** Sends the bytes, `copies` times over, as one job in Windows' queue. */
  public static void Send(string name, string title, byte[] bytes, int copies, string outFile) {
    name = Resolve(name);
    IntPtr handle = Open(name);
    if (handle == IntPtr.Zero) throw new Exception("There is no printer called '" + name + "' on this computer.");
    GCHandle pinned = GCHandle.Alloc(bytes, GCHandleType.Pinned);
    try {
      if (DriverVersion(handle) >= 4) throw new Exception(DriverRefusal(name));
      var info = new DocInfo { pDocName = title, pOutputFile = String.IsNullOrEmpty(outFile) ? null : outFile, pDatatype = "RAW" };
      if (StartDocPrinter(handle, 1, info) == 0) {
        int error = Marshal.GetLastWin32Error();
        if (error == ERROR_INVALID_DATATYPE) throw new Exception(DriverRefusal(name));
        throw new Exception("Windows would not start the job on '" + name + "': " + new Win32Exception(error).Message);
      }
      bool done = false;
      try {
        StartPagePrinter(handle);
        for (int copy = 0; copy < copies; copy++) {
          int at = 0;
          while (at < bytes.Length) {
            int written;
            if (!WritePrinter(handle, IntPtr.Add(pinned.AddrOfPinnedObject(), at), bytes.Length - at, out written) || written <= 0) {
              throw new Exception("Windows stopped taking the job for '" + name + "': " + new Win32Exception(Marshal.GetLastWin32Error()).Message);
            }
            at += written;
          }
        }
        EndPagePrinter(handle);
        done = true;
      } finally {
        if (!done) AbortPrinter(handle);
        EndDocPrinter(handle);
      }
    } finally {
      pinned.Free();
      ClosePrinter(handle);
    }
  }

  /** The printer's state, as JSON: what Windows' queue knows of it. */
  public static string State(string name) {
    name = Resolve(name);
    IntPtr handle = Open(name);
    string quoted = Quote(name);
    if (handle == IntPtr.Zero) return "{\"name\":" + quoted + ",\"found\":false}";
    try {
      IntPtr buffer = Filled((IntPtr b, int s, out int n) => GetPrinter(handle, 2, b, s, out n));
      if (buffer == IntPtr.Zero) throw new Exception("Windows did not say how '" + name + "' is.");
      try {
        var info = (PrinterInfo2)Marshal.PtrToStructure(buffer, typeof(PrinterInfo2));
        return "{\"name\":" + quoted + ",\"found\":true,\"status\":" + info.Status + ",\"attributes\":" + info.Attributes + ",\"jobs\":" + info.cJobs + ",\"driverVersion\":" + DriverVersion(handle) + "}";
      } finally { Marshal.FreeHGlobal(buffer); }
    } finally { ClosePrinter(handle); }
  }

  static string Quote(string text) {
    var out_ = new StringBuilder("\"");
    foreach (char c in text) {
      if (c == '"' || c == '\\') out_.Append('\\').Append(c);
      else if (c < ' ') out_.AppendFormat("\\u{0:x4}", (int)c);
      else out_.Append(c);
    }
    return out_.Append('"').ToString();
  }
}
'@

try {
  # Compiled once for each run of the companion, beside this script, and loaded from there after.
  if (-not ('PrintCompanionRaw' -as [type])) {
    $dll = Join-Path $PSScriptRoot 'PrintCompanionRaw.dll'
    if (-not (Test-Path -LiteralPath $dll)) {
      $fresh = Join-Path $PSScriptRoot ('PrintCompanionRaw-' + [Guid]::NewGuid().ToString('N') + '.dll')
      Add-Type -TypeDefinition $source -OutputAssembly $fresh -OutputType Library
      # Another run may have put one there first; this one then loads its own.
      try { Move-Item -LiteralPath $fresh -Destination $dll -ErrorAction Stop } catch { $dll = $fresh }
    }
    if (-not ('PrintCompanionRaw' -as [type])) { Add-Type -Path $dll }
  }
  if ($Status) {
    [Console]::Out.Write([PrintCompanionRaw]::State($Printer))
    exit 0
  }
  $bytes = [System.IO.File]::ReadAllBytes($Data)
  [PrintCompanionRaw]::Send($Printer, $Title, $bytes, [Math]::Max(1, $Copies), $OutFile)
}
catch {
  $problem = $_.Exception
  while ($problem.InnerException) { $problem = $problem.InnerException }
  [Console]::Error.WriteLine($problem.Message)
  exit 1
}
