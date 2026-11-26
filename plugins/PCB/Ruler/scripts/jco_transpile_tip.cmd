@echo off
REM M6: call cross-platform jco_transpile.cmake (no bash).
setlocal
set "ROOT=%~dp0.."
cmake "-DPCB_RULER_DIR=%ROOT%" -P "%ROOT%\jco_transpile.cmake"
exit /b %ERRORLEVEL%
