param([switch]$StartHidden, [switch]$ShowUsers)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Net.Http
Add-Type -Path (Join-Path $PSScriptRoot 'ServerProcessJob.cs')
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class SonoraConsoleWindow {
    [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr window, int command);
    [DllImport("dwmapi.dll")] public static extern int DwmSetWindowAttribute(IntPtr window, int attribute, ref int value, int size);
}
'@
[SonoraConsoleWindow]::ShowWindow([SonoraConsoleWindow]::GetConsoleWindow(), 0) | Out-Null
[System.Windows.Forms.Application]::EnableVisualStyles()

$root = Split-Path -Parent $PSScriptRoot
$settingsFile = Join-Path $root '.sonora\server-control.json'
$logFile = Join-Path $root '.sonora\logs\server-control.log'
$runner = Join-Path $root 'scripts\server-control-runner.cjs'
New-Item -ItemType Directory -Path (Split-Path $logFile) -Force | Out-Null
$created = $false
$mutex = New-Object System.Threading.Mutex($true, 'Local\SonoraServerControl', [ref]$created)
if (-not $created) {
    [System.Windows.Forms.MessageBox]::Show('Sonora Server is already running. Open it from the system tray.', 'Sonora Server') | Out-Null
    $mutex.Dispose()
    return
}

$script:serverProcess = $null
$script:serverJob = $null
$script:serverPort = $null
$script:adminBaseUrl = $null
$script:quitting = $false
$script:logPosition = [long]0
$script:startupTime = [datetime]::MinValue
$script:lastStatusUpdate = [datetime]::MinValue
$startMinimized = $false
try { if (Test-Path $settingsFile) { $startMinimized = [bool](Get-Content -Raw -LiteralPath $settingsFile | ConvertFrom-Json).startMinimized } } catch {}

$form = New-Object System.Windows.Forms.Form
$form.Text = 'Sonora Server'
$form.Size = New-Object System.Drawing.Size(1040, 700)
$form.MinimumSize = New-Object System.Drawing.Size(800, 560)
$form.StartPosition = 'CenterScreen'
$form.BackColor = [System.Drawing.Color]::FromArgb(17, 20, 28)
$form.ForeColor = [System.Drawing.Color]::FromArgb(237, 240, 249)
$form.Font = New-Object System.Drawing.Font('Segoe UI', 10)
$iconFile = Join-Path $root 'public\sonora-server.ico'
try { $form.Icon = New-Object System.Drawing.Icon($iconFile) }
catch { $form.Icon = [System.Drawing.SystemIcons]::Application }
$form.Add_HandleCreated({
    # Windows 11 uses the caption color; older Windows versions use dark mode.
    try {
        $dark = 1
        $caption = 0x1c1411
        $text = 0xf9f0ed
        [SonoraConsoleWindow]::DwmSetWindowAttribute($form.Handle, 20, [ref]$dark, 4) | Out-Null
        [SonoraConsoleWindow]::DwmSetWindowAttribute($form.Handle, 35, [ref]$caption, 4) | Out-Null
        [SonoraConsoleWindow]::DwmSetWindowAttribute($form.Handle, 36, [ref]$text, 4) | Out-Null
    } catch {}
})

$header = New-Object System.Windows.Forms.Label
$header.Text = 'Sonora Server'
$header.Font = New-Object System.Drawing.Font('Segoe UI Semibold', 18)
$header.AutoSize = $true
$header.Location = New-Object System.Drawing.Point(20, 16)
$form.Controls.Add($header)
$status = New-Object System.Windows.Forms.Label
$status.Text = 'Starting...'
$status.AutoSize = $true
$status.Location = New-Object System.Drawing.Point(23, 56)
$form.Controls.Add($status)
$memory = New-Object System.Windows.Forms.Label
$memory.Text = 'Server RAM: --'
$memory.AutoSize = $true
$memory.Anchor = 'Top,Right'
$memory.Location = New-Object System.Drawing.Point(825, 56)
$memory.ForeColor = [System.Drawing.Color]::FromArgb(170, 189, 218)
$form.Controls.Add($memory)

$buttons = New-Object System.Windows.Forms.FlowLayoutPanel
$buttons.Location = New-Object System.Drawing.Point(20, 88)
$buttons.Size = New-Object System.Drawing.Size(710, 44)
$buttons.Anchor = 'Top,Left,Right'
$form.Controls.Add($buttons)
function New-ControlButton([string]$text) {
    $button = New-Object System.Windows.Forms.Button
    $button.Text = $text
    $button.Size = New-Object System.Drawing.Size(122, 36)
    $button.FlatStyle = 'Flat'
    $button.BackColor = [System.Drawing.Color]::FromArgb(37, 43, 57)
    $button.ForeColor = [System.Drawing.Color]::White
    $button.FlatAppearance.BorderColor = [System.Drawing.Color]::FromArgb(65, 76, 96)
    $buttons.Controls.Add($button)
    return $button
}
$startButton = New-ControlButton 'Start server'
$stopButton = New-ControlButton 'Stop server'
$resetButton = New-ControlButton 'Reset'
$openButton = New-ControlButton 'Open Sonora'

