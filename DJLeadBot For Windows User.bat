@echo off
cd /d "%~dp0"
title DJLeadBot
color 0A

echo.
echo  Checking Node.js...
node --version >nul 2>&1
if %errorlevel% neq 0 (
    echo  Node.js not found. Installing now...
    winget install OpenJS.NodeJS.LTS --silent --accept-package-agreements --accept-source-agreements

    for /f "tokens=*" %%i in ('where /r "C:\Program Files\nodejs" node.exe 2^>nul') do set "NODE_PATH=%%~dpi"
    if defined NODE_PATH (
        set "PATH=%NODE_PATH%;%PATH%"
    ) else (
        echo  Restarting to apply Node.js installation...
        start "" "%~f0"
        exit
    )
    echo  Node.js installed successfully!
    echo.
)

echo  Node.js ready.
echo.
echo  Installing / updating packages...
call npm install --silent
echo  Packages ready.
echo.
echo  Starting DJLeadBot...
echo.

powershell -Command "Start-Sleep -Seconds 3; Start-Process 'http://localhost:47822/dashboard'" &
node server.js
pause
