@echo off
setlocal EnableExtensions
cd /d "%~dp0.."

if not exist "node_modules\" (
  echo NERO dependencies are missing. Run launcher\install-nero.cmd first.
  pause
  exit /b 1
)

for /f "delims=" %%p in ('node -e "const fs=require('fs'),os=require('os'),path=require('path');const home=process.env.NERO_HOME||path.join(os.homedir(),'.nero');try{const c=JSON.parse(fs.readFileSync(path.join(home,'config.json'),'utf8'));process.stdout.write(String((c.server&&c.server.port)||4817));}catch(e){process.stdout.write('4817');}"') do set "NERO_PORT=%%p"

echo Starting NERO server on 127.0.0.1:%NERO_PORT% ...
start "NERO Server" /min cmd /c "node server\index.js"

set /a NERO_TRIES=0
:wait
set /a NERO_TRIES+=1
curl -s -o nul "http://127.0.0.1:%NERO_PORT%/api/health"
if not errorlevel 1 goto ready
if %NERO_TRIES% GEQ 40 goto timeout
timeout /t 1 /nobreak >nul
goto wait

:ready
if exist "bin\nero-ui.exe" (
  echo Launching NERO floating shell ...
  start "" "bin\nero-ui.exe"
) else (
  echo bin\nero-ui.exe not found; opening the same UI in your default browser.
  start "" "http://127.0.0.1:%NERO_PORT%/"
)
exit /b 0

:timeout
echo.
echo The server did not answer on port %NERO_PORT%. Check the NERO Server window for errors.
pause
exit /b 1