$minimized = New-Object System.Windows.Forms.CheckBox
$minimized.Text = 'Start minimized to tray'
$minimized.Checked = $startMinimized
$minimized.AutoSize = $true
$minimized.Location = New-Object System.Drawing.Point(23, 140)
$form.Controls.Add($minimized)
$logBox = New-Object System.Windows.Forms.RichTextBox
$logBox.Location = New-Object System.Drawing.Point(20, 202)
$logBox.Size = New-Object System.Drawing.Size(724, 285)
$logBox.Anchor = 'Top,Bottom,Left,Right'
$logBox.BackColor = [System.Drawing.Color]::FromArgb(9, 11, 16)
$logBox.ForeColor = [System.Drawing.Color]::FromArgb(204, 215, 231)
$logBox.Font = New-Object System.Drawing.Font('Consolas', 9)
$logBox.BorderStyle = 'FixedSingle'
$logBox.ReadOnly = $true
$logBox.WordWrap = $false
$tabs = New-Object System.Windows.Forms.TabControl
$tabs.Location = New-Object System.Drawing.Point(20, 175)
$tabs.Size = New-Object System.Drawing.Size(984, 460)
$tabs.Anchor = 'Top,Bottom,Left,Right'
$tabs.DrawMode = 'OwnerDrawFixed'
$tabs.SizeMode = 'Fixed'
$tabs.ItemSize = New-Object System.Drawing.Size(112, 32)
$tabs.Add_DrawItem({ param($sender, $event)
    $selected = $event.Index -eq $sender.SelectedIndex
    $fill = if ($selected) { [System.Drawing.Color]::FromArgb(35, 49, 59) } else { [System.Drawing.Color]::FromArgb(25, 31, 41) }
    $ink = if ($selected) { [System.Drawing.Color]::FromArgb(166, 225, 202) } else { $form.ForeColor }
    $brush = New-Object System.Drawing.SolidBrush($fill)
    try { $event.Graphics.FillRectangle($brush, $event.Bounds) } finally { $brush.Dispose() }
    $flags = [System.Windows.Forms.TextFormatFlags]::HorizontalCenter -bor [System.Windows.Forms.TextFormatFlags]::VerticalCenter
    [System.Windows.Forms.TextRenderer]::DrawText($event.Graphics, $sender.TabPages[$event.Index].Text, $sender.Font, $event.Bounds, $ink, $flags)
    if ($selected) { $event.DrawFocusRectangle() }
})
$logsTab = New-Object System.Windows.Forms.TabPage
$logsTab.Text = 'Logs'
$usersTab = New-Object System.Windows.Forms.TabPage
$usersTab.Text = 'Users'
$usersTab.BackColor = $form.BackColor
$tabs.TabPages.Add($logsTab)
$tabs.TabPages.Add($usersTab)
$logBox.Dock = 'Fill'
$form.Controls.Add($tabs)
$userSummary = New-Object System.Windows.Forms.Label
$userSummary.Text = 'Waiting for the admin connection...'
$userSummary.AutoSize = $true
$userSummary.Font = New-Object System.Drawing.Font('Segoe UI Semibold', 11)

function New-DashboardButton([string]$text, [int]$width) {
    $button = New-Object System.Windows.Forms.Button
    $button.Text = $text
    $button.Size = New-Object System.Drawing.Size($width, 32)
    $button.FlatStyle = 'Flat'
    $button.BackColor = [System.Drawing.Color]::FromArgb(37, 43, 57)
    $button.ForeColor = $form.ForeColor
    $button.FlatAppearance.BorderColor = [System.Drawing.Color]::FromArgb(65, 76, 96)
    return $button
}
function New-DashboardBar {
    $bar = New-Object System.Windows.Forms.FlowLayoutPanel
    $bar.Dock = 'Fill'
    $bar.AutoSize = $true
    $bar.AutoSizeMode = 'GrowAndShrink'
    $bar.WrapContents = $true
    return $bar
}
function New-DashboardFilter([string[]]$items, [int]$width) {
    $box = New-Object System.Windows.Forms.ComboBox
    $box.DropDownStyle = 'DropDownList'
    $box.Width = $width
    $box.BackColor = $logBox.BackColor
    $box.ForeColor = $logBox.ForeColor
    if ($items.Count) { $box.Items.AddRange($items); $box.SelectedIndex = 0 }
    return $box
}
function New-DashboardSearch([string]$label) {
    $box = New-Object System.Windows.Forms.TextBox
    $box.Width = 215
    $box.AccessibleName = $label
    $box.BackColor = $logBox.BackColor
    $box.ForeColor = $logBox.ForeColor
    return $box
}
function New-DashboardLabel([string]$text) {
    $label = New-Object System.Windows.Forms.Label
    $label.Text = $text
    $label.AutoSize = $true
    $label.Margin = New-Object System.Windows.Forms.Padding(0, 7, 4, 0)
    return $label
}

$logsTab.BackColor = $form.BackColor
$logControls = New-DashboardBar
$logControls.Padding = New-Object System.Windows.Forms.Padding(8, 7, 8, 5)
$logSearch = New-DashboardSearch 'Search logs'
$logLevel = New-DashboardFilter @('All entries','Warnings and errors','Errors only') 162
$followLogs = New-Object System.Windows.Forms.CheckBox
$followLogs.Text = 'Follow live'
$followLogs.AutoSize = $true
$followLogs.Checked = $true
$followLogs.Margin = New-Object System.Windows.Forms.Padding(8, 7, 8, 0)
$copyLogs = New-DashboardButton 'Copy' 68
$openLogs = New-DashboardButton 'Open log file' 120
$logControls.Controls.AddRange(@((New-DashboardLabel 'Find'),$logSearch,$logLevel,$followLogs,$copyLogs,$openLogs))
$logLayout = New-Object System.Windows.Forms.TableLayoutPanel
$logLayout.Dock = 'Fill'
$logLayout.ColumnCount = 1
$logLayout.RowCount = 2
[void]$logLayout.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::AutoSize)))
[void]$logLayout.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Percent, 100)))
$logLayout.Controls.Add($logControls, 0, 0)
$logLayout.Controls.Add($logBox, 0, 1)
$logsTab.Controls.Add($logLayout)

$userList = New-Object System.Windows.Forms.ListView
$userList.Dock = 'Fill'
$userList.MinimumSize = New-Object System.Drawing.Size(0, 75)
$userList.View = 'Details'
$userList.FullRowSelect = $true
$userList.MultiSelect = $false
$userList.HideSelection = $false
$userList.ShowItemToolTips = $true
$userList.BackColor = $logBox.BackColor
$userList.ForeColor = $logBox.ForeColor
foreach ($column in @(@('Name',130),@('Private IP',144),@('Public IP',152),@('Google email',161),@('Access',81),@('Activity',106),@('Last seen',96),@('Device',74))) {
    [void]$userList.Columns.Add($column[0], [int]$column[1])
}
$userFilters = New-DashboardBar
$userSearch = New-DashboardSearch 'Search users by name, email, or IP'
$userFilter = New-DashboardFilter @('All users','Waitlist','Approved','Blocked','Visitors') 132
$refreshUsers = New-DashboardButton 'Refresh' 84
$userFilters.Controls.AddRange(@((New-DashboardLabel 'Find'),$userSearch,$userFilter,$refreshUsers))

