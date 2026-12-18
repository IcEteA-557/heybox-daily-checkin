@echo off
chcp 65001 >nul
node "%~dp0run_daily.js" %*
exit /b %errorlevel%
