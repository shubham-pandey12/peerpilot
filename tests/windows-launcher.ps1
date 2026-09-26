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

$originalPath = $env:Path
try {
    # Simulate a PowerShell session launched before WinGet updated PATH.
    $env:Path = "$env:SystemRoot\System32"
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

    $output = & $launcher start @common
    Assert-True ($output -like "*http://127.0.0.1:$web*") 'Dashboard URL missing.'
    $health = Get-BrokerHealth
    Assert-True ($health.service -eq 'peerpilot-broker') 'Broker health identity missing.'
    Assert-True (Test-Path -LiteralPath $common.DatabasePath) 'Temporary SQLite database missing.'
    $page = Invoke-WebRequest -UseBasicParsing "http://127.0.0.1:$web/" -TimeoutSec 2
    Assert-True ($page.StatusCode -eq 200 -and $page.Content -match 'connectWs') 'Dashboard HTML missing.'
    $output = & $launcher status @common
    Assert-True (@($output -match ' healthy ').Count -eq 2) 'Expected two healthy services.'
    & $launcher start @common
    Assert-True ((Get-BrokerHealth).pid -eq $health.pid) 'Repeated start replaced the broker.'
    & $launcher restart @common
    Assert-True ((Get-BrokerHealth).pid -ne $health.pid) 'Restart did not replace the broker.'
    & $launcher stop @common
    foreach ($port in @($broker, $web)) {
        $probe = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, $port)
        $probe.ExclusiveAddressUse = $true
        try { $probe.Start() } finally { $probe.Stop() }
    }
    Write-Output 'Windows launcher lifecycle passed.'
} finally {
    $env:Path = $originalPath
    & $launcher stop @common
    Remove-Item -LiteralPath $temp -Recurse -Force
}
