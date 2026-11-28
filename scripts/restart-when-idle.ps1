$ErrorActionPreference = 'Stop'
while ($true) {
    try {
        $overview = Invoke-RestMethod http://localhost:3010/api/ops/overview -TimeoutSec 5
        if (@($overview.active).Count -eq 0) {
            Start-Sleep -Seconds 2
            $overview = Invoke-RestMethod http://localhost:3010/api/ops/overview -TimeoutSec 5
            if (@($overview.active).Count -eq 0) {
                $listeners = Get-NetTCPConnection -LocalPort 3010 -State Listen
                foreach ($servicePid in ($listeners.OwningProcess | Select-Object -Unique)) { Stop-Process -Id $servicePid -Force }
                Add-Content D:\dev\codex2api\data\supervisor.log "$(Get-Date -Format o) Idle restart requested to load request_id update"
                exit 0
            }
        }
    } catch {}
    Start-Sleep -Seconds 5
}
