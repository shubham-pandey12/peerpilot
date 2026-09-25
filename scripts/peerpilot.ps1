#Requires -Version 5.1
[CmdletBinding()]
param(
    [Parameter(Mandatory, Position = 0)]
    [ValidateSet('start', 'stop', 'restart', 'status')]
    [string] $Action,
    [ValidateRange(1, 65535)] [int] $BrokerPort = 7899,
    [ValidateRange(1, 65535)] [int] $DashboardPort = 7900,
    [string] $StateDirectory,
    [string] $DatabasePath
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if ($BrokerPort -eq $DashboardPort) { throw 'Choose distinct broker and dashboard ports.' }
if (!$StateDirectory) {
    $StateDirectory = Join-Path $env:LOCALAPPDATA "PeerPilot\${BrokerPort}-${DashboardPort}"
}
$StateDirectory = [IO.Path]::GetFullPath($StateDirectory)
if (!$DatabasePath) { $DatabasePath = Join-Path $StateDirectory 'peers.db' }
$DatabasePath = [IO.Path]::GetFullPath($DatabasePath)
[IO.Directory]::CreateDirectory($StateDirectory) | Out-Null
$stateFile = Join-Path $StateDirectory 'processes.json'
$services = @(
    @{ Name = 'broker'; Port = $BrokerPort; Script = 'broker.ts' },
    @{ Name = 'dashboard'; Port = $DashboardPort; Script = 'dashboard/server.ts' }
)
$dashboardUrl = "http://127.0.0.1:$DashboardPort"

function Find-Bun {
    $onPath = Get-Command bun.exe -CommandType Application -ErrorAction SilentlyContinue
    $candidates = @(
        $onPath.Source
        (Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Links\bun.exe')
        (Join-Path $env:USERPROFILE '.bun\bin\bun.exe')
    )
    $packages = Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Packages'
    $candidates += Get-ChildItem -LiteralPath $packages -Directory -Filter 'Oven-sh.Bun_*' -ErrorAction SilentlyContinue |
        ForEach-Object { Join-Path $_.FullName 'bun-windows-x64\bun.exe' }
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) {
            return (Get-Item -LiteralPath $candidate).FullName
        }
    }
    throw 'Bun was not found on PATH or in its usual install locations. Run winget install --id Oven-sh.Bun -e, then retry.'
}

function Read-State {
    if (Test-Path -LiteralPath $stateFile) {
        $saved = Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json
        if ($saved.Root -ne $root -or $saved.BrokerPort -ne $BrokerPort -or $saved.DashboardPort -ne $DashboardPort) {
            throw "State directory belongs to another checkout or port pair. Choose a different -StateDirectory."
        }
        $saved.Processes
    }
}

function Write-State($records) {
    @{
        Root = $root; BrokerPort = $BrokerPort; DashboardPort = $DashboardPort; Processes = @($records)
    } | ConvertTo-Json | Set-Content -LiteralPath "$stateFile.tmp" -Encoding UTF8
    Move-Item -LiteralPath "$stateFile.tmp" -Destination $stateFile -Force
}

function Get-OwnedProcess($record) {
    $process = Get-Process -Id $record.Id -ErrorAction SilentlyContinue
    if ($process -and !$process.HasExited -and $process.StartTime.ToUniversalTime().Ticks -eq [long]$record.StartTicks) {
        $process
    }
}

function Stop-OwnedServices($records) {
    foreach ($record in ($records | Sort-Object Name -Descending)) {
        $process = Get-OwnedProcess $record
        if ($process) {
            $process.Kill()
            if (!$process.WaitForExit(5000)) { throw "Timed out stopping $($record.Name) (PID $($record.Id))." }
        }
    }
    if (Test-Path -LiteralPath $stateFile) { Remove-Item -LiteralPath $stateFile }
}

function Test-Service($service, $record) {
    try {
        $health = Invoke-RestMethod -Uri "http://127.0.0.1:$($service.Port)/health" -TimeoutSec 1
        return ($health.status -eq 'ok' -and $health.service -eq "peerpilot-$($service.Name)" -and $health.pid -eq $record.Id)
    } catch { return $false }
}

