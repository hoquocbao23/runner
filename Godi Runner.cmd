@echo off
rem Double-click in File Explorer to open Godi Runner on Windows. Requires Node.js 18+.
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Khong tim thay Node.js. Cai Node 18 tro len tu https://nodejs.org roi chay lai.
  pause
  exit /b 1
)
node server.js %*
if errorlevel 1 pause
