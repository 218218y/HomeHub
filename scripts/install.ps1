param([switch] $Uninstall, [switch] $NoStartup, [switch] $NoLaunch)
$ErrorActionPreference = 'Stop'
$target = Join-Path $env:LOCALAPPDATA 'Programs\DreameWebControl'
$startup = Join-Path ([Environment]::GetFolderPath('Startup')) 'Dreame Web Control.lnk'
$desktop = Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'Dreame Web Control.lnk'
$engine = Join-Path $target 'DreameBridge.exe'
$source = Join-Path $PSScriptRoot 'DreameBridge.exe'
if (-not $Uninstall -and (-not (Test-Path -LiteralPath $source) -or -not (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'dist\index.html')))) {
    throw 'Extract the complete Windows package before installing.'
}
if (-not $Uninstall -and $engine -eq $source) { throw 'Run Install.cmd from the extracted download, outside the installation folder.' }
Get-Process -Name DreameBridge -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $engine } | Stop-Process
if ($Uninstall) {
    foreach ($file in $startup, $desktop) {
        if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file -Force }
    }
    if (Test-Path -LiteralPath $target) {
        $folder = Get-Item -LiteralPath $target -Force
        if ($folder.FullName -ne [IO.Path]::GetFullPath($target) -or ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Unexpected installation directory.'
        }
        Set-Location -LiteralPath $env:LOCALAPPDATA
        Remove-Item -LiteralPath $folder.FullName -Recurse -Force
    }
    Write-Host 'Dreame Web Control is stopped and its shortcuts were removed. The protected account data is in LocalAppData\DreameWebControl.'
    return
}
New-Item -ItemType Directory -Path $target -Force | Out-Null
foreach ($name in 'DreameBridge.exe', 'dist', 'licenses', 'docs', 'start.ps1', 'install.ps1', 'measure.ps1', 'Uninstall.cmd', 'README.md', 'config.example.env') {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $name) -Destination $target -Recurse -Force
}
$launcher = Join-Path $target 'start.ps1'
$powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$shell = New-Object -ComObject WScript.Shell
function Write-Shortcut([string] $path, [string] $extra) {
    $shortcut = $shell.CreateShortcut($path)
    $shortcut.TargetPath = $powershell
    $shortcut.Arguments = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$launcher`" -Background $extra"
    $shortcut.WorkingDirectory = $target
    $shortcut.Save()
}
Write-Shortcut $desktop ''
if (-not $NoStartup) { Write-Shortcut $startup '-NoBrowser' }
elseif (Test-Path -LiteralPath $startup) { Remove-Item -LiteralPath $startup -Force }
if (-not $NoLaunch) { & $launcher -Background }