function Assert-FreePort($service) {
    $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, $service.Port)
    $listener.ExclusiveAddressUse = $true
    try { $listener.Start() }
    catch { throw "Cannot bind $($service.Name) port $($service.Port). Choose another port or stop its owner using its own launcher." }
    finally { $listener.Stop() }
}

function Start-Services($records) {
    $owned = @($records | Where-Object { Get-OwnedProcess $_ })
    if ($owned.Count) {
        $healthy = @($services | Where-Object {
            $service = $_
            $record = $owned | Where-Object Name -EQ $service.Name
            $record -and (Test-Service $service $record)
        })
        if ($healthy.Count -eq $services.Count) {
            Write-Output "PeerPilot is already running. Dashboard $dashboardUrl"
            return
        }
        throw 'PeerPilot is partially running. Use restart to recover.'
    }

    foreach ($service in $services) { Assert-FreePort $service }
    $bun = Find-Bun
    if (!(Test-Path -LiteralPath (Join-Path $root 'node_modules\@modelcontextprotocol\sdk'))) {
        throw "Dependencies are missing. From the repository root, run: & '$bun' install --frozen-lockfile --ignore-scripts"
    }

    $env:MULTIAGENTS_PORT = [string]$BrokerPort
    $env:MULTIAGENTS_WEB_PORT = [string]$DashboardPort
    $env:MULTIAGENTS_DB = $DatabasePath
    $env:MULTIAGENTS_NO_OPEN = '1'
    $started = @()
    try {
        foreach ($service in $services) {
            $script = Join-Path $root $service.Script
            $log = Join-Path $StateDirectory "$($service.Name).stderr.log"
            $output = Join-Path $StateDirectory "$($service.Name).stdout.log"
            $process = Start-Process -FilePath $bun -ArgumentList ('"{0}"' -f $script) -WorkingDirectory $root -WindowStyle Hidden -PassThru -RedirectStandardError $log -RedirectStandardOutput $output
            $record = @{ Name = $service.Name; Id = $process.Id; StartTicks = [string]$process.StartTime.ToUniversalTime().Ticks }
            $started += $record
            Write-State $started
            $deadline = [DateTime]::UtcNow.AddSeconds(10)
            do {
                if ($process.HasExited) { throw "$($service.Name) exited with code $($process.ExitCode). Check $log." }
                $ready = Test-Service $service $record
                if (!$ready) { Start-Sleep -Milliseconds 150 }
            } until ($ready -or [DateTime]::UtcNow -ge $deadline)
            if (!$ready) { throw "$($service.Name) did not become healthy on port $($service.Port). Check $log." }
        }
    } catch {
        Stop-OwnedServices $started
        throw
    }
    Write-Output "PeerPilot started. Dashboard $dashboardUrl"
}

$lockPath = Join-Path $StateDirectory 'launcher.lock'
try { $lock = [IO.File]::Open($lockPath, 'OpenOrCreate', 'ReadWrite', 'None') }
catch { throw "Cannot lock $lockPath. Another launcher command may be running." }
$oldEnvironment = @{}
foreach ($name in @('MULTIAGENTS_PORT', 'MULTIAGENTS_WEB_PORT', 'MULTIAGENTS_DB', 'MULTIAGENTS_NO_OPEN')) {
    $oldEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
}
try {
    $records = @(Read-State)
    switch ($Action) {
        'start' { Start-Services $records }
        'stop' { Stop-OwnedServices $records; Write-Output 'PeerPilot stopped.' }
        'restart' { Stop-OwnedServices $records; Start-Services @() }
        'status' {
            foreach ($service in $services) {
                $record = $records | Where-Object Name -EQ $service.Name
                if ($record -and (Get-OwnedProcess $record)) {
                    $health = if (Test-Service $service $record) { 'healthy' } else { 'unhealthy' }
                    Write-Output "$($service.Name) $health on port $($service.Port) (PID $($record.Id))"
                } else {
                    Write-Output "$($service.Name) stopped (port $($service.Port))"
                }
            }
        }
    }
} finally {
    foreach ($name in $oldEnvironment.Keys) {
        [Environment]::SetEnvironmentVariable($name, $oldEnvironment[$name], 'Process')
    }
    $lock.Dispose()
}
