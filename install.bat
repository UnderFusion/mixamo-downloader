@echo off
setlocal
title Mixamo Downloader - Install
cd /d "%~dp0"

echo === Installing Mixamo Downloader ===
echo.

where npm.cmd >nul 2>nul
if errorlevel 1 (
    echo ERROR: npm was not found. Install Node.js 22.12 or newer from https://nodejs.org, then reopen this window.
    pause
    exit /b 1
)

if not exist "package.json" (
    echo ERROR: package.json not found in "%cd%".
    pause
    exit /b 1
)

if not exist "package-lock.json" (
    echo ERROR: package-lock.json not found. "npm ci" needs the lockfile next to package.json.
    pause
    exit /b 1
)

echo Installing Electron and dependencies...
call npm.cmd ci
if errorlevel 1 (
    echo.
    echo ERROR: "npm ci" failed. Check your internet connection and the messages above.
    pause
    exit /b 1
)

echo.
echo === Done! Run start.bat ===
pause
exit /b 0
