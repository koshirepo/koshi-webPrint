# Prints a PDF or a picture on a Windows printer through its driver, page by page, without a
# dialog. Run by Print Companion:
#   powershell -NoProfile -ExecutionPolicy Bypass -File windows-document.ps1 -Job job.json -Document file.pdf [-Printer "Name"] [-OutFile out.pdf]
#   powershell -NoProfile -ExecutionPolicy Bypass -File windows-document.ps1 -Describe [-Printer "Name"]
# PDF pages are drawn by Windows' own PDF engine (Windows.Data.Pdf, Windows 10 and later), each as
# a picture at the printer's resolution. -Describe says what paper the printer is set up with.
# Keep this file plain ASCII: Windows PowerShell reads a script without a byte order mark in the
# computer's own code page.
param(
  [string]$Job = '',
  [string]$Document = '',
  [string]$Printer = '',
  [string]$OutFile = '',
  [switch]$Describe
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

# Printing measures in hundredths of an inch; jobs in millimetres.
function ConvertTo-Mm([double]$hundredths) { [Math]::Round($hundredths * 0.254, 1) }
function ConvertTo-Hundredths([double]$mm) { $mm / 0.254 }

try {
  Add-Type -AssemblyName System.Drawing
  $doc = New-Object System.Drawing.Printing.PrintDocument
  if ($Printer) { $doc.PrinterSettings.PrinterName = $Printer }
  if (-not $doc.PrinterSettings.IsValid) {
    if ($Printer) { throw "There is no printer called '$Printer' on this computer." }
    throw 'This computer has no default printer.'
  }
  $printerName = $doc.PrinterSettings.PrinterName

  if ($Describe) {
    $paper = $doc.DefaultPageSettings.PaperSize
    $description = @{
      name = $printerName
      paper = @{ name = $paper.PaperName; width = (ConvertTo-Mm $paper.Width); height = (ConvertTo-Mm $paper.Height) }
      landscape = $doc.DefaultPageSettings.Landscape
      color = $doc.PrinterSettings.SupportsColor
      duplex = $doc.PrinterSettings.CanDuplex
    }
    [Console]::Out.Write(($description | ConvertTo-Json -Compress -Depth 4))
    exit 0
  }

  $data = [System.IO.File]::ReadAllText($Job, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
  $doc.DocumentName = [string]$data.title

  # ------------------------------------------------------------------ the pages
  # Each page: its size in hundredths of an inch, and how to draw it as a picture of a given size.
  $pages = New-Object System.Collections.ArrayList
  if ($data.type -eq 'pdf') {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
    $null = [Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType = WindowsRuntime]
    $null = [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]
    $asTask = @([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 })
    $asTaskOf = $asTask | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' } | Select-Object -First 1
    $asTaskAction = $asTask | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction' } | Select-Object -First 1
    function Wait-Operation($operation, [type]$type) { $task = $asTaskOf.MakeGenericMethod($type).Invoke($null, @($operation)); $task.Wait() | Out-Null; $task.Result }
    function Wait-Action($action) { $task = $asTaskAction.Invoke($null, @($action)); $task.Wait() | Out-Null }
    try {
      $file = Wait-Operation ([Windows.Storage.StorageFile]::GetFileFromPathAsync($Document)) ([Windows.Storage.StorageFile])
      $pdf = Wait-Operation ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($file)) ([Windows.Data.Pdf.PdfDocument])
    }
    catch { throw 'The PDF could not be opened: it is damaged, or protected by a password.' }
    for ($i = 0; $i -lt $pdf.PageCount; $i++) {
      $page = $pdf.GetPage([uint32]$i)
      # In device-independent pixels, 96 to the inch, turned as the page is shown.
      [void]$pages.Add(@{ Index = $i; Width = $page.Size.Width / 96 * 100; Height = $page.Size.Height / 96 * 100 })
      $page.Dispose()
    }
    function Get-Picture($entry, [int]$widthPx, [int]$heightPx) {
      $page = $pdf.GetPage([uint32]$entry.Index)
      $stream = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
      $options = New-Object Windows.Data.Pdf.PdfPageRenderOptions
      $options.DestinationWidth = [uint32]$widthPx
      $options.DestinationHeight = [uint32]$heightPx
      Wait-Action ($page.RenderToStreamAsync($stream, $options))
      $page.Dispose()
      $net = [System.IO.WindowsRuntimeStreamExtensions]::AsStream($stream)
      $net.Position = 0
      return [System.Drawing.Image]::FromStream($net)
    }
  }
  elseif ($data.type -eq 'image') {
    try { $picture = [System.Drawing.Image]::FromStream((New-Object System.IO.MemoryStream(, [System.IO.File]::ReadAllBytes($Document)))) }
    catch { throw 'The picture could not be read: send a PNG or a JPEG.' }
    $dpiX = $picture.HorizontalResolution; if ($dpiX -le 0) { $dpiX = 96 }
    $dpiY = $picture.VerticalResolution; if ($dpiY -le 0) { $dpiY = 96 }
    [void]$pages.Add(@{ Index = 0; Width = $picture.Width / $dpiX * 100; Height = $picture.Height / $dpiY * 100 })
    function Get-Picture($entry, [int]$widthPx, [int]$heightPx) { return $picture }
  }
  else { throw "Print Companion cannot print a document of type '$($data.type)'." }
  if ($pages.Count -eq 0) { throw 'The document has no pages.' }

  # ------------------------------------------------------------------ the printer
  if ($data.paper) {
    $width = ConvertTo-Hundredths $data.paper.width
    $height = ConvertTo-Hundredths $data.paper.height
    $sizes = @($doc.PrinterSettings.PaperSizes)
    $chosen = $null
    if ($data.paper.name) {
      if ([Enum]::IsDefined([System.Drawing.Printing.PaperKind], [string]$data.paper.name)) {
        $kind = [System.Drawing.Printing.PaperKind][string]$data.paper.name
        $chosen = $sizes | Where-Object { $_.Kind -eq $kind } | Select-Object -First 1
      }
    }
    # Within 2 mm, either way round.
    if (-not $chosen) { $chosen = $sizes | Where-Object { ([Math]::Abs($_.Width - $width) -le 8 -and [Math]::Abs($_.Height - $height) -le 8) -or ([Math]::Abs($_.Width - $height) -le 8 -and [Math]::Abs($_.Height - $width) -le 8) } | Select-Object -First 1 }
    if (-not $chosen) {
      if ($data.paper.name) { throw "$printerName has no $($data.paper.name) paper." }
      $chosen = New-Object System.Drawing.Printing.PaperSize('Custom', [int][Math]::Round($width), [int][Math]::Round($height))
    }
    $doc.DefaultPageSettings.PaperSize = $chosen
  }
  if ($data.color -eq 'mono') { $doc.DefaultPageSettings.Color = $false }
  elseif ($data.color -eq 'color') { $doc.DefaultPageSettings.Color = $true }
  $twoSided = $false
  if ($data.duplex -and $data.duplex -ne 'one-sided') {
    if (-not $doc.PrinterSettings.CanDuplex) { throw "$printerName cannot print on both sides of the paper." }
    $twoSided = $true
    if ($data.duplex -eq 'short-edge') { $doc.PrinterSettings.Duplex = [System.Drawing.Printing.Duplex]::Horizontal }
    else { $doc.PrinterSettings.Duplex = [System.Drawing.Printing.Duplex]::Vertical }
  }
  elseif ($data.duplex -eq 'one-sided') { $doc.PrinterSettings.Duplex = [System.Drawing.Printing.Duplex]::Simplex }
  if ($data.orientation -eq 'landscape') { $doc.DefaultPageSettings.Landscape = $true }
  elseif ($data.orientation -eq 'portrait') { $doc.DefaultPageSettings.Landscape = $false }
  if ($OutFile) {
    $doc.PrinterSettings.PrintToFile = $true
    $doc.PrinterSettings.PrintFileName = $OutFile
  }
  # Without the "Printing page 1" window.
  $doc.PrintController = New-Object System.Drawing.Printing.StandardPrintController

  # Copies in one job, one after another, so they come out in order on any driver. On both sides,
  # a copy with an odd number of pages ends with a blank back, so the next starts on a sheet of its own.
  $sequence = New-Object System.Collections.Generic.List[int]
  $copies = [Math]::Max(1, [int]$data.copies)
  for ($copy = 0; $copy -lt $copies; $copy++) {
    for ($i = 0; $i -lt $pages.Count; $i++) { $sequence.Add($i) }
    if ($twoSided -and ($pages.Count % 2) -eq 1 -and $copy -lt $copies - 1) { $sequence.Add(-1) }
  }
  $state = @{ Next = 0 }
  $margins = $data.margins

  $doc.add_QueryPageSettings({
    param($sender, $e)
    $entry = $sequence[$state.Next]
    if ($data.orientation -eq 'auto' -and $entry -ge 0) {
      # Turn the paper to the page: a wide page on paper that is tall, or the other way.
      $page = $pages[$entry]
      $paper = $e.PageSettings.PaperSize
      $e.PageSettings.Landscape = ($page.Width -gt $page.Height) -xor ($paper.Width -gt $paper.Height)
    }
  })

  $doc.add_PrintPage({
    param($sender, $e)
    $entry = $sequence[$state.Next]
    $state.Next = $state.Next + 1
    $e.HasMorePages = $state.Next -lt $sequence.Count
    if ($entry -lt 0) { return }
    $page = $pages[$entry]
    $g = $e.Graphics
    # The paper, as it lies; the drawing starts at the corner of what the printer can reach.
    $paperWidth = [double]$e.PageBounds.Width
    $paperHeight = [double]$e.PageBounds.Height
    $offsetX = [double]$e.PageSettings.HardMarginX
    $offsetY = [double]$e.PageSettings.HardMarginY
    $reach = $g.VisibleClipBounds
    # Where the page may go, on the paper: inside the margins and, unless printed at its own size,
    # inside what the printer can reach.
    $left = ConvertTo-Hundredths $margins.left
    $top = ConvertTo-Hundredths $margins.top
    $right = $paperWidth - (ConvertTo-Hundredths $margins.right)
    $bottom = $paperHeight - (ConvertTo-Hundredths $margins.bottom)
    if ($data.scale -ne 'actual') {
      $left = [Math]::Max($left, $offsetX)
      $top = [Math]::Max($top, $offsetY)
      $right = [Math]::Min($right, $offsetX + $reach.Width)
      $bottom = [Math]::Min($bottom, $offsetY + $reach.Height)
    }
    $boxWidth = [Math]::Max(1, $right - $left)
    $boxHeight = [Math]::Max(1, $bottom - $top)
    $k = 1.0
    $fit = [Math]::Min($boxWidth / $page.Width, $boxHeight / $page.Height)
    if ($data.scale -eq 'fit') { $k = $fit }
    elseif ($data.scale -eq 'shrink') { $k = [Math]::Min(1.0, $fit) }
    $drawWidth = $page.Width * $k
    $drawHeight = $page.Height * $k
    $x = $left + ($boxWidth - $drawWidth) / 2 - $offsetX
    $y = $top + ($boxHeight - $drawHeight) / 2 - $offsetY

    # A picture as sharp as the printer prints, within reason.
    $dpi = 300
    $resolution = $e.PageSettings.PrinterResolution.X
    if ($resolution -gt 0) { $dpi = [Math]::Min(600, [Math]::Max(150, $resolution)) }
    $widthPx = $drawWidth / 100 * $dpi
    $heightPx = $drawHeight / 100 * $dpi
    $most = 40000000
    if ($widthPx * $heightPx -gt $most) { $cut = [Math]::Sqrt($most / ($widthPx * $heightPx)); $widthPx *= $cut; $heightPx *= $cut }
    $picture = Get-Picture $page ([Math]::Max(1, [int]$widthPx)) ([Math]::Max(1, [int]$heightPx))
    try {
      $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $g.DrawImage($picture, [System.Drawing.RectangleF]::new([single]$x, [single]$y, [single]$drawWidth, [single]$drawHeight))
    }
    finally { if ($data.type -eq 'pdf') { $picture.Dispose() } }
  })

  $doc.Print()
}
catch {
  $problem = $_.Exception
  while ($problem.InnerException) { $problem = $problem.InnerException }
  [Console]::Error.WriteLine($problem.Message)
  exit 1
}
