[CmdletBinding()]
param(
    [ValidateSet('all','platform','hub','camera','dreame','climate','lighting','switcher','lifecycle')]
    [string]$Component = 'all',
    [string]$Distribution,
    [string]$NodeBinary = (Get-Command node.exe).Source
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$targets = if ($Component -eq 'all') { 'platform','hub','camera','dreame','climate','lighting','switcher' } else { @($Component) }
foreach ($id in $targets) {
    $source = Join-Path $root "apps/$id"
    switch ($id) {
        { $_ -in 'platform','hub' } {
            $directories = if ($id -eq 'platform') { "$root/platform" } else { "$root/hub","$root/hub/frontend" }
            foreach ($file in Get-ChildItem -LiteralPath $directories -File | Where-Object Extension -in '.mjs','.js') {
                & $NodeBinary --check $file.FullName
                if ($LASTEXITCODE) { throw "Syntax check failed for $($file.Name)." }
            }
            if ($id -eq 'platform') {
                & $NodeBinary --test "$root/tests/gateway.test.mjs" "$root/tests/maintenance.test.mjs"
                if ($LASTEXITCODE) { throw 'Platform behavior tests failed.' }
            }
        }
        'camera' {
            & $NodeBinary --test "$source/tests/*.test.mjs"
            if ($LASTEXITCODE) { throw 'Camera JavaScript tests failed.' }
            $scratch = Join-Path "$root/.test-state" ('go-' + [guid]::NewGuid().ToString('N'))
            try { & "$source/Build-DeviceTool.ps1" -RuntimeDirectory $scratch -TestOnly }
            finally {
                $item = Get-Item -LiteralPath $scratch -ErrorAction SilentlyContinue
                if ($item -and $item.Parent.FullName -eq [IO.Path]::GetFullPath("$root/.test-state") -and
                    $item.Name -cmatch '^go-[a-f0-9]{32}$' -and !($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                    Remove-Item -LiteralPath $item.FullName -Recurse -Force
                }
            }
        }
        'dreame' { & "$source/scripts/build.ps1" -TestOnly }
        { $_ -in 'climate','lighting','switcher' } {
            $builder = if ($id -eq 'switcher') { "$source/Build.ps1" } else { "$source/windows/Build.ps1" }
            & $builder -TestOnly
        }
        'lifecycle' {
            $restore = @{}
            try {
                foreach ($name in 'HOMEHUB_TEST_DISTRIBUTION','PLAYWRIGHT_PATH','BROWSER_PATH') {
                    $restore[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
                }
                if ($Distribution) { $env:HOMEHUB_TEST_DISTRIBUTION = [IO.Path]::GetFullPath($Distribution) }
                if (!$env:PLAYWRIGHT_PATH) { $env:PLAYWRIGHT_PATH = Join-Path $root 'apps/dreame/node_modules/playwright/index.mjs' }
                if (!(Test-Path -LiteralPath $env:PLAYWRIGHT_PATH -PathType Leaf)) { throw 'Build Dreame or set PLAYWRIGHT_PATH.' }
                if (!$env:BROWSER_PATH) {
                    $edge = Join-Path ([Environment]::GetFolderPath('ProgramFilesX86')) 'Microsoft/Edge/Application/msedge.exe'
                    if (Test-Path -LiteralPath $edge) { $env:BROWSER_PATH = $edge }
                }
                & $NodeBinary --test "$root/tests/lifecycle.test.mjs"
                if ($LASTEXITCODE) { throw 'Mandatory Windows lifecycle tests failed.' }
            } finally {
                foreach ($name in $restore.Keys) { [Environment]::SetEnvironmentVariable($name, $restore[$name], 'Process') }
            }
        }
    }
}
