@echo off
setlocal
title Mixamo Downloader
cd /d "%~dp0" || exit /b 1
where npm.cmd >nul 2>nul || goto :missing
if not exist "node_modules\electron-updater\package.json" goto :install
if not exist "node_modules\.bin\electron.cmd" goto :install
if /i not "%~1"=="--build" goto :launch
if not exist "node_modules\.bin\electron-builder.cmd" goto :install
call npm.cmd ls --depth=0 --include=dev >nul 2>nul
if not errorlevel 1 goto :launch

:install
call npm.cmd ci --include=dev
if errorlevel 1 goto :failed

:launch
if /i "%~1"=="--build" (
    echo Building Mixamo Downloader from the current project...
    call npm.cmd run pack -- --config.directories.output=dist/nexus
    if errorlevel 1 goto :failed
    echo Launching Mixamo Downloader...
    "dist\nexus\win-unpacked\Mixamo Downloader.exe"
) else (
    call npm.cmd start
)
if errorlevel 1 goto :failed
exit /b 0

:missing
echo Install Node.js 22.12 or newer with npm first.
:failed
echo Mixamo Downloader could not start. Check the messages above.
if /i not "%~1"=="--build" pause
exit /b 1
