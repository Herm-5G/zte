@echo off
cd /d "%~dp0"
where py >nul 2>nul
if %errorlevel%==0 (
  start "" py MF935-Auto.py
  exit /b
)
where python >nul 2>nul
if %errorlevel%==0 (
  start "" python MF935-Auto.py
  exit /b
)
echo Python 3 was not found.
echo Install it from https://www.python.org/downloads/ and tick "Add Python to PATH".
pause
