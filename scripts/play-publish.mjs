#!/usr/bin/env node
/**
 * Generalized, zero-dependency Google Play Console publisher for Blueprint Dynamics LLC apps.
 *
 * Works with any Android (Kotlin/Java/Compose) or Capacitor project.
 * Uses Google Play Android Publisher API v3 directly via Node 20+ built-in crypto + fetch:
 *   1. Auto-detects applicationId from app/build.gradle(.kts) or android/app/build.gradle(.kts)
 *   2. Validates store-listing/metadata/<locale>/ text, changelogs, app-details.json & images
 *   3. Uploads a signed .aab bundle (or promotes an existing versionCode via --promote)
 *   4. Updates the target release track with localized release notes
 *   5. Syncs localized store listings (title, short description, full description)
 *   6. Optionally syncs contact details (app-details.json) and store graphics/screenshots (--sync-images)
 *   7. Commits the Play Console edit transactionally
 *
 * Authentication (first match wins):
 *   1. --key <path/to/service-account.json>
 *   2. PLAY_SERVICE_ACCOUNT_JSON env var (raw JSON or base64-encoded JSON)
 *   3. ./android/play-service-account.json or ./play-service-account.json
 *   4. ~/.config/blueprint-dynamics/play-service-account.json (shared org-wide key)
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CWD = process.cwd();
const API_BASE = 'https://androidpublisher.googleapis.com/androidpublisher/v3';
const UPLOAD_BASE = 'https://androidpublisher.googleapis.com/upload/androidpublisher/v3';
const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/androidpublisher';

const LIMITS = {
  title: 30,
  shortDescription: 80,
  fullDescription: 4000,
  changelog: 500,
  maxScreenshotsPerType: 8,
};

const SINGLE_IMAGE_FILES = [
  { file: 'icon', imageType: 'icon' },
  { file: 'featureGraphic', imageType: 'featureGraphic' },
];

const SCREENSHOT_DIRS = [
  { dir: 'phoneScreenshots', imageType: 'phoneScreenshots' },
  { dir: 'sevenInchScreenshots', imageType: 'sevenInchScreenshots' },
  { dir: 'tenInchScreenshots', imageType: 'tenInchScreenshots' },
];

function detectPackageName(rootDir) {
  const candidates = [
    path.join(rootDir, 'android', 'app', 'build.gradle'),
    path.join(rootDir, 'android', 'app', 'build.gradle.kts'),
    path.join(rootDir, 'app', 'build.gradle'),
    path.join(rootDir, 'app', 'build.gradle.kts'),
  ];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, 'utf8');
    const m = text.match(/applicationId\s*(?:=|\s)\s*["']([^"']+)["']/);
    if (m) return m[1];
  }
  return null;
}

function detectDefaultAab(rootDir) {
  const candidates = [
    path.join(rootDir, 'android', 'app', 'build', 'outputs', 'bundle', 'release', 'app-release.aab'),
    path.join(rootDir, 'app', 'build', 'outputs', 'bundle', 'release', 'app-release.aab'),
  ];
  return candidates.find(f => fs.existsSync(f)) ?? candidates[0];
}

function parseArgs(argv) {
  const opts = {
    packageName: null,
    aab: null,
    metadataDir: path.join(CWD, 'store-listing', 'metadata'),
    track: 'internal',
    status: 'draft',
    priority: 2,
    promoteVersionCode: null,
    keyPath: null,
    listingsOnly: false,
    skipListings: false,
    syncImages: false,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--package' || a === '-p') opts.packageName = argv[++i];
    else if (a === '--aab') opts.aab = path.resolve(argv[++i]);
    else if (a === '--metadata-dir') opts.metadataDir = path.resolve(argv[++i]);
    else if (a === '--track') opts.track = argv[++i];
    else if (a === '--status') opts.status = argv[++i];
    else if (a === '--priority') opts.priority = Number(argv[++i]);
    else if (a === '--promote') opts.promoteVersionCode = String(argv[++i]);
    else if (a === '--key') opts.keyPath = path.resolve(argv[++i]);
    else if (a === '--listings-only') opts.listingsOnly = true;
    else if (a === '--skip-listings') opts.skipListings = true;
    else if (a === '--sync-images') opts.syncImages = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--help' || a === '-h') {
      console.log(
        'Usage: node play-publish.mjs [--package <appId>] [--aab <path>] [--promote <versionCode>] [--track internal|alpha|beta|production] [--status draft|completed] [--priority 0..5] [--metadata-dir <dir>] [--listings-only] [--skip-listings] [--sync-images] [--key <json>] [--dry-run]'
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  opts.packageName = opts.packageName || detectPackageName(CWD);
  if (!opts.packageName) {
    throw new Error('Could not auto-detect applicationId. Pass --package <com.example.app>.');
  }
  if (!opts.aab) opts.aab = detectDefaultAab(CWD);

  const validTracks = new Set(['internal', 'alpha', 'beta', 'production']);
  if (!validTracks.has(opts.track)) throw new Error(`Invalid --track "${opts.track}" (expected internal|alpha|beta|production)`);
  const validStatus = new Set(['draft', 'completed']);
  if (!validStatus.has(opts.status)) throw new Error(`Invalid --status "${opts.status}" (expected draft|completed)`);
  if (!Number.isInteger(opts.priority) || opts.priority < 0 || opts.priority > 5) {
    throw new Error(`Invalid --priority "${opts.priority}" (expected integer 0..5)`);
  }
  return opts;
}

function readTrimmed(filePath) {
  if (!fs.existsSync(filePath)) return null;
  return fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n').trim();
}

function imageContentType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  return null;
}

function collectLocaleImages(localeDir, lang, errors) {
  const imagesRoot = path.join(localeDir, 'images');
  if (!fs.existsSync(imagesRoot)) return [];
  const uploads = [];

  for (const { file, imageType } of SINGLE_IMAGE_FILES) {
    for (const ext of ['.png', '.jpg', '.jpeg']) {
      const candidate = path.join(imagesRoot, `${file}${ext}`);
      if (fs.existsSync(candidate)) {
        uploads.push({ language: lang, imageType, files: [candidate] });
        break;
      }
    }
  }

  for (const { dir, imageType } of SCREENSHOT_DIRS) {
    const shotDir = path.join(imagesRoot, dir);
    if (!fs.existsSync(shotDir)) continue;
    const files = fs
      .readdirSync(shotDir, { withFileTypes: true })
      .filter(d => d.isFile() && imageContentType(d.name))
      .map(d => path.join(shotDir, d.name))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    if (files.length > LIMITS.maxScreenshotsPerType) {
      errors.push(`${lang}/${dir}: found ${files.length} images (max ${LIMITS.maxScreenshotsPerType})`);
    } else if (files.length > 0) {
      uploads.push({ language: lang, imageType, files });
    }
  }
  return uploads;
}

function loadAndValidateMetadata(metadataDir, required, syncImages) {
  if (!fs.existsSync(metadataDir)) {
    if (required) throw new Error(`Metadata directory not found: ${metadataDir}`);
    return { listings: [], releaseNotes: [], appDetails: null, imageGroups: [] };
  }

  const errors = [];
  let appDetails = null;
  const detailsPath = path.join(metadataDir, 'app-details.json');
  if (fs.existsSync(detailsPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(detailsPath, 'utf8'));
      appDetails = {};
      for (const k of ['defaultLanguage', 'contactEmail', 'contactWebsite', 'contactPhone']) {
        if (typeof parsed[k] === 'string' && parsed[k].trim()) appDetails[k] = parsed[k].trim();
      }
      if (Object.keys(appDetails).length === 0) appDetails = null;
    } catch (e) {
      errors.push(`app-details.json: invalid JSON (${e.message})`);
    }
  }

  const locales = fs
    .readdirSync(metadataDir, { withFileTypes: true })
    .filter(d => d.isDirectory() && d.name !== 'images')
    .map(d => d.name)
    .sort();

  if (locales.length === 0 && required) {
    throw new Error(`No locale directories found in ${metadataDir}`);
  }

  const listings = [];
  const releaseNotes = [];
  const imageGroups = [];

  for (const lang of locales) {
    const dir = path.join(metadataDir, lang);
    const title = readTrimmed(path.join(dir, 'title.txt'));
    const shortDescription = readTrimmed(path.join(dir, 'short_description.txt'));
    const fullDescription = readTrimmed(path.join(dir, 'full_description.txt'));
    const changelog = readTrimmed(path.join(dir, 'changelogs', 'default.txt'));

    if (!title) errors.push(`${lang}: missing title.txt`);
    else if (title.length > LIMITS.title) errors.push(`${lang}: title.txt is ${title.length} chars (max ${LIMITS.title})`);

    if (!shortDescription) errors.push(`${lang}: missing short_description.txt`);
    else if (shortDescription.length > LIMITS.shortDescription)
      errors.push(`${lang}: short_description.txt is ${shortDescription.length} chars (max ${LIMITS.shortDescription})`);

    if (!fullDescription) errors.push(`${lang}: missing full_description.txt`);
    else if (fullDescription.length > LIMITS.fullDescription)
      errors.push(`${lang}: full_description.txt is ${fullDescription.length} chars (max ${LIMITS.fullDescription})`);

    if (changelog) {
      if (changelog.length > LIMITS.changelog) {
        errors.push(`${lang}: changelogs/default.txt is ${changelog.length} chars (max ${LIMITS.changelog})`);
      } else {
        releaseNotes.push({ language: lang, text: changelog });
      }
    }

    listings.push({ language: lang, title, shortDescription, fullDescription });

    if (syncImages) {
      imageGroups.push(...collectLocaleImages(dir, lang, errors));
    }
  }

  if (errors.length > 0) {
    throw new Error(`Play Store metadata validation failed:\n  - ${errors.join('\n  - ')}`);
  }
  return { listings, releaseNotes, appDetails, imageGroups };
}

function loadServiceAccount(keyPath) {
  let raw = null;
  if (keyPath) {
    if (!fs.existsSync(keyPath)) throw new Error(`Service account file not found: ${keyPath}`);
    raw = fs.readFileSync(keyPath, 'utf8');
  } else if (process.env.PLAY_SERVICE_ACCOUNT_JSON?.trim()) {
    const envVal = process.env.PLAY_SERVICE_ACCOUNT_JSON.trim();
    raw = envVal.startsWith('{') ? envVal : Buffer.from(envVal, 'base64').toString('utf8');
  } else {
    const searchPaths = [
      path.join(CWD, 'android', 'play-service-account.json'),
      path.join(CWD, 'play-service-account.json'),
      path.join(os.homedir(), '.config', 'blueprint-dynamics', 'play-service-account.json'),
    ];
    const found = searchPaths.find(p => fs.existsSync(p));
    if (found) raw = fs.readFileSync(found, 'utf8');
  }

  if (!raw) {
    throw new Error(
      'Missing Google Play service account credentials. Set PLAY_SERVICE_ACCOUNT_JSON, pass --key <path>, or save ~/.config/blueprint-dynamics/play-service-account.json.'
    );
  }
  const creds = JSON.parse(raw);
  if (!creds.client_email || !creds.private_key) {
    throw new Error('Service account JSON must contain client_email and private_key.');
  }
  return creds;
}

function base64Url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

async function getAccessToken(creds) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claimSet = base64Url(
    JSON.stringify({
      iss: creds.client_email,
      scope: SCOPE,
      aud: OAUTH_TOKEN_URL,
      iat: now,
      exp: now + 3600,
    })
  );
  const unsigned = `${header}.${claimSet}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(unsigned);
  const signature = base64Url(signer.sign(creds.private_key));
  const assertion = `${unsigned}.${signature}`;

  const res = await fetch(OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
  });
  const body = await res.json();
  if (!res.ok || !body.access_token) {
    throw new Error(`OAuth token exchange failed (${res.status}): ${JSON.stringify(body)}`);
  }
  return body.access_token;
}

async function apiRequest(url, { method = 'GET', token, body, contentType = 'application/json' }) {
  const headers = { Authorization: `Bearer ${token}` };
  if (contentType) headers['Content-Type'] = contentType;
  const res = await fetch(url, { method, headers, body });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // non-JSON response
  }
  if (!res.ok) {
    const detail = json?.error?.message ?? text;
    throw new Error(`Play API ${method} ${url} failed (${res.status}): ${detail}`);
  }
  return json;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const needMetadata = opts.listingsOnly || !opts.skipListings;
  const { listings, releaseNotes, appDetails, imageGroups } = loadAndValidateMetadata(
    opts.metadataDir,
    opts.listingsOnly,
    opts.syncImages
  );

  console.log(`Package: ${opts.packageName}`);
  if (listings.length > 0) {
    console.log(`Validated ${listings.length} Play Store locale(s): ${listings.map(l => l.language).join(', ')}`);
    console.log(`Validated ${releaseNotes.length} localized release note(s).`);
  } else if (needMetadata) {
    console.log('No store-listing/metadata/ directory found — will skip store listing sync.');
  }
  if (appDetails) {
    console.log(`Validated app-details.json fields: ${Object.keys(appDetails).join(', ')}`);
  }
  if (opts.syncImages) {
    const totalImages = imageGroups.reduce((n, g) => n + g.files.length, 0);
    console.log(`Validated ${totalImages} store image(s) across ${imageGroups.length} group(s).`);
  }

  if (opts.promoteVersionCode) {
    console.log(`Mode: --promote versionCode=${opts.promoteVersionCode} → track="${opts.track}", status="${opts.status}"`);
  } else if (!opts.listingsOnly) {
    if (!fs.existsSync(opts.aab)) {
      throw new Error(`AAB file not found: ${opts.aab}`);
    }
    const sizeMb = (fs.statSync(opts.aab).size / (1024 * 1024)).toFixed(2);
    console.log(`AAB ready: ${opts.aab} (${sizeMb} MB) → track="${opts.track}", status="${opts.status}"`);
  } else {
    console.log('Mode: --listings-only (skipping AAB upload)');
  }

  if (opts.dryRun) {
    console.log('DRY RUN OK: All inputs and limits verified. No changes were sent to Google Play Console.');
    return;
  }

  const creds = loadServiceAccount(opts.keyPath);
  console.log(`Authenticating with Google Play as ${creds.client_email}...`);
  const token = await getAccessToken(creds);

  const edit = await apiRequest(`${API_BASE}/applications/${opts.packageName}/edits`, {
    method: 'POST',
    token,
    body: JSON.stringify({}),
  });
  const editId = edit.id;
  console.log(`Opened Play Console edit: ${editId}`);

  if (opts.promoteVersionCode || !opts.listingsOnly) {
    let versionCode = opts.promoteVersionCode;
    if (!versionCode) {
      console.log('Uploading signed .aab bundle...');
      const aabBytes = fs.readFileSync(opts.aab);
      const bundle = await apiRequest(
        `${UPLOAD_BASE}/applications/${opts.packageName}/edits/${editId}/bundles?uploadType=media`,
        {
          method: 'POST',
          token,
          contentType: 'application/octet-stream',
          body: aabBytes,
        }
      );
      versionCode = String(bundle.versionCode);
      console.log(`Uploaded AAB versionCode=${versionCode}`);
    }

    const release = {
      versionCodes: [versionCode],
      status: opts.status,
      inAppUpdatePriority: opts.priority,
    };
    if (releaseNotes.length > 0) release.releaseNotes = releaseNotes;

    console.log(
      `Updating track "${opts.track}" (versionCode=${versionCode}, status="${opts.status}", inAppUpdatePriority=${opts.priority})...`
    );
    await apiRequest(`${API_BASE}/applications/${opts.packageName}/edits/${editId}/tracks/${opts.track}`, {
      method: 'PUT',
      token,
      body: JSON.stringify({ track: opts.track, releases: [release] }),
    });
  }

  if (!opts.skipListings && appDetails) {
    await apiRequest(`${API_BASE}/applications/${opts.packageName}/edits/${editId}/details`, {
      method: 'PATCH',
      token,
      body: JSON.stringify(appDetails),
    });
    console.log(`Synced app contact details (${Object.keys(appDetails).join(', ')})`);
  }

  if (!opts.skipListings && listings.length > 0) {
    for (const listing of listings) {
      await apiRequest(
        `${API_BASE}/applications/${opts.packageName}/edits/${editId}/listings/${encodeURIComponent(listing.language)}`,
        {
          method: 'PUT',
          token,
          body: JSON.stringify(listing),
        }
      );
      console.log(`Synced store listing: ${listing.language} ("${listing.title}")`);
    }
  }

  if (opts.syncImages && imageGroups.length > 0) {
    for (const group of imageGroups) {
      const lang = encodeURIComponent(group.language);
      const type = encodeURIComponent(group.imageType);
      await apiRequest(`${API_BASE}/applications/${opts.packageName}/edits/${editId}/listings/${lang}/${type}`, {
        method: 'DELETE',
        token,
        contentType: null,
      });
      for (const file of group.files) {
        await apiRequest(
          `${UPLOAD_BASE}/applications/${opts.packageName}/edits/${editId}/listings/${lang}/${type}?uploadType=media`,
          {
            method: 'POST',
            token,
            contentType: imageContentType(file),
            body: fs.readFileSync(file),
          }
        );
      }
      console.log(`Uploaded ${group.files.length} image(s) for ${group.language}/${group.imageType}`);
    }
  }

  console.log(`Committing edit ${editId}...`);
  await apiRequest(`${API_BASE}/applications/${opts.packageName}/edits/${editId}:commit`, {
    method: 'POST',
    token,
    body: JSON.stringify({}),
  });
  console.log(`SUCCESS: Committed changes for ${opts.packageName} to Google Play Console.`);
}

main().catch(err => {
  console.error(`\nERROR: ${err.message}`);
  if (/403|permission/i.test(err.message)) {
    console.error('Hint: Verify the service account has account-wide "Release apps" and "Manage store presence" in Play Console.');
  } else if (/404|not found/i.test(err.message)) {
    console.error('Hint: Verify the app exists in Play Console and has completed its initial manual setup.');
  }
  process.exit(1);
});
