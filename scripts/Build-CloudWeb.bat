@echo off
setlocal
set "root=%~dp0..\"
where node.exe >nul 2>nul
if errorlevel 1 (
    echo Node.js is required. Install the Node.js version used for HomeHub builds.
    pause
    exit /b 1
)
if "%~1"=="" (
    node.exe "%root%scripts\build-cloud-web.mts"
) else (
    node.exe "%root%scripts\build-cloud-web.mts" "%~f1"
)
set "result=%errorlevel%"
if not "%result%"=="0" (
    pause
    exit /b %result%
)
if "%~1"=="" start "" "%root%dist"
exit /b 0
