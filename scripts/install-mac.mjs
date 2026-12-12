#!/usr/bin/env node
/**
 * Package the desktop app (shown as Tutti; formerly SwarmIDE) into a standalone macOS .app bundle and install it to /Applications/Tutti.app.
 * Reuses the already-installed Electron.app (preserving framework symlinks via ditto), renames the
 * main binary and all 4 Chromium Helper bundles + Info.plists, embeds both the compiled desktop app
 * and the compiled headless kernel (plus its one native dependency, node-pty, for the built-in terminal), builds the .icns, ad-hoc signs, and installs.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP_NAME = 'Tutti';
/** Bundle installed before the rename; removed after a successful install so only one copy remains. */
const LEGACY_APP_NAME = 'SwarmIDE';
const BUNDLE_ID = 'com.swarmide.desktop';
const VERSION = JSON.parse(fs.readFileSync(path.join(REPO, 'apps/desktop/package.json'), 'utf8')).version ?? '0.1.0';

const destIdx = process.argv.indexOf('--dest');
if (destIdx >= 0 && (!process.argv[destIdx + 1] || process.argv[destIdx + 1].startsWith('--'))) {
  throw new Error('--dest requires a destination path');
}
const DEST_APP = destIdx >= 0 && process.argv[destIdx + 1] ? path.resolve(process.argv[destIdx + 1]) : `/Applications/${APP_NAME}.app`;

const ELECTRON_APP = path.join(REPO, 'node_modules/electron/dist/Electron.app');
const DESKTOP_DIST = path.join(REPO, 'apps/desktop/dist');
const KERNEL_DIST = path.join(REPO, 'packages/kernel/dist');
const ICON_SVG = path.join(REPO, 'apps/desktop/assets/icon.svg');
/** Runtime npm dependencies bundled into `Resources/kernel/node_modules/` (verified by `dist-imports.test.ts`). */
const KERNEL_BUNDLED_DEPS = ['node-pty', 'zod'];

function sanitizedEnv(base = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(base)) {
    if (/^GIT_CONFIG_(?:COUNT|PARAMETERS|KEY_\d+|VALUE_\d+)$/.test(k)) continue;
    out[k] = v;
  }
  return out;
}

function run(cmd, args, opts = {}) {
  execFileSync(cmd, args, { stdio: 'inherit', env: sanitizedEnv(), ...opts });
}

function cleanSourceCommit() {
  const git = (...args) => execFileSync('git', ['-C', REPO, ...args], { encoding: 'utf8', env: sanitizedEnv() }).trim();
  if (git('status', '--porcelain', '--untracked-files=all')) {
    throw new Error('Install requires a clean worktree. Commit the intended source before packaging.');
  }
  return git('rev-parse', 'HEAD');
}

function plistSet(plistPath, key, value) {
  try {
    execFileSync('/usr/libexec/PlistBuddy', ['-c', `Set :${key} ${value}`, plistPath], { stdio: 'pipe' });
  } catch {
    execFileSync('/usr/libexec/PlistBuddy', ['-c', `Add :${key} string ${value}`, plistPath], { stdio: 'pipe' });
  }
}

/**
 * 1024px PNG of the icon with a transparent background. AppKit (via a small Swift script) keeps the
 * alpha channel; qlmanage is only a fallback because its thumbnails are opaque (white box in the Dock).
 */
function renderIconPng(tmpIconDir) {
  const out = path.join(tmpIconDir, 'icon-1024.png');
  try {
    execFileSync('/usr/bin/swift', [path.join(REPO, 'scripts/render-icon.swift'), ICON_SVG, out, '1024'], { stdio: 'pipe' });
    if (fs.existsSync(out)) return out;
  } catch (err) {
    console.warn(`[install:mac] AppKit icon render failed, falling back to qlmanage (${err instanceof Error ? err.message : String(err)})`);
  }
  execFileSync('/usr/bin/qlmanage', ['-t', '-s', '1024', '-o', tmpIconDir, ICON_SVG], { stdio: 'pipe' });
  const fallback = path.join(tmpIconDir, `${path.basename(ICON_SVG)}.png`);
  return fs.existsSync(fallback) ? fallback : null;
}

