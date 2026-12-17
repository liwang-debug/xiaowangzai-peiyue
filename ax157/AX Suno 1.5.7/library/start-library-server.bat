@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
echo ============================================
echo   AX Music Library Backend
echo   http://127.0.0.1:17881
echo ============================================
set "PY="
where py >nul 2>nul && set "PY=py -3"
if not defined PY where python >nul 2>nul && set "PY=python"
if not defined PY (
  echo Python 3 not found. Install it from https://www.python.org/downloads/
  echo Remember to tick "Add python.exe to PATH".
  pause
  exit /b 1
)
%PY% "%~dp0library_server.py"
if errorlevel 1 pause
