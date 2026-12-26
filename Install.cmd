@echo off
cd /d "%~dp0"
if not exist .venv\Scripts\python.exe (
  where py >nul 2>&1
  if errorlevel 1 (python -m venv .venv) else (py -3.12 -m venv .venv)
)
.venv\Scripts\python.exe -m pip install -r requirements.txt
if errorlevel 1 goto error
.venv\Scripts\python.exe -X utf8 scripts\import_account.py
if not errorlevel 1 exit /b 0
:error
pause
exit /b 1
