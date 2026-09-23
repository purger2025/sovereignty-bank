# Start Sovereignty Bank API + public ngrok tunnel
# Usage: powershell -ExecutionPolicy Bypass -File scripts\start-public.ps1

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

# Free port 4242
Get-NetTCPConnection -LocalPort 4242 -ErrorAction SilentlyContinue |
  ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 1

$env:HOST = '0.0.0.0'
$env:FORCE_HISTORY_RESEED = '0'

Write-Host 'Starting bank API on 0.0.0.0:4242 ...'
Start-Process -NoNewWindow -FilePath 'node' -ArgumentList 'server.js' -WorkingDirectory $root

Start-Sleep -Seconds 2

$ngrok = (Get-Command ngrok -ErrorAction SilentlyContinue).Source
if (-not $ngrok) {
  $ngrok = Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Packages\Ngrok.Ngrok_Microsoft.Winget.Source_8wekyb3d8bbwe\ngrok.exe'
}
if (-not (Test-Path $ngrok)) { throw 'ngrok not found. Install: winget install Ngrok.Ngrok' }

Get-Process ngrok -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Seconds 1

Write-Host 'Starting ngrok tunnel ...'
Start-Process -FilePath $ngrok -ArgumentList 'http','4242' -WorkingDirectory $root

Start-Sleep -Seconds 3
try {
  $tunnels = Invoke-RestMethod -Uri 'http://127.0.0.1:4040/api/tunnels' -TimeoutSec 5
  $https = $tunnels.tunnels | Where-Object { $_.public_url -like 'https://*' } | Select-Object -First 1
  if ($https) {
    Write-Host ''
    Write-Host "  Public client:  $($https.public_url)/bank-us.html"
    Write-Host "  Public admin:   $($https.public_url)/admin.html"
    Write-Host "  Health:         $($https.public_url)/api/health"
    Write-Host "  Local client:   http://localhost:4242/bank-us.html"
    Write-Host ''
    Write-Host 'Tip: set BASE_URL to the https URL above and restart node for Stripe return links.'
  }
} catch {
  Write-Host 'ngrok started — open http://127.0.0.1:4040 for the public URL'
}
