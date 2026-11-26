@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0windows\Update-Portable.ps1" %*
if errorlevel 1 (
    echo Update failed. See the update log and message above.
    exit /b 1
)
