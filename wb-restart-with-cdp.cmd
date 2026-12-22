@echo off
setlocal EnableDelayedExpansion
rem Restart WorkBuddy with a remote debugging port, then self-verify.
rem Why a kill is required: the flag is only read at process start, and the
rem single-instance lock silently drops it when an instance is already alive.
rem Every step is written to wb-restart.log so the outcome is checkable later.

set "EXE=C:\Users\<user>\AppData\Local\Programs\WorkBuddy\WorkBuddy.exe"
set "PORT=9223"
set "LOG=%~dp0wb-restart.log"

call :log "=== restart requested by agent ==="

if not exist "%EXE%" (
  call :log "[X] exe not found: %EXE%"
  exit /b 1
)

call :log "killing WorkBuddy in 20s (window for the last message to be delivered)"
timeout /t 20 >nul

for /f "tokens=2 delims=," %%p in ('tasklist /FI "IMAGENAME eq WorkBuddy.exe" /FO CSV /NH 2^>nul') do (
  taskkill /PID %%~p /T /F >nul 2>&1
)

set /a n=0
:waitgone
timeout /t 1 >nul
tasklist /FI "IMAGENAME eq WorkBuddy.exe" 2>nul | find /I "WorkBuddy.exe" >nul
if not errorlevel 1 (
  set /a n+=1
  if !n! lss 20 goto waitgone
)
call :log "processes cleared after ~!n!s"

start "" "%EXE%" --remote-debugging-port=%PORT%
call :log "launched with --remote-debugging-port=%PORT%"

set /a k=0
:poll
timeout /t 2 >nul
set /a k+=1
powershell -NoProfile -Command "try{$r=Invoke-WebRequest -UseBasicParsing 'http://127.0.0.1:%PORT%/json/version' -TimeoutSec 3; exit 0}catch{exit 1}" >nul 2>&1
if not errorlevel 1 (
  call :log "[OK] port %PORT% live after ~!k! polls"
  goto done
)
if !k! lss 15 goto poll

call :log "[X] port %PORT% never came up; relaunching without the flag so the app still works"
start "" "%EXE%"

:done
call :log "=== done ==="
exit /b 0

:log
>>"%LOG%" echo [%date% %time%] %~1
exit /b 0
