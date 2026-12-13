@echo off
setlocal

REM Build the 32-bit x86-unicode NSIS UI plugin (rikkahub_ui.dll) using MSVC 2022 BuildTools.
REM NSIS 3.x installers are 32-bit x86 Unicode executables, so plugins must target x86.

set "VCVARS32=C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars32.bat"
if not exist "%VCVARS32%" (
  if exist "%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe" (
    for /f "usebackq tokens=*" %%I in (`"%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do (
      if exist "%%I\VC\Auxiliary\Build\vcvars32.bat" set "VCVARS32=%%I\VC\Auxiliary\Build\vcvars32.bat"
    )
  )
)
call "%VCVARS32%" > nul
if errorlevel 1 (
  echo Failed to activate MSVC x86 build tools.
  exit /b 1
)

set "SRC_DIR=%~dp0"
set "OUT_DIR=%~dp0..\plugins\x86-unicode"
set "OBJ_DIR=%TEMP%\rikkahub-ui-plugin-obj"

if not exist "%OUT_DIR%" mkdir "%OUT_DIR%"
if not exist "%OBJ_DIR%" mkdir "%OBJ_DIR%"

REM Regenerate app-aligned Inter + Noto Sans SC subset fonts if Python + fontTools is available.
where python >nul 2>nul
if not errorlevel 1 (
  python "%SRC_DIR%build-font-subset.py"
  if errorlevel 1 (
    echo Font subset regeneration failed; falling back to existing generated TTFs if present.
  )
)

rc.exe /nologo /fo "%OBJ_DIR%\resources.res" "%SRC_DIR%resources.rc"
if errorlevel 1 (
  echo Resource compilation failed.
  rmdir /s /q "%OBJ_DIR%" 2>nul
  exit /b 1
)

REM Compile vendored official Zstandard v1.5.7 single-file decoder at /O2 for full throughput (~720 MB/s).
cl.exe /nologo /utf-8 /c /TC /O2 /Oi /Gy /GL /W3 /MT /Fo"%OBJ_DIR%\zstddeclib.obj" "%SRC_DIR%third_party\zstddeclib.c"
if errorlevel 1 (
  echo Zstd decoder compilation failed.
  rmdir /s /q "%OBJ_DIR%" 2>nul
  exit /b 1
)

cl.exe /nologo /utf-8 /std:c++17 /W4 /WX /DUNICODE /D_UNICODE /Os /Gy /GL /MT /EHsc ^
  /Fo"%OBJ_DIR%\\" ^
  "%SRC_DIR%d2d_engine.cpp" ^
  "%SRC_DIR%rikkahub_ui.cpp" ^
  "%SRC_DIR%controls.cpp" ^
  "%SRC_DIR%pages.cpp" ^
  "%SRC_DIR%payload_unpacker.cpp" ^
  /LD /Fe"%OUT_DIR%\rikkahub_ui.dll" ^
  /link "%OBJ_DIR%\resources.res" "%OBJ_DIR%\zstddeclib.obj" /OPT:REF /OPT:ICF /LTCG /NOLOGO /IMPLIB:"%OBJ_DIR%\rikkahub_ui.lib" ^
  user32.lib gdi32.lib d2d1.lib dwrite.lib dwmapi.lib winmm.lib comctl32.lib uxtheme.lib advapi32.lib bcrypt.lib

set "RC=%errorlevel%"
rmdir /s /q "%OBJ_DIR%" 2>nul
if not "%RC%"=="0" (
  echo Build failed with exit code %RC%.
  exit /b %RC%
)

for %%F in ("%OUT_DIR%\rikkahub_ui.dll") do (
  echo Built %%~fF (%%~zF bytes)
)
exit /b 0
