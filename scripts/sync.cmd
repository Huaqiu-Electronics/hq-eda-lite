@echo off
REM hqpcb-lite 同步：优先走 bash sync.sh（含 pcbview）；无 bash 时仅同步插件。
REM 用法：lite\scripts\sync.cmd
setlocal EnableExtensions

set "SCRIPT_DIR=%~dp0"
if "%SCRIPT_DIR:~-1%"=="\" set "SCRIPT_DIR=%SCRIPT_DIR:~0,-1%"

where bash >nul 2>&1
if not errorlevel 1 (
  bash "%SCRIPT_DIR%\sync.sh"
  exit /b %ERRORLEVEL%
)

echo warning: bash not found; running plugins-only fallback ^(no pcbview^)
echo          install Git Bash or WSL, then re-run for Left/Property host
call "%SCRIPT_DIR%\sync-plugins.cmd"
exit /b %ERRORLEVEL%
