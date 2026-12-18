@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not exist data mkdir data
set LUNCH_URL=https://lunch-orcin.vercel.app
echo ==== %date% %time% ==== >> data\sikdae-auto.log
node scripts\sikdae-import.js --auto >> data\sikdae-auto.log 2>&1
if errorlevel 1 exit /b 1
rem 새로 들어온 곳의 사진·메뉴·리뷰 수 채우기
node scripts\enrich-kakao.js >> data\sikdae-auto.log 2>&1
node scripts\enrich-naver.js >> data\sikdae-auto.log 2>&1