/**
 * Copies node-pty (the built-in terminal's PTY) next to the compiled kernel so `require('node-pty')` resolves from
 * Resources/kernel at runtime. node-pty ships N-API prebuilds per platform/arch, which load in any Electron without a
 * rebuild, so only the prebuild matching the bundled Electron's architecture is verified and kept. Its spawn-helper
 * must be executable: npm skips node-pty's postinstall chmod when install scripts are blocked.
 */
function bundleNodePty(kernelDir) {
  const src = path.join(REPO, 'node_modules/node-pty');
  if (!fs.existsSync(path.join(src, 'package.json'))) throw new Error('Missing node_modules/node-pty. Run npm install first.');
  const electronBin = path.join(ELECTRON_APP, 'Contents/MacOS/Electron');
  const arch =
    execFileSync('/usr/bin/lipo', ['-archs', electronBin], { encoding: 'utf8' }).trim().split(/\s+/)[0] === 'arm64' ? 'arm64' : 'x64';
  const prebuild = path.join(src, 'prebuilds', `darwin-${arch}`);
  for (const f of ['pty.node', 'spawn-helper']) {
    if (!fs.existsSync(path.join(prebuild, f))) {
      throw new Error(
        `node-pty has no ${f} prebuild for darwin-${arch}. This packager only bundles node-pty prebuilds (prebuilds/darwin-<arch>/); use a node-pty release that ships one.`,
      );
    }
  }
  const dest = path.join(kernelDir, 'node_modules/node-pty');
  fs.mkdirSync(dest, { recursive: true });
  fs.copyFileSync(path.join(src, 'package.json'), path.join(dest, 'package.json'));
  fs.copyFileSync(path.join(src, 'LICENSE'), path.join(dest, 'LICENSE'));
  fs.cpSync(path.join(src, 'lib'), path.join(dest, 'lib'), { recursive: true, filter: (p) => !/\.(map|d\.ts)$|\.test\.js$/.test(p) });
  fs.cpSync(prebuild, path.join(dest, 'prebuilds', `darwin-${arch}`), { recursive: true });
  fs.chmodSync(path.join(dest, 'prebuilds', `darwin-${arch}`, 'spawn-helper'), 0o755);
}

/**
 * Copies zod v4 (zero-dependency runtime schema validator) into Resources/kernel/node_modules/zod
 * so `import { z } from 'zod'` resolves inside the packaged Electron utilityProcess.
 */
function bundleZod(kernelDir) {
  const src = path.join(REPO, 'node_modules/zod');
  const pkgPath = path.join(src, 'package.json');
  if (!fs.existsSync(pkgPath)) throw new Error('Missing node_modules/zod. Run npm install first.');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  if (pkg.dependencies && Object.keys(pkg.dependencies).length > 0) {
    throw new Error(`Unexpected runtime dependencies in zod: ${Object.keys(pkg.dependencies).join(', ')}`);
  }
  const dest = path.join(kernelDir, 'node_modules/zod');
  fs.mkdirSync(dest, { recursive: true });
  for (const file of ['package.json', 'LICENSE', 'index.js', 'index.cjs']) {
    const srcFile = path.join(src, file);
    if (fs.existsSync(srcFile)) fs.copyFileSync(srcFile, path.join(dest, file));
  }
  fs.cpSync(path.join(src, 'v4'), path.join(dest, 'v4'), {
    recursive: true,
    filter: (p) => !/\.(?:d\.ts|d\.cts|d\.mts|map)$/.test(p),
  });
}

function bundleKernelDeps(kernelDir) {
  for (const dep of KERNEL_BUNDLED_DEPS) {
    if (dep === 'node-pty') bundleNodePty(kernelDir);
    else if (dep === 'zod') bundleZod(kernelDir);
    else throw new Error(`No bundler registered for kernel dependency: ${dep}`);
  }
}

