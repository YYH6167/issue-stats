@echo off
chcp 65001 >nul
cd /d "%~dp0"
title KD Issue Server

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo   [!] Node.js not found.
  echo   Please install Node.js LTS from https://nodejs.org and run this file again.
  echo.
  pause
  exit /b
)

echo.
echo   Starting KD Issue Server ...
echo   Keep this window open. Closing it stops the server.
echo.
node server.js

echo.
echo   Server stopped.
pause
