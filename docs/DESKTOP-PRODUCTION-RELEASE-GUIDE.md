# Desktop POS Production Release Guide

Product: **Restaurant POS**  
Application Identifier: `com.restaurant.erp.pos`  
Version: `0.1.0`  
Architecture: Windows x64 (`tauri` v2 + WebView2 + local SQLite)

> **Critical safety warning:** Never launch a `com.restaurant.erp.pos` release binary on a Windows user profile that holds an active real POS database (`%APPDATA%\com.restaurant.erp.pos\restaurant.db`), because Tauri resolves `app_config_dir()` via Windows `SHGetKnownFolderPath` and **ignores** `%APPDATA%` overrides. Test the installer on a separate Windows user account or VM.

---

## 1. Current Status & Blocker for Production Installer

- **Verified Staging Release Installers (already built in DEF-11T, gitignored):**
  - Location: `E:\restaurant\staging-private\release-installer\`
  - Target URL baked in: `https://quaint-indigo-gull-08.hostingersite.com` (**staging only — do NOT distribute as production!**)
  - Files:
    - `Restaurant POS_0.1.0_x64-setup.exe` (`3,325,448` bytes, SHA-256 `765B7DCC5E177272514E77C3FC393B366D776DE02DEFC99FEC0BB966C06DD595`)
    - `Restaurant POS_0.1.0_x64_en-US.msi` (`4,734,976` bytes, SHA-256 `A390610063079E8EBF873B257B5A1FF2B42287F5D0813AE148769AECB2BA9E4A`)
    - `Restaurant POS_0.1.0_x64-portable.exe` (`13,215,232` bytes, SHA-256 `C885DDAAF5A7D5E4FC6DC75A398D5C6412D7B1BEC1359816B6B14BE64B0ED819`)
- **Why the final production installer is NOT built yet:** No production domain (`<PROD_API_URL>`) or production RSA public verification key (`<PROD_PUBLIC_PEM>`) has been provisioned yet. Baking the staging URL or staging public key into a production installer would misroute real restaurants to staging.

---

## 2. Build the Production Windows Installer (PowerShell)

Run these exact steps on Windows **after** the production Hostinger app and production RSA key pair exist (`prod-offline-public.pem` copied from `/home/<HOSTINGER_USER>/prod/secrets/offline-public.pem`):

