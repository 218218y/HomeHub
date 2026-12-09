@echo off
setlocal
where node.exe >nul 2>nul
if errorlevel 1 (
    echo Node.js is required.
    exit /b 1
)
node.exe "%~dp0scripts\configure-cloud-lan.mjs" %*
exit /b %errorlevel%
