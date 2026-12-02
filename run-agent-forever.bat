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
REM Use ping rather than `timeout`: timeout needs a real console stdin and
REM aborts with "Input redirection is not supported" when it does not have
REM one, which would silently break this restart loop. ping always works.
ping -n 6 127.0.0.1 >nul 2>&1
goto loop
