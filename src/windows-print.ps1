# Draws a print job on a Windows printer through its driver, so it prints the same way on a
# page printer (A4, A5) and on a receipt printer that has a driver. Run by the Print Companion:
#   powershell -NoProfile -ExecutionPolicy Bypass -File windows-print.ps1 -Job job.json [-Printer "Name"] [-OutFile out.pdf]
# Keep this file plain ASCII: Windows PowerShell reads a script without a byte order mark in the
# computer's own code page.
param(
  [Parameter(Mandatory = $true)][string]$Job,
  [string]$Printer = '',
  [string]$OutFile = ''
)
$ErrorActionPreference = 'Stop'
try {
  Add-Type -AssemblyName System.Drawing
  $data = [System.IO.File]::ReadAllText($Job, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
  $state = @{ Lines = @($data.lines); Next = 0 }

  $doc = New-Object System.Drawing.Printing.PrintDocument
  $doc.DocumentName = [string]$data.title
  if ($Printer) { $doc.PrinterSettings.PrinterName = $Printer }
  if (-not $doc.PrinterSettings.IsValid) {
    if ($Printer) { throw "There is no printer called '$Printer' on this computer." }
    throw 'This computer has no default printer.'
  }
  if ($OutFile) {
    $doc.PrinterSettings.PrintToFile = $true
    $doc.PrinterSettings.PrintFileName = $OutFile
  }
  # Without the "Printing page 1" window.
  $doc.PrintController = New-Object System.Drawing.Printing.StandardPrintController

  $doc.add_PrintPage({
    param($sender, $e)
    $g = $e.Graphics
    # Hundredths of an inch, from the corner of the printable area.
    $area = $e.PageSettings.PrintableArea
    $pageWidth = $area.Width
    $pageHeight = $area.Height
    if ($e.PageSettings.Landscape) { $pageWidth = $area.Height; $pageHeight = $area.Width }
    # A receipt roll is printed edge to edge; on a page the receipt keeps to a column at the top.
    if ($pageWidth -lt 400) { $left = 2; $top = 0; $width = $pageWidth - 4; $size = 8 }
    else { $left = 40; $top = 40; $width = [Math]::Min($pageWidth - 80, 480); $size = 10 }
    $bottom = $pageHeight - $top

    $normal = New-Object System.Drawing.Font('Segoe UI', $size)
    $bold = New-Object System.Drawing.Font('Segoe UI', $size, [System.Drawing.FontStyle]::Bold)
    $large = New-Object System.Drawing.Font('Segoe UI', ($size * 1.5), [System.Drawing.FontStyle]::Bold)
    $black = [System.Drawing.Brushes]::Black
    $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::Black, 1)
    $near = New-Object System.Drawing.StringFormat
    $center = New-Object System.Drawing.StringFormat
    $center.Alignment = [System.Drawing.StringAlignment]::Center
    $far = New-Object System.Drawing.StringFormat
    $far.Alignment = [System.Drawing.StringAlignment]::Far
    $formats = @{ left = $near; center = $center; right = $far }
    $space = 12

    $y = [single]$top
    while ($state.Next -lt $state.Lines.Count) {
      $line = $state.Lines[$state.Next]
      $font = $normal
      if ($line.large) { $font = $large } elseif ($line.bold) { $font = $bold }
      $lineHeight = $font.GetHeight($g)
      $kind = [string]$line.kind
      $height = 0
      if ($kind -eq 'rule') { $height = 9 }
      elseif ($kind -eq 'gap') { $height = $lineHeight / 2 }
      elseif ($kind -eq 'text') { $height = $g.MeasureString([string]$line.text, $font, [int]$width).Height }
      elseif ($kind -eq 'pair') {
        $label = [string]$line.left
        $value = [string]$line.right
        $labelWidth = $g.MeasureString($label, $font).Width
        $valueWidth = $g.MeasureString($value, $font).Width
        if ($labelWidth + $space + $valueWidth -le $width) { $mode = 'one'; $height = $lineHeight }
        elseif ($valueWidth + $space -le $width * 0.6) {
          $mode = 'beside'
          $height = [Math]::Max($lineHeight, $g.MeasureString($label, $font, [int]($width - $valueWidth - $space)).Height)
        }
        else {
          $mode = 'under'
          $labelHeight = $g.MeasureString($label, $font, [int]$width).Height
          $height = $labelHeight + $g.MeasureString($value, $font, [int]$width).Height
        }
      }
      # What does not fit goes on the next page, unless this page is still empty.
      if (($y + $height) -gt $bottom -and $y -gt $top) { $e.HasMorePages = $true; return }

      if ($kind -eq 'rule') { $g.DrawLine($pen, [single]$left, [single]($y + 4), [single]($left + $width), [single]($y + 4)) }
      elseif ($kind -eq 'text') {
        $format = $formats[[string]$line.align]
        if (-not $format) { $format = $near }
        $g.DrawString([string]$line.text, $font, $black, [System.Drawing.RectangleF]::new($left, $y, $width, $height), $format)
      }
      elseif ($kind -eq 'pair') {
        if ($mode -eq 'one') {
          $box = [System.Drawing.RectangleF]::new($left, $y, $width, $height)
          $g.DrawString($label, $font, $black, $box, $near)
          $g.DrawString($value, $font, $black, $box, $far)
        }
        elseif ($mode -eq 'beside') {
          $g.DrawString($label, $font, $black, [System.Drawing.RectangleF]::new($left, $y, ($width - $valueWidth - $space), $height), $near)
          $g.DrawString($value, $font, $black, [System.Drawing.RectangleF]::new($left, $y, $width, $lineHeight), $far)
        }
        else {
          $g.DrawString($label, $font, $black, [System.Drawing.RectangleF]::new($left, $y, $width, $labelHeight), $near)
          $g.DrawString($value, $font, $black, [System.Drawing.RectangleF]::new($left, ($y + $labelHeight), $width, ($height - $labelHeight)), $far)
        }
      }
      $y += $height
      $state.Next = $state.Next + 1
    }
    $e.HasMorePages = $false
  })

  # Each copy is a job of its own: not every driver honours a copy count.
  $copies = [Math]::Max(1, [int]$data.copies)
  for ($copy = 0; $copy -lt $copies; $copy++) {
    $state.Next = 0
    $doc.Print()
  }
}
catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
