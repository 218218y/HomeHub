@echo off
setlocal
set "root=%~dp0"
set "config=%root%config\cloud-web.local.json"
if not "%~1"=="" set "config=%~f1"
if not exist "%config%" (
    echo Missing cloud configuration: "%config%"
    echo Copy config\cloud-web.example.json to config\cloud-web.local.json and set your two HTTPS origins.
    pause
    exit /b 1
)
where node.exe >nul 2>nul
if errorlevel 1 (
    echo Node.js is required. Install the Node.js version used for HomeHub builds.
    pause
    exit /b 1
)
node.exe "%root%scripts\build-cloud-web.mjs" "%config%"
set "result=%errorlevel%"
if not "%result%"=="0" pause
exit /b %result%
