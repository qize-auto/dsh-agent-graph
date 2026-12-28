@echo off
setlocal DisableDelayedExpansion
set "NODE_PATH="
set "NODE_OPTIONS="
"%~dp0runtime\node.exe" "%~dp0app\cli.mjs" %*
exit /b %ERRORLEVEL%
