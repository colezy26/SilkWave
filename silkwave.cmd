@echo off
chcp 65001 >nul
node "%~dp0bin\silk2mp3.mjs" %*
