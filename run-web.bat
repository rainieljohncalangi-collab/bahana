@echo off
title TestSync Web Server
cd /d "%~dp0"
set "PORT=5000"

echo Starting TestSync web server...
echo.
echo Browser on this PC: http://localhost:5000
for /f "usebackq delims=" %%I in (`powershell -NoProfile -Command "(Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -match '^192\.|^10\.' -and $_.IPAddress -ne '127.0.0.1' } | Sort-Object PrefixLength | Select-Object -First 1 -ExpandProperty IPAddress)"`) do set "LAN_IP=%%I"
if defined LAN_IP (
    echo Open from phones or another PC: http://%LAN_IP%:5000
    echo.
)
echo Press Ctrl+C to stop the server.
echo.

set "CHROME=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
if not exist "%CHROME%" set "CHROME=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
if not exist "%CHROME%" set "CHROME=%LocalAppData%\Google\Chrome\Application\chrome.exe"

if exist "%CHROME%" (
    start "" "%CHROME%" "http://localhost:5000/dashboard.html?updated=docx"
) else (
    echo Google Chrome was not found. Opening the default browser instead...
    start "" "http://localhost:5000/dashboard.html?updated=docx"
)
npm start

pause
