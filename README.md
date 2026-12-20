# Blueprint Dynamics — Shared Android Play Release Workflows

Zero-dependency Google Play Console publisher and reusable GitHub Actions workflow shared across all **Blueprint Dynamics LLC** Android apps (`Bitpurge`, `SubQueue`, `Symmr`, and future projects).

## 1. Add to Any New Native Android App (12 lines)

Create `.github/workflows/release.yml` in the app repo:

```yaml
name: Build & publish release

on:
  push:
    branches: [main]
  workflow_dispatch:

jobs:
  release:
    uses: BlueprintDynamics/play-release-workflows/.github/workflows/android-play-release.yml@main
    with:
      android_dir: '.'
      play_track: 'internal'
      release_status: 'draft'
    secrets: inherit
```

For a **Capacitor** app, set `android_dir: 'android'`, `web_install_cmd: 'bun install --frozen-lockfile'`, and `web_build_cmd: 'VITE_ANDROID_ONLY=true bun run build && npx cap sync android'`.

## 2. One-Command Secret Setup for Any New Repo

From PowerShell (using your shared account-wide service account key):

```powershell
gh secret set PLAY_SERVICE_ACCOUNT_JSON --repo BlueprintDynamics/<NewRepo> < "$env:USERPROFILE\.config\blueprint-dynamics\play-service-account.json"
```

Plus the app's upload keystore secrets: `KEYSTORE_BASE64`, `KEYSTORE_PASSWORD`, `KEY_ALIAS`, `KEY_PASSWORD`.

## 3. Store Listing Metadata, Contact Details & Graphics Layout (Optional)

Drop localized files under `store-listing/metadata/<locale>/` (e.g., `en-US`, `es-419`, `pt-BR`, `hi-IN`, `de-DE`, `fr-FR`, `ja-JP`, `ko-KR`, `id`):

- `title.txt` (≤ 30 chars)
- `short_description.txt` (≤ 80 chars)
- `full_description.txt` (≤ 4,000 chars)
- `changelogs/default.txt` (≤ 500 chars)
- Optional `images/` folder inside any locale (uploaded when `--sync-images` / `sync_images: true`):
  - `icon.png` (512×512), `featureGraphic.png` (1024×500)
  - `phoneScreenshots/` (up to 8 PNG/JPGs), `sevenInchScreenshots/`, `tenInchScreenshots/`
- Optional `store-listing/metadata/app-details.json` for contact info:
  ```json
  { "defaultLanguage": "en-US", "contactEmail": "contact@blueprintdynamics.net", "contactWebsite": "https://blueprintdynamics.net" }
  ```

## 4. Local CLI Usage

Works in any Blueprint Dynamics Android project directory (automatically finds `~/.config/blueprint-dynamics/play-service-account.json` and auto-detects `applicationId`):

```powershell
node play-publish.mjs --dry-run
node play-publish.mjs --track production --status draft
node play-publish.mjs --promote 6 --track production --status completed --skip-listings
node play-publish.mjs --listings-only --sync-images
```
