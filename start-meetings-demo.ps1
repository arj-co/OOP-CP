#!/usr/bin/env pwsh
# =============================================================================
#  start-meetings-demo.ps1 — Full Local / LAN Launcher
#  Starts:
#    1. C++ TCP Chat Server (127.0.0.1:8080)
#    2. LiveKit SFU Server (127.0.0.1:7880 signaling, UDP 7882 media)
#    3. LiveKit Local TLS Proxy (wss://0.0.0.0:7883 -> ws://127.0.0.1:7880)
#    4. WebSocket, Attachment & Call/Meeting Bridge (wss://0.0.0.0:8081)
#    5. React + Vite HTTPS Frontend (https://0.0.0.0:5173)
# =============================================================================

param (
    [int]   $TcpPort         = 8080,
    [int]   $BridgePort      = 8081,
    [int]   $FrontPort       = 5173,
    [int]   $LiveKitPort     = 7880,
    [int]   $LiveKitProxyPort = 7883,
    [int]   $LiveKitUdpPort  = 7882,
    [string]$DbFile          = "chat_history.db",
    [string]$CertFile        = "certs\phone-demo.pem",
    [string]$KeyFile         = "certs\phone-demo-key.pem"
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
$Root = $PSScriptRoot

$LanIp = (Get-NetIPAddress -AddressFamily IPv4 |
    Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.*' -and
                   $_.PrefixOrigin -in @('Dhcp','Manual') } |
    Sort-Object InterfaceMetric |
    Select-Object -First 1).IPAddress

if (-not $LanIp) {
    $LanIp = "127.0.0.1"
}

$ServerExe   = Join-Path $Root "build\chat_server.exe"
$LiveKitExe  = Join-Path $Root "bin\livekit\livekit-server.exe"
$BridgeDir   = Join-Path $Root "bridge"
$FrontendDir = Join-Path $Root "frontend"
$CertPath    = Join-Path $Root $CertFile
$KeyPath     = Join-Path $Root $KeyFile
$DbPath      = Join-Path $Root $DbFile
$StorageDir  = Join-Path $Root "storage\attachments"

if (-not (Test-Path $ServerExe))  { Write-Error "Missing $ServerExe. Run: cmake --build build --target chat_server" }
if (-not (Test-Path $LiveKitExe)) { Write-Error "Missing $LiveKitExe. Download LiveKit Windows binary to bin\livekit\" }
if (-not (Test-Path $CertPath))   { Write-Error "Missing TLS cert: $CertPath" }
if (-not (Test-Path $KeyPath))    { Write-Error "Missing TLS key: $KeyPath" }

$env:BRIDGE_TLS_CERT      = $CertPath
$env:BRIDGE_TLS_KEY       = $KeyPath
$env:VITE_TLS_CERT        = $CertPath
$env:VITE_TLS_KEY         = $KeyPath
$env:LIVEKIT_URL          = "wss://${LanIp}:${LiveKitProxyPort}"
$env:LIVEKIT_API_KEY      = "devkey"
$env:LIVEKIT_API_SECRET   = "secret"
$env:LIVEKIT_PROXY_PORT   = "$LiveKitProxyPort"
$env:LIVEKIT_UPSTREAM_URL = "ws://127.0.0.1:${LiveKitPort}"
$env:STORAGE_DIR          = $StorageDir

Write-Host ""
Write-Host "=====================================================" -ForegroundColor Cyan
Write-Host "  CHATDESK — FULL CALLS & ROOM MEETINGS LAUNCHER" -ForegroundColor Cyan
Write-Host "=====================================================" -ForegroundColor Cyan
Write-Host "  LAN IP           : $LanIp" -ForegroundColor Green
Write-Host "  C++ Server       : 127.0.0.1:$TcpPort"
Write-Host "  LiveKit SFU      : 127.0.0.1:$LiveKitPort (UDP $LiveKitUdpPort)"
Write-Host "  LiveKit WSS      : wss://${LanIp}:${LiveKitProxyPort}"
Write-Host "  Bridge WSS/HTTPS : wss://${LanIp}:${BridgePort}"
Write-Host "  Frontend HTTPS   : https://${LanIp}:${FrontPort}"
Write-Host "=====================================================" -ForegroundColor Cyan
Write-Host ""

$procs = @()
try {
    Write-Host "[1/5] Starting C++ TCP Chat Server..." -ForegroundColor Yellow
    $pServer = Start-Process -FilePath $ServerExe -ArgumentList "$TcpPort", $DbPath -PassThru -NoNewWindow
    $procs += $pServer
    Start-Sleep -Milliseconds 600

    Write-Host "[2/5] Starting LiveKit SFU Server..." -ForegroundColor Yellow
    $pLiveKit = Start-Process -FilePath $LiveKitExe -ArgumentList "--dev", "--node-ip", $LanIp, "--udp-port", "$LiveKitUdpPort" -PassThru -NoNewWindow
    $procs += $pLiveKit
    Start-Sleep -Milliseconds 800

    Write-Host "[3/5] Starting LiveKit Local TLS Proxy..." -ForegroundColor Yellow
    $TsxCli = Join-Path $BridgeDir "node_modules\tsx\dist\cli.mjs"
    $pProxy = Start-Process -FilePath "node" -ArgumentList $TsxCli, "src\local-livekit-proxy.ts" -WorkingDirectory $BridgeDir -PassThru -NoNewWindow
    $procs += $pProxy
    Start-Sleep -Milliseconds 600

    Write-Host "[4/5] Starting WebSocket, Attachment & Call Bridge..." -ForegroundColor Yellow
    $pBridge = Start-Process -FilePath "node" -ArgumentList (Join-Path $BridgeDir "dist\index.js"), "--host", "0.0.0.0", "--port", "$BridgePort", "--tcp-host", "127.0.0.1", "--tcp-port", "$TcpPort" -WorkingDirectory $BridgeDir -PassThru -NoNewWindow
    $procs += $pBridge
    Start-Sleep -Milliseconds 800

    Write-Host "[5/5] Starting Vite HTTPS Frontend..." -ForegroundColor Yellow
    $pVite = Start-Process -FilePath "npm" -ArgumentList "--prefix", $FrontendDir, "run", "dev" -PassThru -NoNewWindow
    $procs += $pVite
    Start-Sleep -Seconds 2

    Write-Host ""
    Write-Host "All 5 services running!" -ForegroundColor Green
    Write-Host "  Local URL : https://localhost:${FrontPort}" -ForegroundColor White
    Write-Host "  LAN URL   : https://${LanIp}:${FrontPort}" -ForegroundColor Cyan
    Write-Host "Press any key to stop all services..." -ForegroundColor Yellow
    $null = $Host.UI.RawUI.ReadKey("NoEcho,IncludeKeyDown")
} finally {
    Write-Host "`nStopping all services..." -ForegroundColor Yellow
    foreach ($p in $procs) {
        if ($p -and -not $p.HasExited) {
            Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
        }
    }
    Write-Host "Stopped." -ForegroundColor Green
}
