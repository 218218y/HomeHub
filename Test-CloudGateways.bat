@echo off
setlocal
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\Test-CloudGateways.ps1"
set "result=%errorlevel%"
pause
exit /b %result%
