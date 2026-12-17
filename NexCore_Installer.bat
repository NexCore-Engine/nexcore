@echo off
setlocal enabledelayedexpansion
title NexCore Installer for SillyTavern

echo ========================================================
echo   NexCore Installer for SillyTavern
echo ========================================================
echo.

set "SRC=%~dp0"
set "ST_DIR="

:: Auto-detect if running directly inside SillyTavern's third-party extensions folder
for %%I in ("%SRC%..\..\..\..\..") do (
    if exist "%%~fI\server.js" set "ST_DIR=%%~fI"
)

if defined ST_DIR (
    echo Auto-detected SillyTavern at: %ST_DIR%
) else (
    set /p "ST_DIR=Enter or drag-and-drop your SillyTavern folder path: "
)

:: Strip surrounding quotes if the user dragged and dropped the folder
set "ST_DIR=%ST_DIR:"=%"

:: Remove trailing backslash if present
if "%ST_DIR:~-1%"=="\" set "ST_DIR=%ST_DIR:~0,-1%"

:: Sanity check that this is actually a SillyTavern folder
if not exist "%ST_DIR%\server.js" (
    echo.
    echo [ERROR] Could not find server.js in: %ST_DIR%
    echo Make sure you pointed to your main SillyTavern folder.
    pause
    exit /b 1
)

echo.
echo [1/3] Copying server plugin to plugins\nexcore\ ...
mkdir "%ST_DIR%\plugins\nexcore" 2>nul
xcopy /E /I /Y "%SRC%plugins\nexcore" "%ST_DIR%\plugins\nexcore" >nul

echo [2/3] Copying client extension to public\scripts\extensions\third-party\nexcore\ ...
mkdir "%ST_DIR%\public\scripts\extensions\third-party\nexcore" 2>nul
xcopy /E /I /Y "%SRC%public\scripts\extensions\third-party\nexcore" "%ST_DIR%\public\scripts\extensions\third-party\nexcore" >nul

echo [3/3] Checking Node.js dependencies in plugins\nexcore\ ...
pushd "%ST_DIR%\plugins\nexcore"
if exist "package.json" (
    call npm install
)
popd

echo.
echo ========================================================
echo   Done! Next steps:
echo   1. Open "%ST_DIR%\config.yaml"
echo   2. Set: enableServerPlugins: true
echo   3. Restart SillyTavern
echo   4. Open Extensions -^> NexCore in ST to verify SQLITE LIVE
echo ========================================================
echo.
pause