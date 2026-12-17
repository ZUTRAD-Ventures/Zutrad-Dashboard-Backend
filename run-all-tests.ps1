$ErrorActionPreference = "Continue"
$SkipTimed    = $false   # $true skips the ~80 s timed 100 MB upload test
$AtlasTestUri = ""       # optional: a DISPOSABLE Atlas database whose name ends in _test
$ProgressPreference = "SilentlyContinue"
if (-not (Test-Path .\package.json)) { Write-Host "Run this in the backend folder." -ForegroundColor Red; return }
$logDir = Join-Path (Split-Path (Get-Location).Path -Parent) "_development\owner-results"
if (-not (Test-Path $logDir)) { $logDir = (Get-Location).Path }   # no _development folder next to the backend -> log here
$log = Join-Path $logDir ("owner-test-results-" + (Get-Date -Format "yyyyMMdd-HHmmss") + ".txt")
$localUri = "mongodb://127.0.0.1:27018/x_test?replicaSet=zutradTest"
$env:MONGO_TEST_URI = $localUri
if ($SkipTimed) { $env:SKIP_TIMED = "1" } else { Remove-Item Env:SKIP_TIMED -ErrorAction SilentlyContinue }
if (-not (Test-NetConnection 127.0.0.1 -Port 27018 -InformationLevel Quiet -WarningAction SilentlyContinue)) { Write-Host "Test MongoDB on port 27018 is not running." -ForegroundColor Red; return }
node scripts/init-zutrad-test-replica.cjs

$summary = New-Object System.Collections.ArrayList
function Run-Step($label, $command, [bool]$showAll = $false) {
  Write-Host ("`n=== " + $label + "   (" + $command + ")") -ForegroundColor Cyan
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $out = cmd /c "$command 2>&1"
  $code = $LASTEXITCODE
  $sw.Stop(); $secs = [int]$sw.Elapsed.TotalSeconds
  Add-Content -Path $log -Value ("`n=== $label ($command) exit=$code time=${secs}s`n" + ($out -join "`n"))
  if ($code -ne 0) { $out | Select-Object -Last 30 | ForEach-Object { Write-Host "   $_" -ForegroundColor Red } }
  elseif ($showAll) { $out | Select-Object -Last 30 | ForEach-Object { Write-Host "   $_" } }
  else { $out | Select-String -Pattern "passed|# pass|# fail|^OK|^Ran |transfer " | Select-Object -First 8 | ForEach-Object { Write-Host ("   " + $_.Line.Trim()) } }
  $r = "PASS"; if ($code -ne 0) { $r = "FAIL" }
  [void]$summary.Add([pscustomobject]@{ Step = $label; Result = $r; Seconds = $secs })
}
Run-Step "A supply unit (python 19 + node 48)"  "npm run test:supply:nfsr"
Run-Step "A store unit (18)"                    "npm run test:store:nfsr-unit"
Run-Step "A store integration (37)"             "npm run test:store:integration"
Run-Step "A store audit (23 + 12)"              "npm run test:store:audit"
Run-Step "A supply fsr + lines (31 + 20)"       "npm run test:supply"
Run-Step "A supply additional (5)"              "npm run test:supply:additional"
Run-Step "A supply machine (6)"                 "npm run test:supply:machine"
Run-Step "A supply guarded decrement (4)"       "npm run test:supply:nfsr:db"
Run-Step "A supply import lock (3)"             "npm run test:supply:lock"
Run-Step "A supply archive (11)"                "npm run test:supply:archive"
Run-Step "A supply sweep (4)"                   "npm run test:supply:sweep"
Run-Step "A supply upload + timed 100 MB (3)"   "npm run test:supply:upload"
Run-Step "F supply-perf (005,008,010,019)"      "node scripts/benchmarks/supply-perf.mjs" $true
Run-Step "F list + export (004,007)"            "node scripts/benchmarks/supply-list-export.mjs" $true
Run-Step "F import validate (018)"              "npm run benchmark:import-validate" $true
Run-Step "F import memory (015)"                "npm run benchmark:import-memory" $true
if ($AtlasTestUri) {
  if ($AtlasTestUri -notmatch "/[^/?]+_test(\?|$)") { Write-Host "Atlas step refused: database name must end in _test." -ForegroundColor Red }
  else {
    $env:MONGO_TEST_URI = $AtlasTestUri
    Run-Step "F-Atlas supply-perf"       "node scripts/benchmarks/supply-perf.mjs" $true
    Run-Step "F-Atlas list + export"     "node scripts/benchmarks/supply-list-export.mjs" $true
    Run-Step "F-Atlas import validate"   "npm run benchmark:import-validate" $true
    $env:MONGO_TEST_URI = $localUri
  }
}
Write-Host "`n================ SUMMARY ================" -ForegroundColor Yellow
$summary | Format-Table -AutoSize | Out-String | Write-Host
$fails = @($summary | Where-Object { $_.Result -eq "FAIL" }).Count
if ($fails -eq 0) { Write-Host "ALL $($summary.Count) STEPS PASSED" -ForegroundColor Green } else { Write-Host "$fails STEP(S) FAILED (output shown above)" -ForegroundColor Red }
Write-Host "Full output saved to: $log"
