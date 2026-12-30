# Development and releases

## Code map

| Location | Responsibility |
| --- | --- |
| `main.js`, `src/preload.js` | Window lifecycle, session policy, character detection and the trusted IPC bridge |
| `src/app.html`, `src/app.css`, `src/scrollbars.css`, `src/renderer.js`, `src/about.js` | Desktop layout, shared scrollbar styling, sign-in state, progress and About dialog |
| `src/jobs.js`, `src/job-worker.js` | One worker per batch, cancellation and exit handling |
| `src/downloader.js`, `src/network.js` | FBX and GIF jobs, API requests, polling, retries and streamed files |
| `src/catalog.js`, `src/layout.js` | Catalog validation, paths, pack identity and migration |
| `src/storage.js`, `src/library-readme.js` | Atomic checkpoints, cache, index and generated guide |
| `src/updates.js` | Stable release checks and installation states |
| `scripts/`, `test/` | Command line entry points and offline regression tests |

## Local checks

Use Node.js 22.12 or newer. Run `npm ci`, `npm test` and `npm audit`. Tests use synthetic data in the project scratch folder. They require no account. Use `npm start` to check desktop behavior. The first run downloads the Electron binary.

Keep FBX exports sequential. Mixamo reports export status per character. Overlapping exports could associate a file with the wrong job. For performance checks, compare a fresh synthetic collection with a second run over the same files. Inspect request counts, index timestamps, the 400-line log limit and whether Stop can interrupt pending work.

When changing the dependency lock, verify the transitive version overrides against the installed builder and updater. Build an installer as well as running the Node tests. Recheck the overrides whenever the upstream packages update.

## Windows release checklist

1. Work on `dev`. Set a new stable semantic version in `package.json` and synchronize `package-lock.json` together. The About panel reads Electron’s app version. Use a matching `vX.Y.Z` release tag. Build metadata alone does not increase version precedence.
2. Run the local checks. Verify login, character detection, a short export, Stop, resume and preview repair on an authorized account in a separate collection.
3. Run `npm run pack` for an unpacked Windows x64 build or `npm run dist` for NSIS and update metadata. Both commands explicitly disable publishing. Check that the application archive excludes collections, caches, logs, test fixtures and development files.
4. Configure Windows code signing in the release environment when available. Keep signing keys outside the repository. Verify the installer signature and the expected publisher in the packaged updater configuration. Keep a consistent publisher between signed releases. Disclose unsigned builds in the README and release notes. A checksum can verify file integrity but cannot establish publisher identity.
5. Update the versioned download and release notes links in the README. Check that the installer name matches the generated file. Merge the reviewed changes into `main` and tag the merge commit.
6. With release authorization, stage the installer, its `.blockmap` and `latest.yml` together on a draft GitHub release for `UnderFusion/mixamo-downloader`. Keep the generated filenames. Check the manifest version, size and SHA-512 against the final installer. Include the installer’s SHA-256 in the release notes. Verify the uploaded files before making the release public and marking it latest.
7. Check the public download links and update feed. On a disposable Windows installation, upgrade from a previous installed build. Check the notification, download, restart guard, new version and preserved settings. A historical source-only tag cannot exercise the installer-to-installer path.

The updater checks the public latest release via GitHub’s API, ignores downgrades and uses electron-updater for Windows installer metadata and downloads. Source builds never self-install. No publishing token belongs in the application.

Further reading includes [Electron security guidance](https://www.electronjs.org/docs/latest/tutorial/security) and [electron-builder updates](https://www.electron.build/docs/features/auto-update/).
