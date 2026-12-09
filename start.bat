@echo off
title Code Learning Platform
cd /d "%~dp0"

if not exist ".venv" (
    echo Creating Python virtual environment...
    py -3 -m venv .venv
    if errorlevel 1 (
        echo Could not create virtual environment. Install Python 3.10+ first.
        pause
        exit /b 1
    )
)

echo Installing or checking dependencies...
".venv\Scripts\python.exe" -m pip install --upgrade pip
".venv\Scripts\python.exe" -m pip install -r requirements.txt

echo.
echo Starting Code Learning Platform...
echo Open http://localhost:8000 in Chrome or Edge (use localhost, not 127.0.0.1, so passkeys work).
echo Keep this window open while using the app.
echo.
".venv\Scripts\python.exe" -m uvicorn app.main:app --host 127.0.0.1 --port 8000
pause
