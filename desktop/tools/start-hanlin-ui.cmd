@echo off
setlocal
rem One-click launcher: configure HANLIN_UI_DATA_DIR once, or pass --data-dir as the first argument.
rem Example: start-hanlin-ui.cmd --data-dir "C:\path\to\hanlin-data" --proposal-queue "C:\path\to\hanlin-data\memory-proposals"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 24 or newer is required.
  pause
  exit /b 1
)
node --no-warnings=ExperimentalWarning "%~dp0hanlin-ui.mjs" %*
if errorlevel 1 (
  echo.
  echo Hanlin UI stopped with an error. Check the message above.
  pause
)
endlocal