$approveUser = New-DashboardButton 'Approve' 95
$approveUser.BackColor = [System.Drawing.Color]::FromArgb(36, 94, 75)
$waitlistUser = New-DashboardButton 'Return to waitlist' 150
$banUser = New-DashboardButton 'Ban' 80
$banUser.BackColor = [System.Drawing.Color]::FromArgb(112, 48, 60)
$allowUser = New-DashboardButton 'Unban visitor' 116
$banIP = New-DashboardButton 'Block last IP' 106
$allowIP = New-DashboardButton 'Allow last IP' 106
$userActions = New-DashboardBar
$userActions.Controls.AddRange(@($approveUser,$waitlistUser,$banUser,$allowUser,$banIP,$allowIP))

$lookupLocation = New-DashboardButton 'Look up location' 130
$lookupLocation.Enabled = $false
$locationText = New-DashboardLabel 'Select a user or guest.'
$locationText.MaximumSize = New-Object System.Drawing.Size(500, 0)
$locationCredit = New-Object System.Windows.Forms.LinkLabel
$locationCredit.Text = 'IP geolocation by DB-IP'
$locationCredit.AutoSize = $true
$locationCredit.LinkColor = $memory.ForeColor
$locationCredit.VisitedLinkColor = $memory.ForeColor
$locationCredit.Margin = New-Object System.Windows.Forms.Padding(8, 7, 4, 0)
$locationCredit.Add_LinkClicked({ Start-Process 'https://db-ip.com/' })
$locationBar = New-DashboardBar
$locationBar.Controls.AddRange(@($lookupLocation,$locationText,$locationCredit))

$blockedIPs = New-DashboardFilter @() 230
$unblockSavedIP = New-DashboardButton 'Unblock saved IP' 148
$ipActions = New-DashboardBar
$ipActions.Controls.AddRange(@((New-DashboardLabel 'Saved IP blocks'),$blockedIPs,$unblockSavedIP))
$userResult = New-Object System.Windows.Forms.Label
$userResult.Text = 'Select a row to manage access.'
$userResult.AutoSize = $true
$userResult.Dock = 'Fill'
$userResult.MaximumSize = New-Object System.Drawing.Size(935, 0)
$userResult.Padding = New-Object System.Windows.Forms.Padding(0, 6, 0, 0)
$userResult.ForeColor = $memory.ForeColor

$userLayout = New-Object System.Windows.Forms.TableLayoutPanel
$userLayout.Dock = 'Fill'
$userLayout.ColumnCount = 1
$userLayout.RowCount = 7
$userLayout.Padding = New-Object System.Windows.Forms.Padding(10)
[void]$userLayout.ColumnStyles.Add((New-Object System.Windows.Forms.ColumnStyle([System.Windows.Forms.SizeType]::Percent, 100)))
foreach ($kind in @('AutoSize','AutoSize','Percent','AutoSize','AutoSize','AutoSize','AutoSize')) {
    $style = New-Object System.Windows.Forms.RowStyle
    $style.SizeType = [System.Windows.Forms.SizeType]::$kind
    if ($kind -eq 'Percent') { $style.Height = 100 }
    [void]$userLayout.RowStyles.Add($style)
}
$userLayout.Controls.Add($userSummary, 0, 0)
$userLayout.Controls.Add($userFilters, 0, 1)
$userLayout.Controls.Add($userList, 0, 2)
$userLayout.Controls.Add($userActions, 0, 3)
$userLayout.Controls.Add($locationBar, 0, 4)
$userLayout.Controls.Add($ipActions, 0, 5)
$userLayout.Controls.Add($userResult, 0, 6)
$usersTab.Controls.Add($userLayout)

$script:selectedVisitorId = ''
$script:selectedAccountId = ''
$script:selectedLocationIp = ''
$script:locationLookup = $null
$script:userRows = @{}
$script:userSnapshot = $null
$script:renderingUsers = $false
$script:userHttp = New-Object System.Net.Http.HttpClient
$script:userHttp.Timeout = [TimeSpan]::FromSeconds(4)
$script:userRequest = $null
$script:userAction = $null
$script:lastUsersRefresh = [datetime]::MinValue
function Set-AdminHeader {
    $tokenFile = Join-Path $root '.sonora\admin-token'
    if (-not $script:adminBaseUrl -or -not (Test-Path -LiteralPath $tokenFile)) { return $false }
    try {
        $token = [System.IO.File]::ReadAllText($tokenFile).Trim()
        if ($token -notmatch '^[a-f0-9]{64}$') { return $false }
        $script:userHttp.DefaultRequestHeaders.Remove('X-Sonora-Admin') | Out-Null
        $script:userHttp.DefaultRequestHeaders.Add('X-Sonora-Admin', $token)
        return $true
    } catch { return $false }
}
function Refresh-Users {
    if ($script:userRequest -or $script:userAction) { return }
    $script:lastUsersRefresh = Get-Date
    if (-not (Set-AdminHeader)) { $userSummary.Text = 'Admin connection unavailable. Start Sonora to manage access.'; return }
    $script:userRequest = $script:userHttp.GetAsync($script:adminBaseUrl + '/users')
}
function Set-SelectedAccess([bool]$blocked, [string]$scope = 'visitor') {
    if ($script:userAction) { return }
    if (-not $script:selectedVisitorId) { $userResult.Text = 'Select a visitor first.'; return }
    if (-not (Set-AdminHeader)) { $userResult.Text = 'Admin connection unavailable.'; return }
    $body = @{id=$script:selectedVisitorId;blocked=$blocked;scope=$scope} | ConvertTo-Json -Compress
    $content = New-Object System.Net.Http.StringContent($body, [System.Text.Encoding]::UTF8, 'application/json')
    $script:userAction = $script:userHttp.PostAsync(($script:adminBaseUrl + '/access'), $content)
    $banUser.Enabled = $false; $allowUser.Enabled = $false; $banIP.Enabled = $false; $allowIP.Enabled = $false
    $userResult.Text = 'Applying access change...'
}
$banUser.Add_Click({ if ($script:selectedAccountId) { Set-SelectedAccountAccess 'blocked' } else { Set-SelectedAccess $true }; Sync-UserSelection })
$allowUser.Add_Click({ Set-SelectedAccess $false; Sync-UserSelection })
$banIP.Add_Click({ Set-SelectedAccess $true 'ip'; Sync-UserSelection })
$allowIP.Add_Click({ Set-SelectedAccess $false 'ip'; Sync-UserSelection })

