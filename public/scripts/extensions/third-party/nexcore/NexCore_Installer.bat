@echo off
setlocal enabledelayedexpansion
title NexCore v2.0 - One-Click SillyTavern Installer (Windows)

echo ============================================================
echo   NexCore v2.0 - One-Click Installer for SillyTavern
echo ============================================================
echo.

set "PKG_DIR=%~dp0"
if "%PKG_DIR:~-1%"=="\" set "PKG_DIR=%PKG_DIR:~0,-1%"

where node >nul 2>nul
if errorlevel 1 (
    echo [ERROR] Node.js was not found in PATH. Please install Node.js v22.16+ first.
    exit /b 1
)
for /f "tokens=1 delims=." %%v in ('node -v') do set "NODE_MAJ=%%v"
set "NODE_MAJ=%NODE_MAJ:v=%"
if %NODE_MAJ% LSS 22 (
    echo [WARN] Node.js v22+ is recommended for built-in SQLite ^(found v%NODE_MAJ%^).
)

set "DETECTED_ST="
for %%D in (
    "%PKG_DIR%\..\..\..\..\.."
    "%PKG_DIR%"
    "%CD%"
    "%PKG_DIR%\.."
    "%PKG_DIR%\..\SillyTavern"
) do (
    if not defined DETECTED_ST (
        if exist "%%~fD\config.yaml" (
            if exist "%%~fD\server.js" (
                set "DETECTED_ST=%%~fD"
            ) else if exist "%%~fD\package.json" (
                set "DETECTED_ST=%%~fD"
            )
        )
    )
)

set "ST_DIR="
if defined DETECTED_ST (
    echo Detected SillyTavern at: !DETECTED_ST!
    set /p "USER_ST=Press Enter to use detected path, or type a different path: "
    if "!USER_ST!"=="" (
        set "ST_DIR=!DETECTED_ST!"
    ) else (
        set "ST_DIR=!USER_ST!"
    )
) else (
    set /p "ST_DIR=Enter full path to your SillyTavern folder (e.g. C:\SillyTavern): "
)
if "%ST_DIR:~-1%"=="\" set "ST_DIR=%ST_DIR:~0,-1%"

if not exist "%ST_DIR%\config.yaml" (
    echo [ERROR] Could not find config.yaml in "%ST_DIR%". Aborting.
    exit /b 1
)

echo.
echo [1/4] Checking server plugin at "%ST_DIR%\plugins\nexcore"...
if exist "%PKG_DIR%\plugins\nexcore" (
    if /i not "%PKG_DIR%\plugins\nexcore"=="%ST_DIR%\plugins\nexcore" (
        xcopy "%PKG_DIR%\plugins\nexcore" "%ST_DIR%\plugins\nexcore" /E /I /Y >nul
        echo       Copied plugins\nexcore.
    ) else (
        echo       Already in target plugins\nexcore; skipping self-copy.
    )
) else if exist "%ST_DIR%\plugins\nexcore" (
    echo       Using existing "%ST_DIR%\plugins\nexcore".
) else (
    echo [ERROR] plugins\nexcore not found in "%PKG_DIR%" or "%ST_DIR%\plugins\nexcore".
    exit /b 1
)

echo [2/4] Checking client extension at "%ST_DIR%\public\scripts\extensions\third-party\nexcore"...
if exist "%PKG_DIR%\public\scripts\extensions\third-party\nexcore" (
    if /i not "%PKG_DIR%\public\scripts\extensions\third-party\nexcore"=="%ST_DIR%\public\scripts\extensions\third-party\nexcore" (
        xcopy "%PKG_DIR%\public\scripts\extensions\third-party\nexcore" "%ST_DIR%\public\scripts\extensions\third-party\nexcore" /E /I /Y >nul
        echo       Copied public\scripts\extensions\third-party\nexcore.
    ) else (
        echo       Already in target extension folder; skipping self-copy.
    )
) else if /i "%PKG_DIR%"=="%ST_DIR%\public\scripts\extensions\third-party\nexcore" (
    echo       Running from target extension folder; skipping self-copy.
) else (
    echo [WARN] Client extension source not found in "%PKG_DIR%"; keeping existing target if present.
)
if exist "%PKG_DIR%\public\scripts\extensions\third-party\nexcore-v1-stage" (
    if /i not "%PKG_DIR%\public\scripts\extensions\third-party\nexcore-v1-stage"=="%ST_DIR%\public\scripts\extensions\third-party\nexcore-v1-stage" (
        xcopy "%PKG_DIR%\public\scripts\extensions\third-party\nexcore-v1-stage" "%ST_DIR%\public\scripts\extensions\third-party\nexcore-v1-stage" /E /I /Y >nul
        echo       Copied public\scripts\extensions\third-party\nexcore-v1-stage ^(NexCore Workspace^).
    )
)

echo [3/4] Installing plugin dependencies (npm install)...
echo       This may take 30-60 seconds on first run...
pushd "%ST_DIR%\plugins\nexcore"
powershell -NoProfile -Command "$log = [System.IO.Path]::GetTempFileName(); $psi = New-Object System.Diagnostics.ProcessStartInfo; $psi.FileName = 'cmd.exe'; $psi.Arguments = '/c npm install --no-audit --no-fund --loglevel=error > \"' + $log + '\" 2>&1'; $psi.WorkingDirectory = (Get-Location).Path; $psi.UseShellExecute = $false; $p = [System.Diagnostics.Process]::Start($psi); $spin = @('|','/','-','\'); $sw = [System.Diagnostics.Stopwatch]::StartNew(); $i = 0; while (-not $p.HasExited) { $s = [int]$sw.Elapsed.TotalSeconds; Write-Host -NoNewline (\"`r      Installing packages... \" + $spin[$i %% 4] + \" ${s}s   \"); Start-Sleep -Milliseconds 250; $i++ }; $p.WaitForExit(); $s = [int]$sw.Elapsed.TotalSeconds; if ($p.ExitCode -eq 0) { Write-Host (\"`r      npm install completed in ${s}s.          \") } else { Write-Host (\"`r      npm install failed after ${s}s.          \"); if (Test-Path $log) { Get-Content $log } }; Remove-Item $log -ErrorAction SilentlyContinue; exit $p.ExitCode"
if errorlevel 1 (
    popd
    echo [ERROR] npm install failed.
    if not defined NEXCORE_NO_PAUSE pause
    exit /b 1
)
popd

echo [4/4] Enabling server plugins in "%ST_DIR%\config.yaml"...
powershell -NoProfile -Command "$p='%ST_DIR%\config.yaml'; $c=Get-Content $p -Raw; if ($c -match 'enableServerPlugins:') { $c=$c -replace 'enableServerPlugins:\s*false','enableServerPlugins: true' } else { $c=$c + \"`nenableServerPlugins: true`n\" }; Set-Content $p $c -NoNewline"

echo.
echo ============================================================
echo   NexCore v2.0 installed cleanly!
echo   - Target: %ST_DIR%
echo   - SQLite is zero-config by default (nexcore.sqlite auto-creates on first boot).
echo   - Optional MariaDB: copy plugins\nexcore\.env.example to .env
echo   - Restart SillyTavern and confirm the badge shows SQLITE LIVE.
echo ============================================================
if not defined NEXCORE_NO_PAUSE pause