/** Loads the bundled kernel deps inside the packaged Electron runtime (node mode) and verifies node-pty + zod. */
function smokeTestNodePty(stagedApp, stageDir) {
  const kernelPty = path.join(stagedApp, 'Contents/Resources/kernel/node_modules/node-pty');
  const kernelZod = path.join(stagedApp, 'Contents/Resources/kernel/node_modules/zod/index.js');
  const script = path.join(stageDir, 'node-pty-smoke.mjs');
  fs.writeFileSync(
    script,
    `
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const require = createRequire(import.meta.url);
const { z } = await import(pathToFileURL(${JSON.stringify(kernelZod)}).href);
if (z.object({ ok: z.boolean() }).parse({ ok: true }).ok !== true) process.exit(3);
const pty = require(${JSON.stringify(kernelPty)});
const p = pty.spawn('/bin/sh', ['-c', 'echo pty-$((1+2))'], { name: 'xterm-256color', cols: 80, rows: 24, cwd: '/tmp', env: process.env });
let out = '';
p.onData((d) => { out += d; });
p.onExit(({ exitCode }) => { process.exit(exitCode === 0 && out.includes('pty-3') ? 0 : 1); });
setTimeout(() => process.exit(2), 8000);
`,
  );
  execFileSync(path.join(stagedApp, `Contents/MacOS/${APP_NAME}`), [script], {
    stdio: 'pipe',
    timeout: 20_000,
    env: { ...sanitizedEnv(), ELECTRON_RUN_AS_NODE: '1' },
  });
}

function buildIcns(stageDir) {
  if (!fs.existsSync(ICON_SVG)) return null;
  const tmpIconDir = path.join(stageDir, '_icon');
  const iconsetDir = path.join(tmpIconDir, `${APP_NAME}.iconset`);
  fs.mkdirSync(iconsetDir, { recursive: true });
  try {
    const renderedPng = renderIconPng(tmpIconDir);
    if (!renderedPng) return null;
    const sizes = [
      [16, 'icon_16x16.png'],
      [32, 'icon_16x16@2x.png'],
      [32, 'icon_32x32.png'],
      [64, 'icon_32x32@2x.png'],
      [128, 'icon_128x128.png'],
      [256, 'icon_128x128@2x.png'],
      [256, 'icon_256x256.png'],
      [512, 'icon_256x256@2x.png'],
      [512, 'icon_512x512.png'],
      [1024, 'icon_512x512@2x.png'],
    ];
    for (const [px, filename] of sizes) {
      execFileSync('/usr/bin/sips', ['-z', String(px), String(px), renderedPng, '--out', path.join(iconsetDir, filename)], {
        stdio: 'pipe',
      });
    }
    const icnsPath = path.join(tmpIconDir, `${APP_NAME}.icns`);
    execFileSync('/usr/bin/iconutil', ['-c', 'icns', iconsetDir, '-o', icnsPath], { stdio: 'pipe' });
    return fs.existsSync(icnsPath) ? icnsPath : null;
  } catch (err) {
    console.warn(`[install:mac] icon generation skipped (${err instanceof Error ? err.message : String(err)})`);
    return null;
  }
}

const sourceCommit = cleanSourceCommit();
if (!fs.existsSync(ELECTRON_APP)) {
  throw new Error('Missing Electron.app. Run node node_modules/electron/install.js first.');
}
const VERIFY_STAMP_TTL_MS = 15 * 60 * 1000;
const forceVerify = process.argv.includes('--force-verify');
function hasRecentVerifyStamp(commit) {
  if (forceVerify) return false;
  try {
    const gitDir = execFileSync('git', ['-C', REPO, 'rev-parse', '--git-dir'], { encoding: 'utf8', env: sanitizedEnv() }).trim();
    const stampPath = path.resolve(REPO, gitDir, 'swarmide-last-verify.json');
    const parsed = JSON.parse(fs.readFileSync(stampPath, 'utf8'));
    if (parsed?.commit !== commit || typeof parsed?.verifiedAt !== 'number') return false;
    if (Date.now() - parsed.verifiedAt > VERIFY_STAMP_TTL_MS) return false;
    return fs.existsSync(path.join(DESKTOP_DIST, 'main/index.js')) && fs.existsSync(path.join(KERNEL_DIST, 'entry-electron.js'));
  } catch {
    return false;
  }
}
if (hasRecentVerifyStamp(sourceCommit)) {
  console.log(`[install:mac] reusing recent verified build for commit ${sourceCommit}`);
} else {
  console.log(`[install:mac] verifying commit ${sourceCommit}`);
  run(process.execPath, [path.join(REPO, 'scripts/verify-workspace.mjs')], { cwd: REPO });
}
if (cleanSourceCommit() !== sourceCommit) {
  throw new Error('HEAD changed during verification. Restart packaging from the intended commit.');
}
for (const [label, p] of [
  ['desktop dist', path.join(DESKTOP_DIST, 'main/index.js')],
  ['kernel dist', path.join(KERNEL_DIST, 'entry-electron.js')],
]) {
  if (!fs.existsSync(p)) {
    console.error(`[install:mac] missing ${label}: ${p}`);
    process.exit(1);
  }
}