function Set-SelectedAccountAccess([string]$access) {
    if ($script:userAction -or -not $script:selectedAccountId) { return }
    if (-not (Set-AdminHeader)) { $userResult.Text = 'Admin connection unavailable.'; return }
    $body = @{uid=$script:selectedAccountId;access=$access} | ConvertTo-Json -Compress
    $content = New-Object System.Net.Http.StringContent($body, [System.Text.Encoding]::UTF8, 'application/json')
    $script:userAction = $script:userHttp.PostAsync(($script:adminBaseUrl + '/account-access'), $content)
    $userResult.Text = 'Updating account access...'
    Sync-UserSelection
}
function Sync-UserSelection {
    if ($script:renderingUsers) { return }
    $selected = $null
    if ($userList.SelectedItems.Count -eq 1) { $selected = $script:userRows[[string]$userList.SelectedItems[0].Tag] }
    $script:selectedVisitorId = [string]$selected.visitorId
    $script:selectedAccountId = [string]$selected.uid
    $available = $null -eq $script:userAction
    $hasRemoteIP = $selected -and $selected.visitorId -and $selected.ip -and $selected.ip -notin @('127.0.0.1','::1')
    $approveUser.Enabled = $available -and $selected.uid -and $selected.access -ne 'approved'
    $waitlistUser.Enabled = $available -and $selected.uid -and $selected.access -eq 'approved'
    $banUser.Enabled = $available -and $selected -and $selected.access -ne 'blocked' -and -not $selected.userBlocked
    $allowUser.Enabled = $available -and $selected -and -not $selected.uid -and $selected.userBlocked
    $banIP.Enabled = $available -and $hasRemoteIP -and -not $selected.ipBlocked
    $allowIP.Enabled = $available -and $hasRemoteIP -and $selected.ipBlocked
    $unblockSavedIP.Enabled = $available -and ($blockedIPs.SelectedIndex -ge 0)
    $ip = [string]$selected.locationIp
    if (-not $selected) { $locationText.Text = 'Select a user or guest.' }
    elseif (-not $ip) { $locationText.Text = 'This visitor has no public IP on record.' }
    elseif ($ip -ne $script:selectedLocationIp) {
        $locationText.Text = if ($script:locationLookup.Ip -eq $ip) { 'Looking up location...' } else { 'Estimate from the public IP.' }
    }
    $script:selectedLocationIp = $ip
    $lookupLocation.Enabled = [bool]$ip -and -not $script:locationLookup
}
function Start-LocationLookup {
    if (-not $script:selectedLocationIp -or $script:locationLookup) { return }
    $node = Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $node) { $locationText.Text = 'Node.js is required for the location lookup.'; return }
    $process = $null
    try {
        $info = New-Object System.Diagnostics.ProcessStartInfo
        $info.FileName = $node.Source
        $info.Arguments = '"' + (Join-Path $root 'scripts\visitor-location.cjs') + '"'
        $info.WorkingDirectory = $root
        $info.UseShellExecute = $false
        $info.CreateNoWindow = $true
        $info.RedirectStandardInput = $true
        $info.RedirectStandardOutput = $true
        $info.StandardOutputEncoding = [System.Text.Encoding]::UTF8
        $process = [System.Diagnostics.Process]::Start($info)
        $output = $process.StandardOutput.ReadToEndAsync()
        $process.StandardInput.WriteLine($script:selectedLocationIp)
        $process.StandardInput.Close()
        $script:locationLookup = @{ Process = $process; Output = $output; Ip = $script:selectedLocationIp }
        $locationText.Text = 'Looking up location...'
        $lookupLocation.Enabled = $false
    } catch {
        if ($process) { $process.Dispose() }
        $locationText.Text = 'Location lookup unavailable. Try again later.'
    }
}
function Complete-LocationLookup {
    $lookup = $script:locationLookup
    if (-not $lookup -or -not $lookup.Output.IsCompleted) { return }
    $message = 'Location lookup unavailable. Try again later.'
    try {
        $result = $lookup.Output.GetAwaiter().GetResult() | ConvertFrom-Json
        if ($result.location) { $message = 'Approximate location: ' + $result.location }
        elseif ($null -ne $result.location) { $message = 'No approximate location found.' }
    } catch {} finally {
        $lookup.Process.Dispose()
        $script:locationLookup = $null
    }
    if ($lookup.Ip -eq $script:selectedLocationIp) { $locationText.Text = $message }
    $lookupLocation.Enabled = [bool]$script:selectedLocationIp
}
function Format-ActivityTime([long]$time) {
    if ($time -le 0) { return '-' }
    return [DateTimeOffset]::FromUnixTimeMilliseconds($time).ToLocalTime().ToString('dd/MM HH:mm:ss')
}
function Get-VisitorAddress($entry) {
    $address = $null
    if (-not [System.Net.IPAddress]::TryParse([string]$entry.ip, [ref]$address)) { return }
    if ($address.IsIPv4MappedToIPv6) { $address = $address.MapToIPv4() }
    $private = $entry.connection -eq 'Tailnet proxy' -or [System.Net.IPAddress]::IsLoopback($address)
    $bytes = $address.GetAddressBytes()
    if ($bytes.Length -eq 4) {
        $first, $second, $third = $bytes
        $private = $private -or $first -eq 10 -or
            ($first -eq 100 -and $second -ge 64 -and $second -le 127) -or
            ($first -eq 169 -and $second -eq 254) -or
            ($first -eq 172 -and $second -ge 16 -and $second -le 31) -or
            ($first -eq 192 -and $second -eq 168)
        if ($first -eq 0 -or $first -ge 224 -or
            ($first -eq 192 -and $second -eq 0 -and $third -in @(0, 2)) -or
            ($first -eq 198 -and ($second -in @(18, 19) -or ($second -eq 51 -and $third -eq 100))) -or
            ($first -eq 203 -and $second -eq 0 -and $third -eq 113)) { return }
    } else {
        $private = $private -or $address.IsIPv6LinkLocal -or $address.IsIPv6SiteLocal -or (($bytes[0] -band 0xfe) -eq 0xfc)
        if (-not $private -and (($bytes[0] -band 0xe0) -ne 0x20 -or
            ($bytes[0] -eq 0x20 -and $bytes[1] -eq 1 -and $bytes[2] -eq 0x0d -and $bytes[3] -eq 0xb8) -or
            ($bytes[0] -eq 0x3f -and $bytes[1] -eq 0xff -and $bytes[2] -lt 0x10))) { return }
    }
    $kind = if ($private) { 'Private' } else { 'Public' }
    return @{ Kind = $kind; Value = $address.ToString() }
}
function Render-Users {
    if (-not $script:userSnapshot) { return }
    $json = $script:userSnapshot
    $accounts = @($json.accounts | Where-Object { $_.uid })
    $visitors = @($json.users | Where-Object { -not $_.accountId })
    $pendingCount = @($accounts | Where-Object { $_.access -eq 'pending' }).Count
    $onlineCount = @($accounts | Where-Object { $_.online -and $_.access -eq 'approved' }).Count
    $usersTab.Text = if ($pendingCount) { "Users ($pendingCount)" } else { 'Users' }
    $userSummary.Text = "$pendingCount awaiting approval   |   $onlineCount active accounts   |   $($accounts.Count) accounts   |   $($visitors.Count) visitors"

    $accountAddresses = @{}
    $accountVisits = $json.users | Where-Object accountId | Sort-Object lastSeen -Descending
    foreach ($visit in $accountVisits) {
        $address = Get-VisitorAddress $visit
        if (-not $address) { continue }
        $accountId = [string]$visit.accountId
        if (-not $accountAddresses.ContainsKey($accountId)) { $accountAddresses[$accountId] = @{} }
        $known = $accountAddresses[$accountId]
        if (-not $known.ContainsKey($address.Kind)) { $known[$address.Kind] = $address.Value }
    }

    $accountRows = @($accounts | Sort-Object @{Expression={ if ($_.access -eq 'pending') { 0 } elseif ($_.online) { 1 } else { 2 } }}, @{Expression={[long]$_.lastSeen};Descending=$true})
    $guestRows = @($visitors | ForEach-Object {
        [pscustomobject]@{
            visitorId=$_.id; name=$_.name; access=$(if ($_.userBlocked) { 'blocked' } else { 'visitor' })
            online=$_.online; activity=$_.activity; lastSeen=$_.lastSeen; firstSeen=$_.firstSeen; device=$_.device
            browser=$_.browser; connection=$_.connection; ip=$_.ip; ipBlocked=$_.ipBlocked; userBlocked=$_.userBlocked
        }
    })
    $query = $userSearch.Text.Trim()
    $filter = [string]$userFilter.SelectedItem
    $selectedKey = if ($userList.SelectedItems.Count -eq 1) { [string]$userList.SelectedItems[0].Tag } else { '' }
    $priorRows = @{}
    foreach ($item in $userList.Items) { $priorRows[[string]$item.Tag] = $item }
    $script:renderingUsers = $true
    $userList.BeginUpdate()
    try {
        $script:userRows = @{}
        $index = 0
        foreach ($entry in @($accountRows + $guestRows)) {
            if (($filter -eq 'Waitlist' -and $entry.access -ne 'pending') -or
                ($filter -eq 'Approved' -and ($entry.access -ne 'approved' -or $entry.ipBlocked)) -or
                ($filter -eq 'Blocked' -and $entry.access -ne 'blocked' -and -not $entry.ipBlocked) -or
                ($filter -eq 'Visitors' -and $entry.uid)) { continue }
            $addresses = @{}
            if ($entry.uid -and $accountAddresses.ContainsKey([string]$entry.uid)) { $addresses = $accountAddresses[[string]$entry.uid] }
            $currentAddress = Get-VisitorAddress $entry
            if ($currentAddress) { $addresses[$currentAddress.Kind] = $currentAddress.Value }
            $matchText = "$($entry.name) $($entry.email) $($addresses.Private) $($addresses.Public) $($entry.ip) $($entry.device) $($entry.browser)"
            if ($query -and $matchText.IndexOf($query, [StringComparison]::OrdinalIgnoreCase) -lt 0) { continue }
            $key = if ($entry.uid) { 'account:' + $entry.uid } else { 'visitor:' + $entry.visitorId }
            $entry | Add-Member -NotePropertyName locationIp -NotePropertyValue $addresses.Public -Force
            $script:userRows[$key] = $entry
            $access = if ($entry.access -eq 'blocked') { 'Banned' } elseif ($entry.ipBlocked) { 'IP blocked' } elseif ($entry.access -eq 'pending') { 'Waitlist' } elseif ($entry.uid) { 'Approved' } else { 'Guest' }
            $activity = if ($entry.access -eq 'pending') { 'Awaiting approval' } elseif (-not $entry.lastSeen) { '-' } elseif ($entry.online) { $entry.activity } else { 'Away - ' + $entry.activity }
            $privateIp = if ($addresses.Private) { $addresses.Private } else { 'Unavailable' }
            $publicIp = if ($addresses.Public) { $addresses.Public } else { 'Unavailable' }
            $values = @([string]$entry.name,$privateIp,$publicIp,[string]$entry.email,$access,[string]$activity,(Format-ActivityTime $entry.lastSeen),[string]$entry.device)
            $row = $priorRows[$key]
            if (-not $row) {
                $row = New-Object System.Windows.Forms.ListViewItem($values[0])
                $row.Tag = $key
                for ($i = 1; $i -lt $values.Count; $i++) { [void]$row.SubItems.Add($values[$i]) }
                [void]$userList.Items.Insert($index, $row)
            } else {
                for ($i = 0; $i -lt $values.Count; $i++) { if ($row.SubItems[$i].Text -ne $values[$i]) { $row.SubItems[$i].Text = $values[$i] } }
                if ($row.Index -ne $index) { $userList.Items.Remove($row); [void]$userList.Items.Insert($index, $row) }
            }
            $row.ForeColor = if ($access -in @('Banned','IP blocked')) { [System.Drawing.Color]::Salmon } elseif ($entry.access -eq 'pending') { [System.Drawing.Color]::Khaki } elseif ($entry.online -and $entry.uid) { [System.Drawing.Color]::LightGreen } else { $logBox.ForeColor }
            $first = if ($entry.requestedAt) { $entry.requestedAt } else { $entry.firstSeen }
            $details = @($entry.email, $entry.browser, $entry.connection, "Private IP: $privateIp", "Public IP: $publicIp")
            if ($entry.ip) { $details += "Last connection IP: $($entry.ip)" }
            $row.ToolTipText = ($details + ('First seen: ' + (Format-ActivityTime $first)) | Where-Object { $_ }) -join "`n"
            if ($key -eq $selectedKey) { $row.Selected = $true }
            $index++
        }
        foreach ($row in $priorRows.Values) { if (-not $script:userRows.ContainsKey([string]$row.Tag)) { $userList.Items.Remove($row) } }
    } finally {
        $userList.EndUpdate()
        $script:renderingUsers = $false
    }
    Sync-UserSelection
}

