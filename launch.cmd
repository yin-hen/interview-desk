@echo off
rem 静默启动：无黑窗。若需查看启动日志，请改用 launch-debug.cmd
start "" wscript.exe //nologo "%~dp0launch.vbs"
