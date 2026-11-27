@echo off
setlocal
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\Update.ps1" %*
set "update_result=%errorlevel%"
if "%~1"=="" pause
exit /b %update_result%
