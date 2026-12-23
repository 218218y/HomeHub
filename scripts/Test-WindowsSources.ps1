# Static checks of the PowerShell and C# sources. Needs the PSScriptAnalyzer module and the .NET SDK.
param([string]$OutputDirectory = (Join-Path ([IO.Path]::GetTempPath()) ('homehub-analyzers-' + [guid]::NewGuid().ToString('N'))))
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Import-Module PSScriptAnalyzer

$scripts = @(git -C $root ls-files '*.ps1' '*.psm1' '*.psd1')
if ($LASTEXITCODE -or !$scripts.Count) { throw 'Cannot list the PowerShell sources.' }
$settings = Join-Path $root '.github/PSScriptAnalyzerSettings.psd1'
$findings = @(foreach ($script in $scripts) {
    Invoke-ScriptAnalyzer -Path (Join-Path $root $script) -Settings $settings |
        ForEach-Object { '{0}:{1} {2} {3}' -f $script, $_.Line, $_.RuleName, $_.Message }
})
$findings
Write-Output ('PowerShell: {0} files, {1} findings' -f $scripts.Count, $findings.Count)

$intermediate = (Join-Path $OutputDirectory 'obj') + [IO.Path]::DirectorySeparatorChar
dotnet build (Join-Path $root 'windows/Analyzers.csproj') --nologo --verbosity quiet --output (Join-Path $OutputDirectory 'bin') `
    "-p:BaseIntermediateOutputPath=$intermediate"
$analyzed = $LASTEXITCODE
Write-Output ('C#: ' + $(if ($analyzed) { 'failed' } else { 'no findings' }))
if ($findings.Count -or $analyzed) { throw 'The Windows sources have findings.' }
