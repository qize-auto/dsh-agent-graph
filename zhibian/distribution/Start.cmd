@echo off
setlocal DisableDelayedExpansion
set "NODE_PATH="
set "NODE_OPTIONS="
"%~dp0runtime\node.exe" "%~dp0app\distribution\setup.mjs"
if errorlevel 1 pause
