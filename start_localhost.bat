@echo off
cd /d "%~dp0"
if not exist "memory_sim.exe" (
    echo Compiling memory_sim.c...
    if exist "C:\Program Files (x86)\Dev-Cpp\MinGW64\bin\gcc.exe" (
        "C:\Program Files (x86)\Dev-Cpp\MinGW64\bin\gcc.exe" -Wall -Wextra -std=c99 -O2 memory_sim.c -o memory_sim.exe -lws2_32
    ) else (
        gcc -Wall -Wextra -std=c99 -O2 memory_sim.c -o memory_sim.exe -lws2_32
    )
    if errorlevel 1 exit /b 1
)
echo.
echo Starting Contiguous Memory Allocation Simulator...
echo.
memory_sim.exe