```powershell
# 1. Create an empty envDir config so apps/desktop/.env.local is NEVER read into the bundle
$workDir = 'E:\restaurant\prod-release-private'
$emptyEnv = "$workDir\empty-env"
New-Item -ItemType Directory -Force -Path $emptyEnv | Out-Null

@'
import { defineConfig, mergeConfig } from 'E:/restaurant/apps/desktop/node_modules/vite/dist/node/index.js';
import baseConfig from 'E:/restaurant/apps/desktop/vite.config.ts';
export default defineConfig((env) =>
  mergeConfig(typeof baseConfig === 'function' ? baseConfig(env) : baseConfig, {
    envDir: 'E:/restaurant/prod-release-private/empty-env',
  }),
);
'@ | Set-Content -Path "$workDir\vite.prod-release.config.mjs" -Encoding UTF8

Set-Content -Path "$workDir\tauri.release-nobuild.json" -Value '{"build":{"beforeBuildCommand":""}}' -Encoding UTF8

# 2. Set ONLY the production HTTPS API URL and production PUBLIC verification key
$env:VITE_API_URL = 'https://<PROD_DOMAIN>'
Remove-Item Env:VITE_POS_DEVICE_ID -ErrorAction SilentlyContinue
$pubPem = (Get-Content -Raw "$workDir\prod-offline-public.pem").Trim()
if (-not $pubPem.StartsWith('-----BEGIN PUBLIC KEY-----')) { throw 'Expected a PUBLIC key PEM!' }
$env:VITE_AUTH_OFFLINE_PUBLIC_KEY = $pubPem

# 3. Ensure disk space (>4 GB free on E: before Cargo release compile) and build frontend
Set-Location 'E:\restaurant'
pnpm.cmd --filter @restaurant/desktop exec tsc --noEmit
pnpm.cmd --filter @restaurant/desktop exec vite build -c "$workDir/vite.prod-release.config.mjs"

# 4. Verify the compiled bundle contains ONLY production URL + public key and ZERO leaks
$js = 'apps/desktop/dist/assets/*.js'
$pubMarker = ($pubPem -split "`r?`n")[1].Substring(0, 24)
if (Select-String -Path $js -Pattern 'PRIVATE KEY' -SimpleMatch) { throw 'PRIVATE KEY in bundle!' }
if (Select-String -Path $js -Pattern 'hostingersite.com' -SimpleMatch) { throw 'Staging URL leaked!' }
if (Select-String -Path $js -Pattern 'localhost:4000' -SimpleMatch) { throw 'Local API URL leaked!' }
if (Select-String -Path $js -Pattern '89bca3cd-aa2f-46b1-b059-083323ccef1e' -SimpleMatch) { throw 'Staging device ID leaked!' }
if (-not (Select-String -Path $js -Pattern '<PROD_DOMAIN>' -SimpleMatch)) { throw 'Production URL missing!' }
if (-not (Select-String -Path $js -Pattern $pubMarker -SimpleMatch)) { throw 'Production public key missing!' }

# 5. Build Tauri release binary + NSIS (.exe) + MSI (.msi) installers
Set-Location 'E:\restaurant\apps\desktop'
node ./node_modules/@tauri-apps/cli/tauri.js build --config "$workDir/tauri.release-nobuild.json"

# 6. Collect installers + portable binary + SHA-256 checksums into a clean release folder
$out = "$workDir\installers-0.1.0"
New-Item -ItemType Directory -Force -Path $out | Out-Null
Copy-Item -LiteralPath 'src-tauri\target\release\bundle\nsis\Restaurant POS_0.1.0_x64-setup.exe' -Destination $out -Force
Copy-Item -LiteralPath 'src-tauri\target\release\bundle\msi\Restaurant POS_0.1.0_x64_en-US.msi' -Destination $out -Force
Copy-Item -LiteralPath 'src-tauri\target\release\restaurant-pos.exe' -Destination "$out\Restaurant POS_0.1.0_x64-portable.exe" -Force

Get-ChildItem -LiteralPath $out -File | ForEach-Object {
  $hash = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash
  "$hash  $($_.Name)  ($($_.Length) bytes)"
} | Set-Content -Path "$out\SHA256SUMS.txt" -Encoding UTF8

Get-Content "$out\SHA256SUMS.txt"
(Get-Item "$out\Restaurant POS_0.1.0_x64-portable.exe").VersionInfo |
  Select-Object ProductName, FileVersion, ProductVersion, FileDescription
```

---

## 3. First-Time Installation & Approval Pairing Workflow

1. Run `Restaurant POS_0.1.0_x64-setup.exe` (or `.msi`) on the target Windows counter PC.
2. On first launch, the app automatically generates and persists a unique terminal UUID — **staff never enter a Device ID**.
3. Enter:
   - **Restaurant pairing code** (copied from Web Owner **Settings → POS Devices**)
   - **Terminal name** (e.g., `Front Counter POS`)
4. Click **Request Owner approval**. The terminal waits on **Waiting for Owner approval** and cannot access any restaurant data.
5. On Web, the **Owner** opens **Settings → POS Devices**, selects the branch, and clicks **Approve** (or **Reject**).
6. Within ~5 seconds (or on clicking **Check approval status**), the Desktop terminal automatically switches to the **Email + Password** staff login screen.
7. Existing already-paired terminals continue working without re-pairing.
8. To update later: bump `version` in `apps/desktop/src-tauri/tauri.conf.json`, rebuild using the steps above, and install the newer `.exe`/`.msi` in place (local SQLite DB and persisted terminal UUID in `%APPDATA%\com.restaurant.erp.pos\` are preserved across upgrades).

> **Keep private build folder out of Git:** Add `prod-release-private/` to `.gitignore` or store it outside the repository before creating it. Never commit installer binaries or `.env` files.
