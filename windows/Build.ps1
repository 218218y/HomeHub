param([Parameter(Mandatory)][string]$OutputDirectory, [string]$SetupPayload)
$ErrorActionPreference = 'Stop'
$compiler = Join-Path $env:SystemRoot 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
if (!(Test-Path -LiteralPath $compiler -PathType Leaf)) { throw '.NET Framework C# compiler is missing.' }
$null = New-Item -ItemType Directory -Path $OutputDirectory -Force
$source = Join-Path $PSScriptRoot 'HomeHub.cs'
$icon = Join-Path $PSScriptRoot 'HomeHub.ico'
$entries = if ($SetupPayload) { @{ Setup = 'HomeHub-Setup.exe' } } else {
    @{ Launcher = 'HomeHub.exe'; Updater = 'HomeHub-Updater.exe'; JobHost = 'HomeHub-Job.exe'; Entry = 'HomeHub-Entry.exe' }
}
foreach ($app in $entries.GetEnumerator()) {
    $target = Join-Path $OutputDirectory $app.Value
    $options = @('/nologo','/warnaserror','/optimize+','/platform:x64','/target:winexe','/codepage:65001',
                 '/reference:System.Windows.Forms.dll','/reference:System.Drawing.dll','/reference:System.Web.Extensions.dll',
                 '/reference:System.Security.dll',"/main:$($app.Name)","/out:$target")
    $registry = Join-Path (Split-Path -Parent $PSScriptRoot) 'config/apps.json'
    $options += "/resource:$registry,HomeHub.Registry,private"
    if ($app.Name -ne 'JobHost') { $options += "/win32icon:$icon" }
    $sources = @($source, (Join-Path $PSScriptRoot "WindowsProcess.cs"))
    if ($SetupPayload) {
        $payloadPath = (Resolve-Path -LiteralPath $SetupPayload).Path
        $options += '/reference:System.IO.Compression.dll','/reference:System.IO.Compression.FileSystem.dll',"/resource:$payloadPath,HomeHub.Payload,private"
        $sources += Join-Path $PSScriptRoot 'Setup.cs'
    }
    if ($app.Name -eq 'JobHost') {
        $sources += Join-Path $PSScriptRoot 'JobHost.cs'
        $sources += Join-Path $PSScriptRoot 'PortOwners.cs'
    }
    if ($app.Name -eq 'Entry') { $sources += Join-Path $PSScriptRoot 'Entry.cs' }
    if (!$SetupPayload) { $options += '/reference:System.IO.Compression.dll' }
    $sources += Join-Path $PSScriptRoot 'DistributionZip.cs'
    $sources += Join-Path $PSScriptRoot 'DistributionTrust.cs'
    $sources += Join-Path $PSScriptRoot 'DirectoryReplacement.cs'
    & $compiler @options @sources
    if ($LASTEXITCODE) { throw "Could not build $($app.Value)." }
}
