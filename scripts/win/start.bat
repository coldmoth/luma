@echo off
setlocal DisableDelayedExpansion
cd /d "%~dp0"
if not exist "python\python.exe" (
  echo python\python.exe not found. Copy the WHOLE ma2-panel folder, not single files.
  pause
  exit /b 1
)
set "OPEN_PAGE=--open-browser"
set "LAUNCH_MA2=1"
set "SHOW_MENU=0"
set "BRIDGE_ARGS="
set "FIRST_RUN_ARGS="
set "EXPLICIT_MODE="
set "MODE_ARG="
set "DRIVER_ARG="
set "MOCK_ARG="
set "SETTINGS_PATH=%~dp0settings.json"
:parse_args
if "%~1"=="" goto args_done
if /i "%~1"=="--no-ma2" (
  set "LAUNCH_MA2=0"
  shift
  goto parse_args
)
if /i "%~1"=="--menu" (
  set "SHOW_MENU=1"
  shift
  goto parse_args
)
if /i "%~1"=="--no-menu" (
  set "SHOW_MENU=0"
  shift
  goto parse_args
)
if /i "%~1"=="--no-browser" (
  set "OPEN_PAGE="
  shift
  goto parse_args
)
if /i "%~1"=="--settings" (
  if "%~2"=="" goto missing_value
  set "SETTINGS_PATH=%~2"
  set BRIDGE_ARGS=%BRIDGE_ARGS% --settings "%~2"
  shift
  shift
  goto parse_args
)
if /i "%~1"=="--mode" (
  if "%~2"=="" goto missing_value
  set "MODE_ARG=%~2"
  goto add_mode_arg
)
if /i "%~1"=="--driver" (
  if "%~2"=="" goto missing_value
  set "DRIVER_ARG=%~2"
  goto add_mode_arg
)
if /i "%~1"=="--mock" (
  set "MOCK_ARG=mock"
  set "FIRST_RUN_ARGS=%FIRST_RUN_ARGS% --mock"
  set "SHOW_MENU=0"
  shift
  goto parse_args
)
set BRIDGE_ARGS=%BRIDGE_ARGS% %1
shift
goto parse_args

:add_mode_arg
set FIRST_RUN_ARGS=%FIRST_RUN_ARGS% %1 "%~2"
set "SHOW_MENU=0"
shift
shift
goto parse_args

:missing_value
echo Missing value for %1. 1>&2
exit /b 2

:args_done
rem Match bridge.py precedence when callers pass more than one mode flag.
set "EXPLICIT_MODE=%MOCK_ARG%"
if defined DRIVER_ARG set "EXPLICIT_MODE=%DRIVER_ARG%"
if defined MODE_ARG set "EXPLICIT_MODE=%MODE_ARG%"
if defined EXPLICIT_MODE set "SHOW_MENU=0"
if "%SHOW_MENU%"=="0" goto run_bridge

if exist "%~dp0.updates\recovery.py" (
  "%~dp0python\python.exe" "%~dp0.updates\recovery.py" --recover "%~dp0."
  if errorlevel 1 (
    echo Update recovery failed. Do not start the bridge before resolving this error.
    pause
    exit /b 1
  )
)

set "SAVED_MODE=ma2"
for /f "delims=" %%M in ('""%~dp0python\python.exe" -m ma2panel.artnet_settings --settings "%SETTINGS_PATH%" --get-mode"') do (
  if "%%M"=="artnet" set "SAVED_MODE=artnet"
  if "%%M"=="ma2" set "SAVED_MODE=ma2"
  if "%%M"=="mock" set "SAVED_MODE=mock"
)
set "HALL_TRIAL=0"
if exist "%~dp0ma2panel\HALL_TRIAL" set "HALL_TRIAL=1"
if "%HALL_TRIAL%"=="1" if "%SAVED_MODE%"=="mock" set "SAVED_MODE=ma2"

:mode_menu
echo LUMA - select mode:
echo   [1] Art-Net / sACN  - prepare offline at home ^& run live at venue
echo   [2] grandMA2        - connect to grandMA2 console / onPC
if "%HALL_TRIAL%"=="0" echo   [3] Demo (Mock)     - sandbox preview only (no show saved)
setlocal EnableDelayedExpansion
set "MENU_CHOICE="
set /p "MENU_CHOICE=Press Enter for last mode (%SAVED_MODE%): "
set "CHOSEN_MODE="
if not defined MENU_CHOICE set "CHOSEN_MODE=%SAVED_MODE%"
if "!MENU_CHOICE!"=="1" set "CHOSEN_MODE=artnet"
if "!MENU_CHOICE!"=="2" set "CHOSEN_MODE=ma2"
if "!MENU_CHOICE!"=="3" if "%HALL_TRIAL%"=="0" set "CHOSEN_MODE=mock"
endlocal & set "CHOSEN_MODE=%CHOSEN_MODE%"
if not defined CHOSEN_MODE (
  echo Select one of the available modes.
  goto mode_menu
)
set "LAN_BIND="
if "%CHOSEN_MODE%"=="artnet" set "LAN_BIND=--ensure-lan-bind"
"%~dp0python\python.exe" -m ma2panel.artnet_settings --settings "%SETTINGS_PATH%" --set-mode %CHOSEN_MODE% %LAN_BIND%
if errorlevel 1 (
  echo Could not save the selected LUMA mode.
  pause
  exit /b 1
)
goto run_bridge

:launch_onpc
set "LAUNCHER_MODE="
if defined EXPLICIT_MODE set LAUNCHER_MODE=--mode "%EXPLICIT_MODE%"
if "%LAUNCH_MA2%"=="1" (
  "%~dp0python\python.exe" -m ma2panel.launcher --settings "%SETTINGS_PATH%" %LAUNCHER_MODE%
)
exit /b 0

:run_bridge
if exist "%~dp0.updates\recovery.py" (
  "%~dp0python\python.exe" "%~dp0.updates\recovery.py" --recover "%~dp0."
  if errorlevel 1 (
    echo Update recovery failed. Do not start the bridge before resolving this error.
    pause
    exit /b 1
  )
)
call :launch_onpc
"%~dp0python\python.exe" "%~dp0bridge.py" %OPEN_PAGE% %FIRST_RUN_ARGS% %BRIDGE_ARGS%
if %errorlevel%==3 (
  set "OPEN_PAGE="
  set "FIRST_RUN_ARGS="
  set "EXPLICIT_MODE="
  ping -n 2 127.0.0.1 >nul
  echo Restarting the bridge with new settings...
  goto run_bridge
)
set "BRIDGE_RC=%errorlevel%"
echo.
echo Bridge stopped (code %BRIDGE_RC%). Log: bridge.log
pause
exit /b %BRIDGE_RC%
