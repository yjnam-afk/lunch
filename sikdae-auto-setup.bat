@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 식권대장 음식점 자동 업데이트 설정
echo  - 로그인 정보는 이 PC에만 암호화해 저장합니다.
echo  - 매주 월요일 오전 10시에 목록을 새로 받아 사이트에 반영합니다. (PC가 켜져 있어야 합니다)
echo.
node scripts\sikdae-import.js --save-login
if errorlevel 1 goto fail
if not exist data\sikdae-login.dat goto fail
schtasks /Create /TN "LunchSikdaeSync" /TR "\"%~dp0sikdae-auto.bat\"" /SC WEEKLY /D MON /ST 10:00 /F
if errorlevel 1 goto fail
echo.
echo 설정 완료. 지금 바로 한 번 실행하려면 sikdae-auto.bat 을 더블클릭하세요.
echo 자동 실행을 끄려면: schtasks /Delete /TN LunchSikdaeSync /F
pause
exit /b 0
:fail
echo.
echo 설정하지 못했습니다. 위 메시지를 확인해 주세요.
pause
exit /b 1
