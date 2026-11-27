[CmdletBinding()]
param([string]$Since = 'HEAD')
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$order = @('platform','hub','camera','dreame','climate','lighting','switcher')
$selected = [Collections.Generic.HashSet[string]]::new()
$commit = git -C $root rev-parse --verify --end-of-options ($Since + '^{commit}')
if ($LASTEXITCODE) { throw 'The comparison revision is invalid.' }
$paths = @(git -C $root -c core.quotepath=false diff --name-only --no-renames $commit --)
if ($LASTEXITCODE) { throw 'Could not compare the source tree.' }
$paths += @(git -C $root -c core.quotepath=false ls-files --others --exclude-standard)
if ($LASTEXITCODE) { throw 'Could not list new source files.' }
foreach ($path in $paths) {
    switch -Regex ($path) {
        '^apps/(camera|dreame|climate|lighting|switcher)/' { $null = $selected.Add($Matches[1]) }
        '^apps/camera/(managed-http\.mjs|public/(icons|favicon)\.svg)$' { $null = $selected.Add('hub') }
        '^(platform/|windows/|config/apps\.json$|scripts/(Watch|Provision-FFprobe)\.ps1$|shared/licenses/node-)' {
            $null = $selected.Add('platform')
        }
        '^(hub/|platform/rpc\.mjs$|shared/ui/)' { $null = $selected.Add('hub') }
        '^(shared/ui/|config/apps\.json$|shared/licenses/(go2rtc|XiaomiViewer)-)' { $null = $selected.Add('camera') }
        '^shared/python/local_home/' { $null = $selected.Add('climate'); $null = $selected.Add('lighting') }
        '^shared/powershell/InstallLocalHome\.ps1$' {
            foreach ($id in 'climate','lighting','switcher') { $null = $selected.Add($id) }
        }
        '^scripts/(Build|Test)\.ps1$' {
            foreach ($id in $order) { $null = $selected.Add($id) }
        }
    }
}
$order | Where-Object { $selected.Contains($_) }