$approveUser.Add_Click({ Set-SelectedAccountAccess 'approved' })
$waitlistUser.Add_Click({ Set-SelectedAccountAccess 'pending' })
$lookupLocation.Add_Click({ Start-LocationLookup })
$userSearch.Add_TextChanged({ Render-Users })
$userFilter.Add_SelectedIndexChanged({ Render-Users })
$userList.Add_SelectedIndexChanged({ Sync-UserSelection })
$blockedIPs.Add_SelectedIndexChanged({ Sync-UserSelection })
$unblockSavedIP.Add_Click({
    if ($script:userAction -or -not $blockedIPs.SelectedItem) { return }
    if (-not (Set-AdminHeader)) { $userResult.Text = 'Admin connection unavailable.'; return }
    $body = @{ip=[string]$blockedIPs.SelectedItem;blocked=$false} | ConvertTo-Json -Compress
    $content = New-Object System.Net.Http.StringContent($body, [System.Text.Encoding]::UTF8, 'application/json')
    $script:userAction = $script:userHttp.PostAsync(($script:adminBaseUrl + '/ip-access'), $content)
    $userResult.Text = 'Removing IP block...'
    Sync-UserSelection
})
$refreshUsers.Add_Click({ Refresh-Users })
$tabs.Add_SelectedIndexChanged({ if ($tabs.SelectedTab -eq $usersTab) { Refresh-Users } })
Sync-UserSelection

