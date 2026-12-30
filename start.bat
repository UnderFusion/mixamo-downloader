@echo off
setlocal
title Mixamo Downloader
cd /d "%~dp0"
where npm.cmd >nul 2>nul || goto :missing
if not exist "node_modules\electron-updater\package.json" goto :install
if exist "node_modules\.bin\electron.cmd" goto :launch
:install
call npm.cmd ci
if errorlevel 1 goto :failed
:launch
call npm.cmd start
if errorlevel 1 goto :failed
exit /b 0

:missing
echo Install Node.js 22.12 or newer with npm first.
:failed
echo Mixamo Downloader could not start. Check the messages above.
pause
exit /b 1
