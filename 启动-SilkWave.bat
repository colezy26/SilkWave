@echo off
setlocal
chcp 65001 >nul
title SilkWave v1.1.0
cd /d "%~dp0"

where node >nul 2>&1
if not errorlevel 1 goto :have_node
if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "PATH=%LOCALAPPDATA%\Programs\nodejs;%PATH%"
if exist "%ProgramFiles%\nodejs\node.exe" set "PATH=%ProgramFiles%\nodejs;%PATH%"
where node >nul 2>&1
if errorlevel 1 goto :no_node

:have_node
if exist "node_modules\silk-wasm\package.json" goto :launch
echo First run: installing silk-wasm...
call npm install --no-audit --no-fund
if errorlevel 1 goto :install_fail

:launch
echo Starting SilkWave v1.1.0...
node "%~dp0bin\silk2mp3.mjs" serve --app
if errorlevel 1 goto :run_fail
exit /b 0

:no_node
echo [ERROR] Node.js not found. Please install Node.js 18+.
pause
exit /b 1

:install_fail
echo [ERROR] npm install failed.
pause
exit /b 1

:run_fail
echo [ERROR] SilkWave exited unexpectedly.
pause
exit /b 1
