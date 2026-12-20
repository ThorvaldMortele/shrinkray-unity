# Shrinkray

Shows what makes a Unity WebGL build big, and which setting shrinks it.

Open a WebGL build folder, or drop it on the window. Shrinkray reads it on your computer and shows:

- **What players download**, packed and unpacked.
- **What's inside** the `.data` file and the `.wasm`.
- **Unity's build report** from Editor.log: every asset in the build, biggest first.
- **What to change**, ranked: each fix names the Unity setting, and the saving where it can be measured.
- **What changed since your last build.** Shrinkray watches the folder and re-checks when Unity writes a new build.

Nothing is uploaded. No account, no telemetry.

## Download

Installers for Windows and Linux are on the [Releases page](https://github.com/ThorvaldMortele/shrinkray-unity/releases).

- **Windows:** run the `.exe` installer (or the `.msi`). The app isn't code-signed yet, so SmartScreen may say "Windows protected your PC": choose **More info → Run anyway**.
- **Linux:** the `.AppImage` (make it executable, then run it) or the `.deb`. Shrinkray uses WebKitGTK 4.1, which most desktops already have.

macOS isn't built yet.

## How to use it

1. Build your project for WebGL (called Web in Unity 6).
2. Open the build folder in Shrinkray, or drop it on the window. The export folder and its `Build` folder both work.
3. Keep Shrinkray open while you work. Every new build is scanned and compared with the one before.

Per-asset fixes come from the build report Unity writes to its Editor.log after each build. Shrinkray finds it on its own:

| System | Editor.log |
| --- | --- |
| Windows | `%LOCALAPPDATA%\Unity\Editor\Editor.log` |
| Linux | `~/.config/unity3d/Editor.log` |
| macOS | `~/Library/Logs/Unity/Editor.log` |

When the editor restarts, Unity renames the log to `Editor-prev.log`; Shrinkray checks that one too. You can also drop any log file on the window, for example one from a build machine.

## What it checks

| Check | From |
| --- | --- |
| Compression off, or Gzip where Brotli would be smaller (measured) | the build files |
| Function names or debug data inside the `.wasm` (measured) | the `.wasm` |
| Code size, with the stripping settings for your Unity version | the `.wasm` and `.data` |
| Biggest textures, audio clips, fonts and videos | the build report |
| Everything built in from `Resources` folders | the build report |
| Shader, mesh and animation totals | the build report |
| The splash screen logo (Unity 6) | the build report |
| A symbols file in the upload folder | the build files |
| Whether your host must send `Content-Encoding` | the build files |

Sizes from the build report are uncompressed, as Unity reports them. Savings are only shown where Shrinkray can measure them.

Works with Unity 2020.3 and newer: Brotli, Gzip or uncompressed builds, with or without Decompression Fallback, and with hashed file names.

## Build from source

You need Node 22 or newer, Rust (stable), and the [Tauri prerequisites](https://tauri.app/start/prerequisites/) for your system.

```sh
npm install
npm run tauri dev       # run the app with hot reload
npm test                # front-end tests
npm run build && cd src-tauri && cargo test   # Rust tests (they embed dist/)
npm run tauri build     # installers in src-tauri/target/release/bundle
```

## Releasing

1. Set the new version in `package.json`, `src-tauri/tauri.conf.json` and `src-tauri/Cargo.toml`.
2. Commit, then push a tag: `git tag v0.1.0 && git push origin v0.1.0`.
3. GitHub Actions builds the Windows and Linux installers into a draft release. Check it, then publish it.

## License

MIT. See [LICENSE](LICENSE).