const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-mac-pkg-'));
const stagedApp = path.join(stageDir, `${APP_NAME}.app`);

try {
  console.log(`[install:mac] cloning Electron.app -> ${stagedApp}`);
  run('/usr/bin/ditto', [ELECTRON_APP, stagedApp]);

  const contents = path.join(stagedApp, 'Contents');
  plistSet(path.join(contents, 'Info.plist'), 'SwarmIDESourceCommit', sourceCommit);
  const resources = path.join(contents, 'Resources');
  const frameworks = path.join(contents, 'Frameworks');

  // 1. Remove default_app.asar and embed desktop app + headless kernel
  fs.rmSync(path.join(resources, 'default_app.asar'), { force: true });

  const appDir = path.join(resources, 'app');
  fs.mkdirSync(appDir, { recursive: true });
  run('/usr/bin/ditto', [DESKTOP_DIST, path.join(appDir, 'dist')]);
  fs.writeFileSync(
    path.join(appDir, 'package.json'),
    JSON.stringify(
      {
        name: 'swarmide',
        productName: APP_NAME,
        version: VERSION,
        private: true,
        type: 'module',
        main: 'dist/main/index.js',
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );

  const kernelDir = path.join(resources, 'kernel');
  fs.mkdirSync(kernelDir, { recursive: true });
  run('/usr/bin/ditto', [KERNEL_DIST, kernelDir]);
  fs.writeFileSync(
    path.join(kernelDir, 'package.json'),
    JSON.stringify({ name: '@swarmide/kernel-bundled', private: true, type: 'module' }, null, 2) + '\n',
    'utf8',
  );
  bundleKernelDeps(kernelDir);
  for (const binRel of ['entry-stdio.js', 'packages/kernel/src/entry-stdio.js', 'packages/kernel/src/mcp/shim.js']) {
    const bp = path.join(kernelDir, binRel);
    if (fs.existsSync(bp)) fs.chmodSync(bp, 0o755);
  }

  // 2. Icon
  const icnsPath = buildIcns(stageDir);
  if (icnsPath) {
    fs.rmSync(path.join(resources, 'electron.icns'), { force: true });
    fs.copyFileSync(icnsPath, path.join(resources, `${APP_NAME}.icns`));
  }

  // 3. Rename main executable & update main Info.plist
  fs.renameSync(path.join(contents, 'MacOS/Electron'), path.join(contents, `MacOS/${APP_NAME}`));
  const mainPlist = path.join(contents, 'Info.plist');
  plistSet(mainPlist, 'CFBundleName', APP_NAME);
  plistSet(mainPlist, 'CFBundleDisplayName', APP_NAME);
  plistSet(mainPlist, 'CFBundleExecutable', APP_NAME);
  plistSet(mainPlist, 'CFBundleIdentifier', BUNDLE_ID);
  plistSet(mainPlist, 'CFBundleShortVersionString', VERSION);
  plistSet(mainPlist, 'CFBundleVersion', VERSION);
  if (icnsPath) {
    plistSet(mainPlist, 'CFBundleIconFile', `${APP_NAME}.icns`);
  }

  // 4. Rename all 4 Chromium Helper bundles & their Info.plists to match CFBundleName
  const helpers = [
    ['Electron Helper', `${APP_NAME} Helper`, `${BUNDLE_ID}.helper`],
    ['Electron Helper (GPU)', `${APP_NAME} Helper (GPU)`, `${BUNDLE_ID}.helper.GPU`],
    ['Electron Helper (Plugin)', `${APP_NAME} Helper (Plugin)`, `${BUNDLE_ID}.helper.Plugin`],
    ['Electron Helper (Renderer)', `${APP_NAME} Helper (Renderer)`, `${BUNDLE_ID}.helper.Renderer`],
  ];
  for (const [oldName, newName, helperBundleId] of helpers) {
    const oldHelperApp = path.join(frameworks, `${oldName}.app`);
    const newHelperApp = path.join(frameworks, `${newName}.app`);
    if (!fs.existsSync(oldHelperApp)) continue;
    fs.renameSync(oldHelperApp, newHelperApp);
    const oldExec = path.join(newHelperApp, 'Contents/MacOS', oldName);
    const newExec = path.join(newHelperApp, 'Contents/MacOS', newName);
    if (fs.existsSync(oldExec)) fs.renameSync(oldExec, newExec);
    const helperPlist = path.join(newHelperApp, 'Contents/Info.plist');
    plistSet(helperPlist, 'CFBundleName', newName);
    plistSet(helperPlist, 'CFBundleDisplayName', newName);
    plistSet(helperPlist, 'CFBundleExecutable', newName);
    plistSet(helperPlist, 'CFBundleIdentifier', helperBundleId);
  }

  // 5. Clear extended attributes & ad-hoc codesign deeply so macOS runs cleanly
  console.log('[install:mac] ad-hoc signing bundle...');
  try {
    execFileSync('/usr/bin/xattr', ['-cr', stagedApp], { stdio: 'pipe' });
  } catch {
    // ignore if no xattrs
  }
  run('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', stagedApp]);
  run('/usr/bin/codesign', ['--verify', '--deep', '--strict', stagedApp]);
  console.log('[install:mac] smoke-testing bundled node-pty in the packaged Electron runtime...');
  smokeTestNodePty(stagedApp, stageDir);

  // Copy to a sibling before replacing the destination so a partial copy cannot become the installed app.
  fs.mkdirSync(path.dirname(DEST_APP), { recursive: true });
  const publishDir = fs.mkdtempSync(path.join(path.dirname(DEST_APP), '.swarmide-publish-'));
  const readyApp = path.join(publishDir, APP_NAME + '.app');
  const backupApp = path.join(publishDir, 'previous.app');
  let keepBackup = false;
  try {
    run('/usr/bin/ditto', [stagedApp, readyApp]);
    if (cleanSourceCommit() !== sourceCommit) {
      throw new Error('HEAD changed during packaging. Restart packaging from the intended commit.');
    }
    console.log(`[install:mac] installing ${sourceCommit} -> ${DEST_APP}`);
    if (fs.existsSync(DEST_APP)) fs.renameSync(DEST_APP, backupApp);
    fs.renameSync(readyApp, DEST_APP);
  } catch (err) {
    if (fs.existsSync(backupApp)) {
      try {
        fs.renameSync(backupApp, DEST_APP);
      } catch (rollbackError) {
        keepBackup = true;
        throw new AggregateError([err, rollbackError], `Original app retained at ${backupApp}`);
      }
    }
    throw err;
  } finally {
    if (!keepBackup) fs.rmSync(publishDir, { recursive: true, force: true });
  }

  // 7. Refresh macOS LaunchServices registration so Spotlight / Finder see the app immediately
  const lsregister = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
  if (destIdx < 0 && fs.existsSync(lsregister)) {
    try {
      execFileSync(lsregister, ['-f', DEST_APP], { stdio: 'pipe' });
    } catch {
      // non-fatal
    }
  }

  // 8. Retire the pre-rename bundle (same bundle id). Its data folder is untouched: the app pins userData to it.
  const legacyApp = `/Applications/${LEGACY_APP_NAME}.app`;
  if (destIdx < 0 && legacyApp !== DEST_APP && fs.existsSync(legacyApp)) {
    let legacyRunning = false;
    try {
      execFileSync('/usr/bin/pgrep', ['-f', `${legacyApp}/Contents/MacOS/`], { stdio: 'pipe' });
      legacyRunning = true;
    } catch {
      // pgrep exits 1 when nothing matches
    }
    if (legacyRunning) {
      console.warn(`[install:mac] ${legacyApp} is still running; quit it and delete it by hand (your data is kept).`);
    } else {
      if (fs.existsSync(lsregister)) {
        try {
          execFileSync(lsregister, ['-u', legacyApp], { stdio: 'pipe' });
        } catch {
          // non-fatal
        }
      }
      fs.rmSync(legacyApp, { recursive: true, force: true });
      console.log(`[install:mac] removed old bundle ${legacyApp}`);
    }
  }

  console.log(`[install:mac] installed successfully: ${DEST_APP}`);
} finally {
  fs.rmSync(stageDir, { recursive: true, force: true });
}
