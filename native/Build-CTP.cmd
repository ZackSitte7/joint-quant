@echo off
setlocal
cd /d "%~dp0"
if "%~1"=="" (
  echo Usage: Build-CTP.cmd path-to-vnpy_ctp-api
  exit /b 2
)
set "SDK=%~f1"
where cl.exe >nul 2>&1
if errorlevel 1 call :load_msvc
if errorlevel 1 exit /b 2
if not exist "%SDK%\include\ctp\ThostFtdcTraderApi.h" exit /b 2
if not exist "%SDK%\libs\thosttraderapi_se.lib" exit /b 2
if not exist "%SDK%\thosttraderapi_se.dll" exit /b 2
if not exist "..\backend\.local\td" mkdir "..\backend\.local\td"
pushd "..\backend\.local"
cl.exe /nologo /std:c++17 /EHsc /D_CRT_SECURE_NO_WARNINGS /DQUANT_WINDOWS /I"%SDK%\include\ctp" /Fe:bridge.next.exe "..\..\native\bridge.cpp" "%SDK%\libs\thosttraderapi_se.lib"
if errorlevel 1 (
  popd
  exit /b 1
)
copy /y "%SDK%\thosttraderapi_se.dll" . >nul || goto fail
move /y bridge.next.exe bridge.exe >nul || goto fail
popd
exit /b 0
:fail
popd
exit /b 1

:load_msvc
set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
if not exist "%VSWHERE%" goto missing_msvc
for /f "usebackq delims=" %%I in (`"%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do set "VSROOT=%%I"
if not defined VSROOT goto missing_msvc
call "%VSROOT%\VC\Auxiliary\Build\vcvars64.bat"
exit /b %errorlevel%
:missing_msvc
echo Visual Studio C++ x64 Build Tools are required.
exit /b 2

