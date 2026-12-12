# Session lights: a small always-on-top window, outside Claude, with one
# light per Claude Code session. Each session's mod writes its state to
# ~/.claude/session-lights/<id>.json; this window reads that folder every
# second. Red = waiting for you, amber = working, green = done.
# Drag to move; right-click for Exit. One instance only.
# A row that is not working has an x on its right: clicking it hides the row
# until that session changes state again (it runs, or waits for you).

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$dir = Join-Path $env:USERPROFILE '.claude\session-lights'
New-Item -ItemType Directory -Force -Path $dir | Out-Null

# A second copy (from /lights) asks the running window to come back on top
# and on screen, then leaves.
$showFile = Join-Path $dir 'show.flag'
$created = $false
$mutex = New-Object System.Threading.Mutex($true, 'Global\ClaudeSessionLights', [ref]$created)
if (-not $created) { Set-Content -Path $showFile -Value ''; exit }

Add-Type -Namespace Lights -Name Native -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool ReleaseCapture();
[DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr h, int msg, IntPtr w, IntPtr l);
[DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
[DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
[DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
[DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int i);
[DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
[DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int a, out int v, int s);
public struct RECT { public int L, T, R, B; }
// True when a visible window that is not always-on-top sits above this one
// and overlaps it: the window has lost its place on top.
public static bool Covered(IntPtr me) {
  RECT m; GetWindowRect(me, out m);
  for (IntPtr h = GetWindow(me, 3); h != IntPtr.Zero; h = GetWindow(h, 3)) {
    if (!IsWindowVisible(h) || (GetWindowLong(h, -20) & 8) != 0) continue;
    int cloaked; if (DwmGetWindowAttribute(h, 14, out cloaked, 4) == 0 && cloaked != 0) continue;
    RECT r; GetWindowRect(h, out r);
    if (r.L < m.R && m.L < r.R && r.T < m.B && m.T < r.B && r.R > r.L && r.B > r.T) return true;
  }
  return false;
}
'@
$posFile = Join-Path $dir 'window.pos'
$hiddenFile = Join-Path $dir 'hidden.json'

$colors = @{
  'needs-you' = [System.Drawing.Color]::FromArgb(230, 72, 52)
  'error'     = [System.Drawing.Color]::FromArgb(230, 72, 52)
  'working'   = [System.Drawing.Color]::FromArgb(240, 176, 32)
  'done'      = [System.Drawing.Color]::FromArgb(46, 170, 80)
}
$words = @{ 'needs-you' = 'מחכה לך'; 'error' = 'שגיאה'; 'working' = 'עובד'; 'done' = 'סיים' }
$staleMs = 180000
# A finished (green) session leaves the list after this long. The time counts
# from the later of its last state change and the last moment it was seen with
# subagents or background tasks running, so a long job that just ended is not
# already old.
$oldMs = 1200000
$script:lastBusy = @{}
# Old rows are counted on the footer line and shown only while this is on.
$script:showOld = $false
$script:oldCount = 0

# Hidden rows: session id -> the 'since' of the state it was hidden in. A new
# state gives a new 'since', so the row comes back by itself.
$script:hidden = @{}
if (Test-Path $hiddenFile) {
  try { (Get-Content $hiddenFile -Raw | ConvertFrom-Json).PSObject.Properties | ForEach-Object { $script:hidden[$_.Name] = [int64]$_.Value } } catch {}
}
function Save-Hidden { $script:hidden | ConvertTo-Json -Compress | Set-Content -Path $hiddenFile -Encoding UTF8 }
function Can-Hide($s) { $s.light -ne 'working' }
# Running subagents and other background work, in the row's second line.
function Agents-Text($n) { if ($n -eq 1) { 'סוכן משנה עובד' } else { "$n סוכני משנה עובדים" } }
function Background-Text($n) { if ($n -eq 1) { 'משימה רצה ברקע' } else { "$n משימות ברקע" } }
function Busy-Text($s) {
  $parts = @()
  if ($s.agentCount -gt 0) { $parts += Agents-Text $s.agentCount }
  if ($s.bgCount -gt 0) { $parts += Background-Text $s.bgCount }
  $parts -join ' · '
}

$form = New-Object System.Windows.Forms.Form
$form.FormBorderStyle = 'None'
$form.TopMost = $true
$form.ShowInTaskbar = $false
$form.BackColor = [System.Drawing.Color]::FromArgb(24, 24, 26)
$form.Opacity = 0.94
# Paint into a back buffer first, so a repaint never shows a half-drawn frame.
$form.GetType().GetProperty('DoubleBuffered', [Reflection.BindingFlags]'NonPublic,Instance').SetValue($form, $true)
$form.StartPosition = 'Manual'
$form.Width = 300
$form.Height = 40
$area = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$form.Location = New-Object System.Drawing.Point(($area.Right - 320), ($area.Bottom - 200))
if (Test-Path $posFile) {
  $p = (Get-Content $posFile) -split ','
  if ($p.Count -eq 2) {
    # A place saved on a monitor that is gone now would put the window off
    # every screen; keep the default place then.
    $saved = New-Object System.Drawing.Rectangle([int]$p[0], [int]$p[1], $form.Width, $form.Height)
    $seen = [System.Windows.Forms.Screen]::AllScreens | Where-Object { $_.WorkingArea.IntersectsWith($saved) }
    if ($seen) { $form.Location = $saved.Location }
  }
}

$font = New-Object System.Drawing.Font('Segoe UI', 9.5)
$small = New-Object System.Drawing.Font('Segoe UI', 8)
$script:rows = @()

# The session's name as the app shows it: the last custom-title record in its
# transcript. A transcript only grows, so each check reads just what was
# added since the last one, at most every 20 s. A transcript not found yet is
# looked for again after a minute.
$projects = Join-Path $env:USERPROFILE '.claude\projects'
$script:titles = @{}
$titleRx = [regex]'"customTitle":"((?:[^"\\]|\\.)*)"'
function Get-Title($id) {
  $now = [DateTime]::UtcNow
  $c = $script:titles[$id]
  if ($c -and ($now - $c.checked).TotalSeconds -lt $(if ($c.path) { 20 } else { 60 })) { return $c.title }
  if (-not $c -or -not $c.path -or -not [IO.File]::Exists($c.path)) {
    # Transcripts sit one level down: projects\<project>\<id>.jsonl.
    $path = $null
    foreach ($p in [IO.Directory]::EnumerateDirectories($projects)) {
      $try = Join-Path $p "$id.jsonl"
      if ([IO.File]::Exists($try)) { $path = $try; break }
    }
    $c = @{ path = $path; title = $(if ($c) { $c.title }); offset = 0L; checked = $now }
  }
  $c.checked = $now
  if ($c.path) {
    try {
      $fs = [IO.File]::Open($c.path, 'Open', 'Read', 'ReadWrite')
      if ($fs.Length -lt $c.offset) { $c.offset = 0L }
      if ($fs.Length -gt $c.offset) {
        [void]$fs.Seek($c.offset, 'Begin')
        $sr = New-Object IO.StreamReader($fs, [Text.Encoding]::UTF8)
        $chunk = $sr.ReadToEnd()
        # Stop at the last whole line, so a record half written is read next time.
        $end = $chunk.LastIndexOf("`n")
        if ($end -ge 0) {
          $hits = $titleRx.Matches($chunk.Substring(0, $end))
          if ($hits.Count) { $c.title = [regex]::Unescape($hits[$hits.Count - 1].Groups[1].Value) }
          $c.offset += [Text.Encoding]::UTF8.GetByteCount($chunk.Substring(0, $end + 1))
        }
      }
      $fs.Close()
    } catch {}
  }
  $script:titles[$id] = $c
  return $c.title
}

# Clicking a row opens its session in the desktop app. The app keeps a record
# per session, local_<id>.json, that names the CLI session id the mod writes;
# its file name is the app's id, which the claude:// link takes.
$script:links = @{}
function Open-Session($id) {
  # A session the app has no record of (one run in a terminal) is remembered
  # as '' so the next click does not search again.
  $local = $script:links[$id]
  if ($local -eq '') { return }
  if (-not $local) {
    $roots = @(Get-ChildItem (Join-Path $env:LOCALAPPDATA 'Claude-Data') -Directory -ErrorAction SilentlyContinue |
      ForEach-Object { Join-Path $_.FullName 'claude-code-sessions' }) + @(Join-Path $env:APPDATA 'Claude\claude-code-sessions')
    foreach ($r in $roots) {
      if (-not (Test-Path $r)) { continue }
      # The id is near the top of each record, so read only its start.
      $buf = New-Object char[] 400
      foreach ($file in [IO.Directory]::EnumerateFiles($r, 'local_*.json', 'AllDirectories')) {
        try {
          $sr = New-Object IO.StreamReader($file)
          $n = $sr.Read($buf, 0, $buf.Length); $sr.Close()
        } catch { continue }
        if ((New-Object string($buf, 0, $n)).Contains("`"cliSessionId`":`"$id`"")) {
          $local = [IO.Path]::GetFileNameWithoutExtension($file); break
        }
      }
      if ($local) { break }
    }
    $script:links[$id] = [string]$local
    if (-not $local) { return }
  }
  Start-Process "claude://claude.ai/epitaxy/$local"
}

function Read-Sessions {
  $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  $list = @()
  # The folder keeps a file for every session ever run. A live session
  # rewrites its file at least every minute, so a file untouched for longer
  # than $staleMs is skipped without opening it.
  $cutoff = [DateTime]::UtcNow.AddMilliseconds(-$staleMs)
  foreach ($f in Get-ChildItem -Path $dir -Filter '*.json' -ErrorAction SilentlyContinue) {
    if ($f.LastWriteTimeUtc -lt $cutoff) { continue }
    try { $s = [IO.File]::ReadAllText($f.FullName) | ConvertFrom-Json } catch { continue }
    if ($s.state -eq 'ended') { continue }
    if (($now - [int64]$s.updatedAt) -gt $staleMs) { continue }
    # A session whose main turn is done while subagents still run shows as
    # working (amber). Older copies of the mod write no 'agents'.
    # A label written from a prompt may hold the app's tags (<pasted_content
    # id="...">, one cut short at 40 characters); show the words alone.
    $s.label = (([string]$s.label) -replace '<[^>]*>', '' -replace '<[^>]*$', '').Trim()
    $n = [int]$(if ($s.PSObject.Properties['agents']) { $s.agents } else { 0 })
    $bg = [int]$(if ($s.PSObject.Properties['background']) { $s.background } else { 0 })
    $light = $(if ($s.state -eq 'done' -and ($n + $bg) -gt 0) { 'working' } else { $s.state })
    $s | Add-Member -NotePropertyName agentCount -NotePropertyValue $n -Force
    $s | Add-Member -NotePropertyName bgCount -NotePropertyValue $bg -Force
    $n += $bg
    $s | Add-Member -NotePropertyName busy -NotePropertyValue $n -Force
    $s | Add-Member -NotePropertyName light -NotePropertyValue $light -Force
    if ($n -gt 0) { $script:lastBusy[$s.id] = $now }
    $busySeen = $(if ($script:lastBusy.ContainsKey($s.id)) { [int64]$script:lastBusy[$s.id] } else { 0L })
    $old = $light -eq 'done' -and ($now - [Math]::Max([int64]$s.since, $busySeen)) -gt $oldMs
    $s | Add-Member -NotePropertyName old -NotePropertyValue $old -Force
    # The order within a group: a finished row counts from when its work really
    # ended, not from its last state change.
    $sortAt = $(if ($light -eq 'done') { [Math]::Max([int64]$s.since, $busySeen) } else { [int64]$s.since })
    $s | Add-Member -NotePropertyName sortAt -NotePropertyValue $sortAt -Force
    if ($script:hidden.ContainsKey($s.id)) {
      if ($script:hidden[$s.id] -eq [int64]$s.since -and $n -eq 0) { continue }
      $script:hidden.Remove($s.id); Save-Hidden
    }
    $s | Add-Member -NotePropertyName title -NotePropertyValue (Get-Title $s.id) -Force
    $list += $s
  }
  # A busy stamp older than $oldMs no longer changes any row's age.
  foreach ($id in @($script:lastBusy.Keys)) { if (($now - $script:lastBusy[$id]) -gt $oldMs) { $script:lastBusy.Remove($id) } }
  $rank = @{ 'needs-you' = 0; 'error' = 0; 'working' = 1; 'done' = 2 }
  return $list | Sort-Object { $rank[$_.light] }, { [int]$_.old }, { -$_.sortAt }
}

# The last line: how many old finished sessions are folded away (a click shows
# them), then how many rows do not fit the screen. '' when it has nothing to say.
function Footer-Text {
  $parts = @()
  if ($script:oldCount -gt 0) {
    $parts += $(if ($script:showOld) { 'הסתר ישנים' } else { "עוד $($script:oldCount) ישנים" })
  }
  if ($script:extra) { $parts += "+$($script:extra)" }
  $parts -join ' · '
}
# Below the last row; below the "no sessions" text when there are no rows.
function Footer-Y { if ($script:rows.Count) { 8 + 40 * $script:rows.Count } else { 30 } }

# Only as many rows as fit on the window's screen; the rest are counted on a
# last line. Sessions waiting for you or working sort first, so they stay.
$script:extra = 0
function Update-Rows {
  $all = @(Read-Sessions)
  $script:oldCount = @($all | Where-Object { $_.old }).Count
  # Nothing old left: the next row to age out starts folded away.
  if ($script:oldCount -eq 0) { $script:showOld = $false }
  if (-not $script:showOld) { $all = @($all | Where-Object { -not $_.old }) }
  $screen = [System.Windows.Forms.Screen]::FromControl($form).WorkingArea
  # Rows fill the space below the window's top; the window moves up only when
  # not even three rows fit there.
  $max = [Math]::Max(3, [Math]::Floor(($screen.Bottom - $form.Top - 36) / 40))
  $script:extra = [Math]::Max(0, $all.Count - $max)
  $script:rows = @($all | Select-Object -First $max)
  $footer = (Footer-Text) -ne ''
  $h = $(if ($script:rows.Count) { 8 + 40 * $script:rows.Count + $(if ($footer) { 20 } else { 0 }) } else { $(if ($footer) { 56 } else { 40 }) })
  if ($form.Height -ne $h) { $form.Height = $h }
  if ($form.Bottom -gt $screen.Bottom) { $form.Top = [Math]::Max($screen.Top, $screen.Bottom - $h) }
  # Repaint only when what the rows show has changed.
  $look = (@($script:rows | ForEach-Object { "$($_.id)|$($_.state)|$($_.agentCount)|$($_.bgCount)|$($_.title)|$($_.label)|$($_.cwd)|$($_.old)" }) -join "`n") + "|$($script:extra)|$($script:oldCount)|$($script:showOld)"
  if ($look -ne $script:look) { $script:look = $look; $form.Invalidate() }
  $breathing = @($script:rows | Where-Object { $_.busy -gt 0 }).Count -gt 0
  if ($script:breath -and $script:breath.Enabled -ne $breathing) { $script:breath.Enabled = $breathing }
}
$script:look = $null

$script:breath = New-Object System.Windows.Forms.Timer
$script:breath.Interval = 50
$script:breath.Add_Tick({
  $y = 8
  foreach ($s in $script:rows) {
    if ($s.busy -gt 0) { $form.Invalidate((New-Object System.Drawing.Rectangle(0, [Math]::Max(0, $y - 8), $LIGHT_BOX, $LIGHT_BOX))) }
    $y += 40
  }
})

# Hebrew lines are laid out right to left, so a mixed title reads correctly.
$rtl = New-Object System.Drawing.StringFormat([System.Drawing.StringFormatFlags]::DirectionRightToLeft)
$ltr = New-Object System.Drawing.StringFormat
function Draw-Line($g, $text, $f, $brush, $y) {
  $box = New-Object System.Drawing.RectangleF(32, $y, ($form.Width - 62), 18)
  $fmt = $(if ($text -match '^[^A-Za-z]*[֐-׿]') { $rtl } else { $ltr })
  $g.DrawString($text, $f, $brush, $box, $fmt)
}

# Breathing: while a session's subagents run, a ring grows out of its light
# and fades, once every BREATH_MS. Only the square around such a light is
# redrawn, 20 times a second, and only while one is on screen.
$BREATH_MS = 1600
# Text starts at x = 32, so the square and the ring stay left of it.
$LIGHT_BOX = 32
function Draw-Light($g, $s, $y) {
  $c = $colors[$s.light]; if (-not $c) { $c = [System.Drawing.Color]::Gray }
  if ($s.busy -gt 0) {
    $p = ([Environment]::TickCount % $BREATH_MS) / $BREATH_MS
    $r = 7 + 7 * $p
    $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb([int](255 * (1 - $p)), $c), 2)
    $g.DrawEllipse($pen, (17 - $r), ($y + 10 - $r), (2 * $r), (2 * $r))
    $pen.Dispose()
  }
  $b = New-Object System.Drawing.SolidBrush($c)
  $g.FillEllipse($b, 10, $y + 3, 14, 14)
  $b.Dispose()
}

$form.Add_Paint({
  param($sender, $e)
  $g = $e.Graphics
  $g.SmoothingMode = 'AntiAlias'
  $g.TextRenderingHint = 'ClearTypeGridFit'
  # A breathing frame asks for the light squares alone: draw just the lights.
  if ($e.ClipRectangle.Right -le $LIGHT_BOX) {
    $y = 8
    foreach ($s in $script:rows) { if ($s.busy -gt 0) { Draw-Light $g $s $y }; $y += 40 }
    return
  }
  $white = [System.Drawing.Brushes]::WhiteSmoke
  $grey = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(150, 150, 150))
  if ($script:rows.Count -eq 0) {
    $g.DrawString('אין סשנים פעילים', $small, $grey, 12, 12)
    $last = Footer-Text
    if ($last) { Draw-Line $g $last $small $grey (Footer-Y) }
    return
  }
  $y = 8
  foreach ($s in $script:rows) {
    Draw-Light $g $s $y
    # Line 1: the session's title (its first prompt, or the folder, until it
    # has one). Line 2: the folder and the state.
    $title = [string]$s.title
    if (-not $title) { $title = [string]$s.label }
    if ($title.Length -gt 34) { $title = $title.Substring(0, 34) + '…' }
    $what = $words[$s.state]
    if ($s.busy -gt 0) {
      $what = $(if ($s.state -eq 'done') { Busy-Text $s } else { "$what · $(Busy-Text $s)" })
    }
    $sub = "$($s.cwd) · $what"
    Draw-Line $g $title $font $white $y
    Draw-Line $g $sub $small $grey ($y + 18)
    if (Can-Hide $s) { $g.DrawString('×', $font, $grey, ($form.Width - 24), ($y + 9)) }
    $y += 40
  }
  $last = Footer-Text
  if ($last) { Draw-Line $g $last $small $grey (Footer-Y) }
})

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 1000
# Windows can drop an always-on-top window under others after sleep or a
# monitor change while it still reports itself on top, so every few seconds
# the window puts itself back on top (without taking focus), and back on a
# screen if the screens changed under it.
function Bring-Back {
  $here = New-Object System.Drawing.Rectangle($form.Left, $form.Top, $form.Width, $form.Height)
  if (-not ([System.Windows.Forms.Screen]::AllScreens | Where-Object { $_.WorkingArea.IntersectsWith($here) })) {
    $a = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
    $form.Location = New-Object System.Drawing.Point(($a.Right - 320), ($a.Bottom - 200))
  }
  # Only when something covers it: HWND_TOPMOST; NOSIZE | NOMOVE | NOACTIVATE.
  if ([Lights.Native]::Covered($form.Handle)) {
    [void][Lights.Native]::SetWindowPos($form.Handle, [IntPtr](-1), 0, 0, 0, 0, 0x13)
  }
}
$script:ticks = 0
$timer.Add_Tick({
  if ($script:dragging) { return }
  Update-Rows
  $script:ticks++
  if (Test-Path $showFile) { Remove-Item $showFile -ErrorAction SilentlyContinue; Bring-Back }
  elseif ($script:ticks % 5 -eq 0) { Bring-Back }
})
$timer.Start()

# Drag anywhere to move; the place is remembered. Once the mouse moves a few
# pixels with the button down, Windows' own move loop takes the window (as if
# its title bar were held), which moves smoothly; the rows do not refresh
# meanwhile. A press that never moved is a click.
$script:drag = $null
$script:moved = $false
$script:dragging = $false
$form.Add_MouseDown({ param($s, $e) if ($e.Button -eq 'Left') { $script:drag = $e.Location; $script:moved = $false } })
$form.Add_MouseMove({ param($s, $e)
  if (-not $script:drag -or $e.Button -ne 'Left') { return }
  if ([Math]::Abs($e.X - $script:drag.X) + [Math]::Abs($e.Y - $script:drag.Y) -lt 4) { return }
  $script:drag = $null
  $script:moved = $true
  $script:dragging = $true
  [void][Lights.Native]::ReleaseCapture()
  # WM_NCLBUTTONDOWN on HTCAPTION; returns when the button is let go.
  [void][Lights.Native]::SendMessage($form.Handle, 0xA1, [IntPtr]2, [IntPtr]::Zero)
  $script:dragging = $false
  Set-Content -Path $posFile -Value "$($form.Left),$($form.Top)"
})
$form.Add_MouseUp({ $script:drag = $null })

# A click on a row's x hides that row; a click anywhere else on the row opens
# its session in the app.
$form.Add_MouseClick({ param($sender, $e)
  if ($e.Button -ne 'Left' -or $script:moved) { return }
  # The footer line folds the old rows away or shows them.
  $fy = Footer-Y
  if ($script:oldCount -gt 0 -and $e.Y -ge $fy -and $e.Y -lt ($fy + 20)) {
    $script:showOld = -not $script:showOld
    Update-Rows
    return
  }
  $i = [Math]::Floor(($e.Y - 8) / 40)
  if ($i -lt 0 -or $i -ge $script:rows.Count) { return }
  $s = $script:rows[$i]
  if ($e.X -lt ($form.Width - 30)) { Open-Session $s.id; return }
  if (-not (Can-Hide $s)) { return }
  $script:hidden[$s.id] = [int64]$s.since; Save-Hidden
  Update-Rows
})
$form.Cursor = [System.Windows.Forms.Cursors]::Hand

$menu = New-Object System.Windows.Forms.ContextMenuStrip
[void]$menu.Items.Add('Exit', $null, { $timer.Stop(); $form.Close() })
$form.ContextMenuStrip = $menu

[System.Windows.Forms.Application]::Run($form)
$mutex.ReleaseMutex()
