@echo off
rem One-click start for EnterpriseX (needs Docker Desktop running).
cd /d "%~dp0"
docker compose up -d --build
echo.
echo EnterpriseX is starting. Open http://localhost:3300  (login: finance@enterprisex.test / Password123!)
echo Stop with:  docker compose down
pause
