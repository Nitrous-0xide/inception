@echo off
set "PATH=C:\Users\elliot\AppData\Local\Temp\opencode\rustup\toolchains\stable-x86_64-pc-windows-gnu\bin;C:\Users\elliot\AppData\Local\Temp\opencode\cargo\bin;%PATH%"
set "CARGO_HOME=C:\Users\elliot\AppData\Local\Temp\opencode\cargo"
set "RUSTUP_HOME=C:\Users\elliot\AppData\Local\Temp\opencode\rustup"
cd /d C:\Users\elliot\inception\native
cargo.exe %*
