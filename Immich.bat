@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"

set "APP_DIR=%~dp0"
if "%APP_DIR:~-1%"=="\" set "APP_DIR=%APP_DIR:~0,-1%"
set "BUN_EXE=%USERPROFILE%\.bun\bin\bun.exe"
if not exist "%BUN_EXE%" set "BUN_EXE=bun"
set "PG_CTL=%APP_DIR%\stack\pgsql-14\bin\pg_ctl.exe"
set "DB_DIR=G:\immich\Database"
if not exist "%DB_DIR%\PG_VERSION" set "DB_DIR=%APP_DIR%\stack\pgsql-data"

if /i "%~1"=="start"    goto START_SILENT
if /i "%~1"=="silent"   goto START_SILENT
if /i "%~1"=="stop"     goto STOP_ALL
if /i "%~1"=="restart"  goto RESTART_ALL
if /i "%~1"=="status"   goto STATUS_ALL
if /i "%~1"=="update"   goto UPDATE_ALL
if /i "%~1"=="rollback" goto ROLLBACK_UPDATE
if /i "%~1"=="setup"    goto RUN_SETUP

:MENU
cls
echo ============================================================
echo              IMMICH NATIVE CONTROL CENTER
echo ============================================================
echo   [1] Start (Silent Background)
echo   [2] Restart Stack
echo   [3] Status ^& Health
echo   [4] Stop All Services
echo   [5] Update from Immich Releases (Self-Healing Merge)
echo   [6] Rollback Last Update
echo   [7] First-Time Machine Setup
echo   [0] Exit
echo ============================================================
echo.
choice /C 12345670 /N /T 10 /D 1 /M "Select an option [Default=1 in 10s]: "
set "SEL=%errorlevel%"
if "%SEL%"=="1" goto START_SILENT_PAUSE
if "%SEL%"=="2" goto RESTART_PAUSE
if "%SEL%"=="3" goto STATUS_PAUSE
if "%SEL%"=="4" goto STOP_PAUSE
if "%SEL%"=="5" goto UPDATE_PAUSE
if "%SEL%"=="6" goto ROLLBACK_PAUSE
if "%SEL%"=="7" goto SETUP_PAUSE
exit /b 0

:START_SILENT
curl.exe -s -m 2 http://127.0.0.1:2283/api/server/ping >nul 2>&1
if %errorlevel% equ 0 (
    echo [OK] Immich is already online.
    exit /b 0
)
echo [*] Starting Immich Native Supervisor silently...
> "%TEMP%\immich_bg.vbs" echo CreateObject("WScript.Shell").Run """%BUN_EXE%"" run ""%APP_DIR%\windows\supervisor.js""", 0, False
wscript.exe "%TEMP%\immich_bg.vbs"
timeout /t 1 /nobreak >nul
del /f /q "%TEMP%\immich_bg.vbs" >nul 2>&1
exit /b 0

:START_SILENT_PAUSE
call :START_SILENT
echo [*] Waiting for startup...
timeout /t 8 /nobreak >nul
call :PRINT_STATUS
pause
goto MENU

:STOP_ALL
echo [*] Stopping Immich, ML, Postgres, and Redis...
taskkill /F /IM bun.exe >nul 2>&1
taskkill /F /IM python.exe >nul 2>&1
if exist "%PG_CTL%" (
    "%PG_CTL%" -D "%DB_DIR%" stop >nul 2>&1
)
taskkill /F /IM redis-server.exe >nul 2>&1
echo [OK] All services stopped.
exit /b 0

:STOP_PAUSE
call :STOP_ALL
pause
goto MENU

:RESTART_ALL
call :STOP_ALL
timeout /t 2 /nobreak >nul
call :START_SILENT
exit /b 0

:RESTART_PAUSE
call :RESTART_ALL
timeout /t 8 /nobreak >nul
call :PRINT_STATUS
pause
goto MENU

:STATUS_ALL
call :PRINT_STATUS
exit /b 0

:STATUS_PAUSE
call :PRINT_STATUS
pause
goto MENU

:PRINT_STATUS
echo.
echo ==================== IMMICH STATUS ====================
curl.exe -s -m 3 http://127.0.0.1:2283/api/server/ping
if %errorlevel% equ 0 (echo  [API 2283 ONLINE]) else (echo  [API 2283 OFFLINE])
curl.exe -s -m 3 http://127.0.0.1:3003/ping
if %errorlevel% equ 0 (echo  [ML 3003 ONLINE]) else (echo  [ML 3003 OFFLINE])
tasklist /FI "IMAGENAME eq postgres.exe" /NH 2>nul | findstr /i "postgres.exe" >nul && echo PostgreSQL : RUNNING || echo PostgreSQL : STOPPED
tasklist /FI "IMAGENAME eq redis-server.exe" /NH 2>nul | findstr /i "redis-server.exe" >nul && echo Redis      : RUNNING || echo Redis      : STOPPED
tasklist /FI "IMAGENAME eq bun.exe" /NH 2>nul | findstr /i "bun.exe" >nul && echo Bun Server : RUNNING || echo Bun Server : STOPPED
tasklist /FI "IMAGENAME eq python.exe" /NH 2>nul | findstr /i "python.exe" >nul && echo Python ML  : RUNNING || echo Python ML  : STOPPED
echo =======================================================
echo.
exit /b 0

:UPDATE_ALL
shift
"%BUN_EXE%" run "%APP_DIR%\windows\updater.js" %1 %2 %3 %4
exit /b %errorlevel%

:UPDATE_PAUSE
"%BUN_EXE%" run "%APP_DIR%\windows\updater.js"
pause
goto MENU

:ROLLBACK_UPDATE
"%BUN_EXE%" run "%APP_DIR%\windows\updater.js" --rollback
exit /b %errorlevel%

:ROLLBACK_PAUSE
"%BUN_EXE%" run "%APP_DIR%\windows\updater.js" --rollback
pause
goto MENU

:RUN_SETUP
powershell -NoProfile -ExecutionPolicy Bypass -File "%APP_DIR%\windows\setup.ps1"
exit /b %errorlevel%

:SETUP_PAUSE
powershell -NoProfile -ExecutionPolicy Bypass -File "%APP_DIR%\windows\setup.ps1"
pause
goto MENU