$tray = New-Object System.Windows.Forms.NotifyIcon
$tray.Icon = $form.Icon
$tray.Text = 'Sonora Server'
$tray.Visible = $true
$trayMenu = New-Object System.Windows.Forms.ContextMenuStrip
$showItem = $trayMenu.Items.Add('Open Sonora Server')
$trayMenu.Items.Add('-') | Out-Null
$exitItem = $trayMenu.Items.Add('Exit and stop server')
$tray.ContextMenuStrip = $trayMenu

$script:logLines = New-Object 'System.Collections.Generic.Queue[string]'
$script:logRemainder = ''
function Get-LogSeverity([string]$line) {
    if ($line -match '(?i)\b(error|fatal|exception|failed|failure)\b') { return 2 }
    if ($line -match '(?i)\b(warn|warning|deprecated)\b') { return 1 }
    return 0
}
function Add-VisibleLog([string]$line) {
    if ($logSearch.Text -and $line.IndexOf($logSearch.Text, [StringComparison]::OrdinalIgnoreCase) -lt 0) { return }
    $level = Get-LogSeverity $line
    if ($level -lt $logLevel.SelectedIndex) { return }
    $logBox.SelectionStart = $logBox.TextLength
    $logBox.SelectionLength = 0
    $logBox.SelectionColor = if ($level -eq 2) { [System.Drawing.Color]::Salmon } elseif ($level -eq 1) { [System.Drawing.Color]::Khaki } else { $logBox.ForeColor }
    $logBox.AppendText($line + [Environment]::NewLine)
}
function Move-LogToEnd {
    $logBox.SelectionStart = $logBox.TextLength
    $logBox.SelectionLength = 0
    $logBox.ScrollToCaret()
}
function Render-Logs {
    $logBox.Clear()
    foreach ($line in $script:logLines) { Add-VisibleLog $line }
    if ($followLogs.Checked) { Move-LogToEnd }
    else { $logBox.SelectionStart = 0; $logBox.ScrollToCaret() }
}
function Add-LogLines([string[]]$lines) {
    $trimmed = $false
    foreach ($line in $lines) {
        $clean = $line.TrimEnd([char]13)
        if ($clean.Length -gt 4000) { $clean = $clean.Substring(0, 4000) + '...' }
        $script:logLines.Enqueue($clean)
        if ($script:logLines.Count -gt 1400) { $null = $script:logLines.Dequeue(); $trimmed = $true }
        if ($followLogs.Checked) { Add-VisibleLog $clean }
    }
    if ($followLogs.Checked) {
        if ($trimmed -and ($logSearch.Text -or $logLevel.SelectedIndex -gt 0)) { Render-Logs; return }
        if ($trimmed) {
            $firstKept = $logBox.GetFirstCharIndexFromLine([math]::Max(0, $logBox.Lines.Length - 1401))
            if ($firstKept -gt 0) { $logBox.Select(0, $firstKept); $logBox.SelectedText = '' }
        }
        Move-LogToEnd
    }
}
$logSearch.Add_TextChanged({ Render-Logs })
$logLevel.Add_SelectedIndexChanged({ Render-Logs })
$followLogs.Add_CheckedChanged({ if ($followLogs.Checked) { Render-Logs } })
$copyLogs.Add_Click({
    $text = if ($logBox.SelectionLength) { $logBox.SelectedText } else { $logBox.Text }
    if ($text) { try { [System.Windows.Forms.Clipboard]::SetText($text) } catch { Add-Log 'Windows clipboard was unavailable.' } }
})
$openLogs.Add_Click({ if (Test-Path -LiteralPath $logFile) { Start-Process -FilePath notepad.exe -ArgumentList ('"' + $logFile + '"') } })
function Add-Log([string]$message) { Add-LogLines @("[$((Get-Date).ToString('HH:mm:ss'))] $message") }
function Test-ServerPort([int]$port) {
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $result = $client.BeginConnect('127.0.0.1', $port, $null, $null)
        if (-not $result.AsyncWaitHandle.WaitOne(150)) { return $false }
        $client.EndConnect($result)
        return $true
    } catch { return $false } finally { $client.Close() }
}
function Start-Sonora {
    if ($script:serverProcess) {
        if (-not $script:serverProcess.HasExited) { return }
        if (-not (Stop-Sonora)) { return }
    }
    $node = Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $node) { Add-Log 'Node.js was not found. Install Node.js or add it to PATH.'; $status.Text = 'Node.js not found'; return }
    if (-not (Test-Path (Join-Path $root 'dist\server.cjs'))) { Add-Log 'The production build is missing. Run npm run build in the Sonora folder.'; $status.Text = 'Build missing'; return }
    try {
        Push-Location -LiteralPath $root
        try {
            $config = & $node.Source $runner --ports
            if ($LASTEXITCODE -ne 0) { throw 'Could not read Sonora port configuration. Check PORT and SONORA_ADMIN_PORT.' }
            $ports = $config | ConvertFrom-Json
        } finally { Pop-Location }
        $script:serverPort = [int]$ports.serverPort
        $script:adminBaseUrl = "http://127.0.0.1:$($ports.adminPort)"
        foreach ($port in @($script:serverPort, $ports.adminPort)) {
            if (Test-ServerPort $port) {
                $status.Text = "Port $port is already in use"
                Add-Log ($status.Text + '. Free the port before starting Sonora here.')
                return
            }
        }
        $info = New-Object System.Diagnostics.ProcessStartInfo
        $info.FileName = $node.Source
        $info.Arguments = '"' + $runner + '" --managed'
        $info.WorkingDirectory = $root
        $info.UseShellExecute = $false
        $info.CreateNoWindow = $true
        # The server waits on stdin until it has been assigned to the tray job.
        $info.RedirectStandardInput = $true
        $info.EnvironmentVariables['DOTENV_CONFIG_QUIET'] = 'true'
        $info.EnvironmentVariables['PORT'] = [string]$script:serverPort
        $info.EnvironmentVariables['SONORA_ADMIN_PORT'] = [string]$ports.adminPort

        # Start the tray view at the end of the existing log. Capture the byte
        # offset before spawning Node so early startup output is included.
        $previousLog = Get-Item -LiteralPath $logFile -ErrorAction SilentlyContinue
        $startupOffset = if ($previousLog) { $previousLog.Length } else { 0L }
        $script:serverProcess = [System.Diagnostics.Process]::Start($info)
        $script:serverJob = [SonoraServerProcessJob]::Attach($script:serverProcess)
        $script:serverProcess.StandardInput.WriteLine('start')
        $script:serverProcess.StandardInput.Flush()
        $script:logPosition = $startupOffset
        $logBox.Clear()
        $script:startupTime = Get-Date
        $script:lastStatusUpdate = [datetime]::MinValue
        $status.Text = 'Starting server...'
        Add-Log 'Starting Sonora server...'
    } catch {
        $message = $_.Exception.Message
        $null = Stop-Sonora
        $status.Text = 'Could not start'
        Add-Log $message
    }
}
function Stop-Sonora {
    if ($script:serverProcess) {
        try {
            if ($script:serverJob) {
                $script:serverJob.Dispose()
                $script:serverJob = $null
            } elseif (-not $script:serverProcess.HasExited) {
                # Startup failed before assigning the process. It is still waiting for stdin.
                $script:serverProcess.StandardInput.Close()
            }
            $script:serverProcess.WaitForExit(5000) | Out-Null
        } catch { Add-Log "Could not stop server: $($_.Exception.Message)"; return $false }
        if (-not $script:serverProcess.HasExited) { Add-Log 'Server did not stop.'; return $false }
        $script:serverProcess.Dispose()
        $script:serverProcess = $null
    }
    $status.Text = 'Stopped'
    $memory.Text = 'Server RAM: --'
    return $true
}
function Show-Control { $form.Show(); $form.WindowState = 'Normal'; $form.Activate() }
$startButton.Add_Click({ Start-Sonora })
$stopButton.Add_Click({ if (Stop-Sonora) { Add-Log 'Server stopped.' } })
$resetButton.Add_Click({
    if (-not (Stop-Sonora)) { return }
    try {
        [System.IO.File]::WriteAllText($logFile, '')
        $script:logPosition = 0
        $script:logRemainder = ''
        $script:logLines.Clear()
        $logBox.Clear()
        Start-Sonora
    } catch { Add-Log "Reset failed: $($_.Exception.Message)" }
})
$openButton.Add_Click({ Start-Process 'https://enzo-pc.tail1214fa.ts.net:8443/' })
$minimized.Add_CheckedChanged({
    try { @{ startMinimized = $minimized.Checked } | ConvertTo-Json | Set-Content -LiteralPath $settingsFile -Encoding UTF8 }
    catch { Add-Log "Could not save preference: $($_.Exception.Message)" }
})
$showItem.Add_Click({ Show-Control })
$tray.Add_DoubleClick({ Show-Control })
$exitItem.Add_Click({
    if (-not (Stop-Sonora)) { Show-Control; return }
    $script:quitting = $true
    $form.Close()
})
$form.Add_FormClosing({ param($sender, $event)
    if (-not $script:quitting -and $event.CloseReason -eq [System.Windows.Forms.CloseReason]::UserClosing) {
        $event.Cancel = $true
        $form.Hide()
    }
})
$form.Add_Resize({ if ($form.WindowState -eq 'Minimized') { $form.Hide() } })

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 1000
$timer.Add_Tick({
    Complete-LocationLookup
    if ($script:userAction -and $script:userAction.IsCompleted) {
        $response = $null
        try {
            $response = $script:userAction.GetAwaiter().GetResult()
            $body = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
            if (-not $response.IsSuccessStatusCode) { throw ('Access update failed (HTTP ' + [int]$response.StatusCode + '): ' + $body) }
            $result = $body | ConvertFrom-Json
            $userResult.Text = switch ($result.access) {
                'approved' { 'Account approved. The listener can now check their status.' }
                'pending' { 'Account returned to the waitlist.' }
                'blocked' { 'Account banned.' }
                default { if ($result.ipBlocked) { 'IP blocked for everyone at that address.' } else { 'Access updated.' } }
            }
            Add-Log $userResult.Text
            $script:lastUsersRefresh = [datetime]::MinValue
        } catch { $userResult.Text = $_.Exception.Message; Add-Log ('Access update: ' + $_.Exception.Message) }
        finally {
            if ($response) { $response.Dispose() }
            $script:userAction = $null
            Sync-UserSelection
        }
    }
    if ($script:userRequest -and $script:userRequest.IsCompleted) {
        $response = $null
        try {
            $response = $script:userRequest.GetAwaiter().GetResult()
            if (-not $response.IsSuccessStatusCode) { throw ('Admin connection returned HTTP ' + [int]$response.StatusCode) }
            $json = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult() | ConvertFrom-Json
            if (-not $json.PSObject.Properties['accounts']) { throw 'Restart Sonora with the updated build to manage approvals.' }
            $savedIP = [string]$blockedIPs.SelectedItem
            $blockedIPs.BeginUpdate()
            try {
                $blockedIPs.Items.Clear()
                foreach ($ip in $json.blockedIPs) { [void]$blockedIPs.Items.Add([string]$ip) }
                if ($savedIP -and $blockedIPs.Items.Contains($savedIP)) { $blockedIPs.SelectedItem = $savedIP }
            } finally { $blockedIPs.EndUpdate() }
            $script:userSnapshot = $json
            Render-Users
        } catch { $userSummary.Text = $_.Exception.Message }
        finally {
            if ($response) { $response.Dispose() }
            $script:userRequest = $null
        }
    }
    if ($tabs.SelectedTab -eq $usersTab -and ((Get-Date) - $script:lastUsersRefresh).TotalSeconds -ge 3) { Refresh-Users }

    $now = Get-Date
    if ($script:serverProcess -and ($now - $script:lastStatusUpdate).TotalSeconds -ge 3) {
        $script:lastStatusUpdate = $now
        $script:serverProcess.Refresh()
        if ($script:serverProcess.HasExited) {
            $null = Stop-Sonora
            $status.Text = 'Server stopped unexpectedly'
        } else {
            if (Test-ServerPort $script:serverPort) { $status.Text = "Running  |  Port $($script:serverPort)" }
            elseif (($now - $script:startupTime).TotalSeconds -gt 15) { $status.Text = 'Server is not responding' }
            try { $memory.Text = 'Server RAM: {0:N0} MB' -f ($script:serverProcess.WorkingSet64 / 1MB) }
            catch { $memory.Text = 'Server RAM: --' }
        }
    }
    if (Test-Path -LiteralPath $logFile) {
        try {
            $file = New-Object System.IO.FileStream($logFile, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
            try {
                if ($file.Length -lt $script:logPosition) {
                    $script:logPosition = 0
                    $script:logRemainder = ''
                }
                if ($file.Length -eq $script:logPosition) { return }
                $start = [math]::Max($script:logPosition, $file.Length - 256KB)
                $file.Seek($start, [System.IO.SeekOrigin]::Begin) | Out-Null
                $reader = New-Object System.IO.StreamReader($file, [System.Text.Encoding]::UTF8)
                if ($start -gt $script:logPosition) { $null = $reader.ReadLine(); $script:logRemainder = '' }
                $chunk = $script:logRemainder + $reader.ReadToEnd()
                $script:logPosition = $file.Position
                $lines = $chunk -split "`n"
                $script:logRemainder = $lines[-1]
                if ($script:logRemainder.Length -gt 4000) { $script:logRemainder = $script:logRemainder.Substring(0, 4000) }
                if ($lines.Count -gt 1) { Add-LogLines $lines[0..($lines.Count - 2)] }
            } finally { $file.Dispose() }
        } catch {}
    }
})
$form.Add_VisibleChanged({
    if ($form.Visible) {
        $script:lastStatusUpdate = [datetime]::MinValue
        $timer.Start()
    } else {
        $timer.Stop()
    }
})
$hideOnLaunch = ($startMinimized -or $StartHidden) -and -not $ShowUsers
$form.Add_Shown({
    if ($hideOnLaunch) { $form.Hide() }
    else { $form.WindowState = 'Normal'; $form.Show(); $form.Activate() }
    Start-Sonora
    if ($ShowUsers) { $tabs.SelectedTab = $usersTab }
})
try { [System.Windows.Forms.Application]::Run($form) }
finally {
    $timer.Stop()
    if ($script:locationLookup) { $script:locationLookup.Process.Dispose() }
    $script:userHttp.Dispose()
    $null = Stop-Sonora
    $tray.Visible = $false
    $tray.Dispose()
    $mutex.ReleaseMutex()
    $mutex.Dispose()
}
