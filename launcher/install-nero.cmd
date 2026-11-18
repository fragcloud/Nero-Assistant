@echo off
setlocal EnableExtensions
cd /d "%~dp0.."

echo Installing NERO dependencies (pinned locally) ...
node scripts\setup.js
if errorlevel 1 (
  echo Setup failed.
  pause
  exit /b 1
)

echo.
echo NERO is installed. Run launcher\start-nero.cmd to launch it.
if not exist "bin\nero-ui.exe" (
  echo.
  echo Note: bin\nero-ui.exe was not found. The launcher will open the UI in your browser.
  echo Build the Tauri shell with: cd src-tauri ^&^& cargo tauri build
)
pause
exit /b 0
