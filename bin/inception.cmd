@echo off
setlocal
bun "%~dp0inception.mjs" %*
exit /b %ERRORLEVEL%
