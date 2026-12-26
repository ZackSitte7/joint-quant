@echo off
cd /d "%~dp0"
echo Stop monitoring and trading? Existing orders and positions will remain.
choice /M "Stop Quant"
if errorlevel 2 exit /b
.venv\Scripts\python.exe -X utf8 main.py stop
if not errorlevel 1 exit /b 0
:error
pause
exit /b 1
