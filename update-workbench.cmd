@echo off
title Update workbench
powershell -NoProfile -ExecutionPolicy Bypass -File "C:\Users\<user>\.dsh\agent-collab\update-workbench.ps1" %*
echo.
pause
