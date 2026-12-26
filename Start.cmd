@echo off
cd /d "%~dp0"
.venv\Scripts\python.exe -X utf8 main.py
if not errorlevel 1 exit /b 0
:error
pause
exit /b 1
