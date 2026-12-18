param([Parameter(Mandatory = $true)][string]$Installer)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or -not $env:RUNNER_TEMP) {
    throw 'Installer smoke checks run only on a disposable GitHub Actions runner.'
}
$installerPath = (Resolve-Path -LiteralPath $Installer).Path
$installDirectory = Join-Path $env:RUNNER_TEMP ('Capsio-install-' + [guid]::NewGuid().ToString('N'))
$marker = Join-Path $installDirectory 'CapsioData\workspace\release-smoke.txt'
New-Item -ItemType Directory -Path (Split-Path $marker) -Force | Out-Null
Set-Content -LiteralPath $marker -Value 'preserve-research-data'
function Install-Package {
    $process = Start-Process -FilePath $installerPath -ArgumentList "/S /D=$installDirectory" -PassThru -WindowStyle Hidden
    if (-not $process.WaitForExit(600000)) { throw 'Installer timed out.' }
    if ($process.ExitCode -ne 0) { throw "Installer failed: $($process.ExitCode)" }
}
Install-Package
foreach ($relative in @('capsio.exe', 'engines\codex\bin\codex.exe', 'engines\codex\bin\codex-code-mode-host.exe', 'tectonic.exe', 'engines\pdf-translate\capsio-babeldoc.json', 'engines\pdf-translate\python\python.exe', 'engines\quick-translate\capsio-translate.exe', 'engines\quick-translate\capsio-translate-uia.exe', 'licenses\Capsio-LICENSE', 'licenses\codex-LICENSE', 'licenses\codex-NOTICE', 'licenses\tectonic-LICENSE', 'licenses\THIRD_PARTY_LICENSES.txt')) {
    if (-not (Test-Path -LiteralPath (Join-Path $installDirectory $relative))) { throw "Missing payload: $relative" }
}
& (Join-Path $installDirectory 'engines\codex\bin\codex.exe') --version
if ($LASTEXITCODE -ne 0) { throw 'Installed Agent cannot start.' }
& (Join-Path $installDirectory 'tectonic.exe') --version
if ($LASTEXITCODE -ne 0) { throw 'Installed LaTeX engine cannot start.' }
$seed = Get-Content -Raw -LiteralPath (Join-Path $installDirectory 'engines\latex-cache\seed.json') | ConvertFrom-Json
if (-not $seed.complete) { throw "Common TeX packages are not bundled: $($seed.reason)" }
Install-Package
if ((Get-Content -LiteralPath $marker -Raw).Trim() -ne 'preserve-research-data') { throw 'Reinstall changed application data.' }
$uninstallers = @(Get-ChildItem -LiteralPath $installDirectory -File | Where-Object { $_.Name -match '^uninstall.*\.exe$' })
if ($uninstallers.Count -ne 1) { throw 'Expected exactly one uninstaller.' }
$process = Start-Process -FilePath $uninstallers[0].FullName -ArgumentList "/S _?=$installDirectory" -PassThru -WindowStyle Hidden
if (-not $process.WaitForExit(180000)) { throw 'Uninstaller timed out.' }
if ($process.ExitCode -ne 0) { throw "Uninstaller failed: $($process.ExitCode)" }
if (-not (Test-Path -LiteralPath $marker)) { throw 'Uninstall removed research data.' }
if (Test-Path -LiteralPath (Join-Path $installDirectory 'capsio.exe')) { throw 'Uninstall did not remove the application.' }
Write-Output 'Installer smoke checks passed: payload, reinstall and data-preserving uninstall.'
