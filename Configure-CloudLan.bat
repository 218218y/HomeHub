@echo off
setlocal
where node.exe >nul 2>nul
if errorlevel 1 (
    echo Node.js is required.
    exit /b 1
)
if "%~2"=="" (
    echo Usage: Configure-CloudLan.bat ^<local IPv4^> ^<private CIDR^>
    echo Example only: Configure-CloudLan.bat 192.168.1.20 192.168.1.0/24
    pause
    exit /b 1
)
node.exe "%~dp0scripts\configure-cloud-lan.mjs" "%~1" "%~2"
exit /b %errorlevel%
