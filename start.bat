@echo off
chcp 65001 >nul
title Haravan Image Uploader
cd /d "%~dp0"

echo ========================================================
echo   HARAVAN IMAGE UPLOADER - Cong cu upload anh hang loat
echo ========================================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo [LOI] Khong tim thay Node.js tren may.
  echo Vui long cai dat Node.js tai https://nodejs.org roi thu lai.
  echo.
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo [1/2] Lan chay dau tien: Dang cai dat thu vien...
  call npm install
  if errorlevel 1 (
    echo [LOI] Cai dat thu vien that bai.
    pause
    exit /b 1
  )
  echo.
  echo [2/2] Dang kiem tra trinh duyet Playwright Chromium...
  call npx playwright install chromium
)

echo Dang khoi dong giao dien tai http://127.0.0.1:3179 ...
echo Giu cua so nay mo trong suot qua trinh su dung.
echo Bam Ctrl+C hoac dong cua so nay de tat ung dung.
echo.

set HARAVAN_OPEN_BROWSER=1
node src/server.mjs
pause
