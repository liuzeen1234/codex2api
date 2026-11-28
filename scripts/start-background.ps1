$ErrorActionPreference = 'Stop'
Set-Location 'D:\dev\codex2api'
$env:Path = 'C:\Program Files\nodejs;C:\Users\liu\AppData\Local\Microsoft\WindowsApps;' + $env:Path
# Set the deployment default in the supervisor itself, so every child restart
# inherits it. This project does not load .env; preserve explicit overrides.
if (-not $env:PUBLIC_BASE_URL) {
    $env:PUBLIC_BASE_URL = 'http://192.168.1.20:3010'
}
$explicitCodexBin = $env:CODEX_BIN
while ($true) {
    try {
        # Discover again on EVERY service restart: the Desktop app installs new
        # binaries into versioned directories while this supervisor stays alive.
        if ($explicitCodexBin) {
            $env:CODEX_BIN = $explicitCodexBin
        } else {
            $codexCandidates = Get-ChildItem (Join-Path $env:LOCALAPPDATA 'OpenAI\Codex\bin\*\codex.exe') -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending
            if (-not $codexCandidates) { throw 'Codex executable not found.' }
            $env:CODEX_BIN = $codexCandidates[0].FullName
        }
        $runtimeVersion = & $env:CODEX_BIN --version
        Add-Content 'D:\dev\codex2api\data\supervisor.log' "$(Get-Date -Format o) Starting service with $runtimeVersion"
        $service = Start-Process -FilePath 'C:\Program Files\nodejs\node.exe' -ArgumentList 'src/server.js' -WorkingDirectory 'D:\dev\codex2api' -WindowStyle Hidden -RedirectStandardOutput 'D:\dev\codex2api\server.stdout.log' -RedirectStandardError 'D:\dev\codex2api\server.stderr.log' -PassThru
        $service.WaitForExit()
        Add-Content 'D:\dev\codex2api\data\supervisor.log' "$(Get-Date -Format o) Service exited: $($service.ExitCode)"
    } catch {
        Add-Content 'D:\dev\codex2api\data\supervisor.log' "$(Get-Date -Format o) Supervisor error: $($_.Exception.Message)"
    }
    Start-Sleep -Seconds 10
}
