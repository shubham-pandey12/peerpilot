#Requires -Version 5.1
$ErrorActionPreference = 'Stop'
$launcher = Join-Path (Split-Path -Parent $PSScriptRoot) 'scripts\peerpilot.ps1'
$temp = Join-Path ([IO.Path]::GetTempPath()) ("PeerPilot test " + [guid]::NewGuid())
$first = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
$second = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
$first.Start()
$second.Start()
$broker = $first.LocalEndpoint.Port
$web = $second.LocalEndpoint.Port
$first.Stop()
$second.Stop()
$common = @{
    StateDirectory = $temp; DatabasePath = (Join-Path $temp 'db folder\peers.db')
    BrokerPort = $broker; DashboardPort = $web
}
function Assert-True($condition, $message) { if (!$condition) { throw $message } }
function Get-BrokerHealth { Invoke-RestMethod "http://127.0.0.1:$broker/health" -TimeoutSec 2 }
function Get-DashboardHealth { Invoke-RestMethod "http://127.0.0.1:$web/health" -TimeoutSec 2 }

function Assert-PortReleased($port) {
    $probe = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, $port)
    $probe.ExclusiveAddressUse = $true
    try { $probe.Start() } finally { $probe.Stop() }
}

$originalPath = $env:Path
try {
    # Simulate a PowerShell session launched before WinGet updated PATH.
    $env:Path = "$env:SystemRoot\System32"
    Assert-True (!(Get-Command bun.exe -ErrorAction SilentlyContinue)) "Bun is still on the test PATH."
    foreach ($service in @(@{ Name = 'broker'; Port = $broker }, @{ Name = 'dashboard'; Port = $web })) {
        $collision = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, $service.Port)
        $collision.Start()
        try {
            $rejected = $false
            try { & $launcher start @common } catch { $rejected = $_.Exception.Message -like "*Cannot bind $($service.Name) port*" }
            Assert-True $rejected "Expected an occupied-$($service.Name)-port error."
            & $launcher stop @common
            Assert-True $collision.Server.IsBound 'The unrelated listener was stopped.'
        } finally { $collision.Stop() }
    }

    [IO.Directory]::CreateDirectory($temp) | Out-Null
    $stateFile = Join-Path $temp 'processes.json'
    @{
        Root = Split-Path -Parent (Split-Path -Parent $launcher)
        BrokerPort = $broker; DashboardPort = $web
        Processes = @(@{ Name = 'broker'; Id = $PID; StartTicks = '1' })
    } | ConvertTo-Json | Set-Content -LiteralPath $stateFile -Encoding UTF8
    & $launcher stop @common
    Assert-True (!(Test-Path -LiteralPath $stateFile)) 'Stop did not clear stale process state.'

    # A directory in place of SQLite forces startup to fail after the executable is found.
    $invalid = $common.Clone()
    $invalid.DatabasePath = $temp
    $reported = $false
    try { & $launcher start @invalid } catch { $reported = $_.Exception.Message -like '*broker*.stderr.log*' }
    Assert-True $reported 'Failed startup did not identify the broker log.'
    Assert-True (!(Test-Path -LiteralPath $stateFile)) 'Failed startup left a process record.'
    foreach ($port in @($broker, $web)) { Assert-PortReleased $port }

    $output = & $launcher start @common
    Assert-True ($output -like "*http://127.0.0.1:$web*") 'Dashboard URL missing.'
    $health = Get-BrokerHealth
    $dashboard = Get-DashboardHealth
    Assert-True ($dashboard.service -eq 'peerpilot-dashboard') 'Dashboard health identity missing.'
    Assert-True ($health.service -eq 'peerpilot-broker') 'Broker health identity missing.'
    Assert-True (Test-Path -LiteralPath $common.DatabasePath) 'Temporary SQLite database missing.'
    $page = Invoke-WebRequest -UseBasicParsing "http://127.0.0.1:$web/" -TimeoutSec 2
    Assert-True ($page.StatusCode -eq 200 -and $page.Content -match 'connectWs') 'Dashboard HTML missing.'
    $output = & $launcher status @common
    Assert-True (@($output -match ' healthy ').Count -eq 2) 'Expected two healthy services.'
    & $launcher start @common
    Assert-True ((Get-BrokerHealth).pid -eq $health.pid) 'Repeated start replaced the broker.'
    Assert-True ((Get-DashboardHealth).pid -eq $dashboard.pid) 'Repeated start replaced the dashboard.'
    & $launcher restart @common
    $newBroker = Get-BrokerHealth
    $newDashboard = Get-DashboardHealth
    Assert-True ($newBroker.pid -ne $health.pid) 'Restart did not replace the broker.'
    Assert-True ($newDashboard.pid -ne $dashboard.pid) 'Restart did not replace the dashboard.'
    Assert-True (!(Get-Process -Id $health.pid,$dashboard.pid -ErrorAction SilentlyContinue)) 'Restart left an original test process running.'
    & $launcher stop @common
    Assert-True (!(Get-Process -Id $newBroker.pid,$newDashboard.pid -ErrorAction SilentlyContinue)) 'Stop left a test process running.'
    foreach ($port in @($broker, $web)) { Assert-PortReleased $port }
    Write-Output 'Windows launcher lifecycle passed.'
} finally {
    $env:Path = $originalPath
    & $launcher stop @common
    $resolved = (Resolve-Path -LiteralPath $temp -ErrorAction Stop).ProviderPath
    $tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd([IO.Path]::DirectorySeparatorChar)
    if ([IO.Path]::GetDirectoryName($resolved) -ne $tempRoot -or $resolved -ne $temp) {
        throw "Unexpected test directory: $resolved"
    }
    Remove-Item -LiteralPath $resolved -Recurse -Force
}
