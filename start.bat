@echo off
cd /d "%~dp0"
where node >nul 2>nul || (echo Please install Node.js 20 or newer from https://nodejs.org, then run this again. & pause & exit /b 1)
node server.js
pause
