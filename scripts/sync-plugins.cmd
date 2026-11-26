@echo off
REM 已改名为 sync.cmd（含插件同步 + Python client 生成）。
echo note: sync-plugins.cmd renamed to sync.cmd
call "%~dp0sync.cmd" %*
exit /b %ERRORLEVEL%
