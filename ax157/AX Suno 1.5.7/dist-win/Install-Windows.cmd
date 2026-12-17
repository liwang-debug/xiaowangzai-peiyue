@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Install-Windows.ps1" %*
set "AX_RESULT=%ERRORLEVEL%"
echo.
if not "%AX_RESULT%"=="0" echo Installation was not verified. Please keep the error text above.
pause
exit /b %AX_RESULT%
