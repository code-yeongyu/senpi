# Bundled Windows shell

`shell-prebuild.yml` builds natively on `windows-latest` (x64) and `windows-11-arm` (arm64) using the pinned upstream commit, its Rust toolchain and lockfile, and the three overlay programs. Both targets link the MSVC runtime statically.

After inspection, smoke tests, notice verification and a Microsoft Defender scan, each `senpi-shell-win32-<arch>` artifact contains `bash.exe`, `sh.exe`, `tools/timeout.exe`, `manifest.json`, `LICENSE` and `THIRD-PARTY-NOTICES.txt`.
