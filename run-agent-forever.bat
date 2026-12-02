@echo off
REM Supervisor wrapper for the scraper agent.
REM Restarts node agent.js on ANY exit, clean or crash.
REM Task Scheduler runs this at logon; this loop covers exits that
REM Task Scheduler would not treat as a failure (exit code 0).
title MRUPWORKBOT_AGENT
cd /d "%~dp0"

:loop
echo.
echo [%date% %time%] Starting agent...
node agent.js
echo [%date% %time%] Agent exited with code %errorlevel%. Restarting in 5s...
timeout /t 5 /nobreak >nul
goto loop
