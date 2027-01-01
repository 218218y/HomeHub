[CmdletBinding()]
param([string]$Since = 'HEAD', [switch]$AgainstInstalled)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$registry = Get-Content -LiteralPath "$root/config/apps.json" -Raw -Encoding UTF8 | ConvertFrom-Json
$order = @('platform') + @($registry.apps.PSObject.Properties.Name)
$pythonApps = @($registry.apps.PSObject.Properties | Where-Object { $_.Value.adapter -eq 'python' } | ForEach-Object Name)
$untracked = @(git -C $root -c core.quotepath=false ls-files --others --exclude-standard)
if ($LASTEXITCODE) { throw 'Could not list new source files.' }
function CompareSource([string]$Revision) {
  $selected = [Collections.Generic.HashSet[string]]::new()
  $commit = git -C $root rev-parse --verify --end-of-options ($Revision + '^{commit}')
  if ($LASTEXITCODE) { throw 'The comparison revision is invalid.' }
  $paths = @(git -C $root -c core.quotepath=false diff --name-only --no-renames $commit --)
  if ($LASTEXITCODE) { throw 'Could not compare the source tree.' }
  foreach ($path in $paths + $untracked) {
    switch -Regex ($path) {
        '^apps/([a-z][a-z0-9-]*)/' { if ($Matches[1] -cin $order) { $null = $selected.Add($Matches[1]) } }
        '^apps/camera/(angle-rules\.mts|public/(archive-[a-z-]+|bounded-json|camera-(card-review|inventory|http|steps)|catalog-warmup|fullscreen|layout-preference|mse-player|live-(angles|policy|session|talk|recording)|playback-controls|recording-[a-z]+|talk-[a-z]+|live-quality-preference|video-zoom)\.js|web/(archive-[a-z-]+|camera-angles|mounted-view|live-quality|movement-pad|popover-menu|recording-(controls|transport)|talk-controls)\.tsx)$' { $null = $selected.Add('hub'); $null = $selected.Add('platform') }
        '^shared/ui/camera-archive\.css$' { foreach ($id in 'hub','camera','platform') { $null = $selected.Add($id) } }
        '^apps/camera/build/(config-check/|internal/configprofile/|go\.(mod|sum)$|(?:Build-ConfigTool|Get-GoModuleDirectory)\.ps1$)' { $null = $selected.Add('platform') }
        '^shared/node/camera-persistence\.mts$' { $null = $selected.Add('platform') }
        '^scripts/(Build-DeviceWeb\.ps1|build-device-web\.mts)$' {
            foreach ($id in 'camera','lighting','switcher','aircare') { $null = $selected.Add($id) }
        }
        '^shared/ui/(bounded-json\.js|package\.json)$' { foreach ($id in $order) { $null = $selected.Add($id) } }
        # Every device page is built from this directory. Its files also import each other, so no list of them is kept here.
        '^shared/(ui/(react/|home-shortcuts\.js$|pointer-reorder\.js$|floating-notice\.css$|(vite-)?presentation\.(css|js|mts)$|heebo-\w+\.woff2$)|licenses/Heebo-OFL\.txt$)' {
            foreach ($id in 'climate','dreame','lighting','switcher','aircare') { $null = $selected.Add($id) }
        }
        '^shared/contracts/' { $null = $selected.Add('platform'); $null = $selected.Add('hub') }
        # The home page names the settings of a camera as the camera page does.
        '^apps/camera/web/setting-labels\.ts$' { $null = $selected.Add('hub'); $null = $selected.Add('platform') }
        '^shared/ui/talk-' { $null = $selected.Add('dreame') }
        '^shared/ui/homehub(?:-192\.png|-512\.png|\.webmanifest)$' { $null = $selected.Add('platform'); $null = $selected.Add('hub') }
        '^shared/ui/favicon\.svg$' { $null = $selected.Add('platform'); $null = $selected.Add('switcher') }
        '^(platform/|windows/|config/(apps|home)\.json$|tsconfig\.platform\.json$|scripts/(Build-Tools|Common|Watch|Provision-FFprobe|Assert-FFprobe)\.ps1$|shared/node/(atomic-json|request-log)\.mts$|shared/licenses/(node|Heebo)-)' {
            $null = $selected.Add('platform')
        }
        '^(hub/(frontend/|build-gateway\.mts$|tsconfig\.json$)|shared/ui/)' { $null = $selected.Add('platform') }
        '^(hub/|platform/(record|rpc|upstream-websocket)\.mts$|shared/(ui|node)/|shared/licenses/Heebo-)' { $null = $selected.Add('hub') }
        '^(cloud-web/|config/(cloud-web|cloud-deploy|lan-cloud|lan-tailnet|gateways)\.example\.json$|scripts/(build-cloud-web|deploy-cloud-web|cloud-web-artifact|configure-cloud-lan|configure-tailnet|tailnet-setup|gateway-config|error-code)\.mts$|scripts/tailnet-setup\.mjs$|scripts/(?:Deploy-CloudWeb|Setup-CloudLocal)\.ps1$|scripts/(?:Build-CloudWeb|Deploy-CloudWeb|Configure-CloudLan|Configure-Tailnet|Setup-Tailnet|Setup-CloudLocal)\.bat$|tests/(?:gateway(?:-(?:listeners|sessions|tls))?|portal-session|tailnet|cloud-(?:build|site))\.test\.mjs$)' { $null = $selected.Add('platform') }
        '^(package(-lock)?\.json|tsconfig\.(base|web)\.json|scripts/(Build-Dependencies\.ps1|dev/dependencies\.mts))$' {
            foreach ($id in $order) { $null = $selected.Add($id) }
        }
        '^scripts/(Provision-FFprobe|Test-Evidence)\.ps1$' { $null = $selected.Add('camera') }
        '^scripts/Build-Cache\.ps1$' { $null = $selected.Add('dreame') }
        '^scripts/render-web\.mts$' { $null = $selected.Add('hub'); $null = $selected.Add('camera') }
        '^(shared/(ui|node)/|config/apps\.json$|shared/licenses/(go2rtc|XiaomiViewer|Heebo)-)' { $null = $selected.Add('camera') }
        '^shared/python/local_home/' {
            foreach ($id in $pythonApps) { $null = $selected.Add($id) }
        }
        '^(shared/powershell/InstallLocalHome\.ps1|scripts/(Prepare-PythonBuild|python_lock_contract)\.py)$' {
            foreach ($id in $pythonApps) { $null = $selected.Add($id) }
        }
        '^(scripts/(Build|Test)\.ps1|config/apps\.json)$' {
            foreach ($id in $order) { $null = $selected.Add($id) }
        }
    }
  }
  $order | Where-Object { $selected.Contains($_) }
}

if (!$AgainstInstalled) { CompareSource $Since; return }
. "$PSScriptRoot/Common.ps1"
$comparisons = @{}
foreach ($id in $order) {
    if ($id -eq 'platform') { $package = $Platform }
    else {
        $pointer = Join-Path $DataRoot "state/$id.json"
        if (!(Test-Path -LiteralPath $pointer -PathType Leaf)) { continue }
        $build = (Get-Content -LiteralPath $pointer -Raw -Encoding UTF8 | ConvertFrom-Json).active.buildId
        if ($build -cnotmatch '^[a-f0-9]{32}$') { $id; continue }
        $package = Join-Path $InstallRoot "releases/$id/$build"
    }
    $manifest = try { Get-Content -LiteralPath "$package/release.json" -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $null }
    if ($manifest.dirty -ne $false -or $manifest.commit -cnotmatch '^[a-f0-9]{40}$') { $id; continue }
    if (!$comparisons.ContainsKey($manifest.commit)) {
        # A checkout without the build's history cannot establish that this component is unchanged.
        $comparisons[$manifest.commit] = try { @(CompareSource $manifest.commit 2>$null) } catch { $order }
    }
    if ($id -in $comparisons[$manifest.commit]) { $id }
}
