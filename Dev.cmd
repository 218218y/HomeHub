@echo off
setlocal
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0scripts\Dev.ps1" %*
set "result=%errorlevel%"
if not "%result%"=="0" pause
exit /b %result%
