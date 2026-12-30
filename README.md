<h1 align="center">Mixamo Downloader</h1>

<p align="center">
  Batch download FBX animations, preview them with GIFs, and keep a separate library for each rig.
</p>

<p align="center">
  <strong><a href="https://github.com/UnderFusion/mixamo-downloader/releases/download/v1.2.1/Mixamo-Downloader-Setup-1.2.1.exe">Download for Windows x64 · v1.2.1</a></strong>
  &nbsp; · &nbsp; <a href="https://github.com/UnderFusion/mixamo-downloader/releases/latest">Latest release</a>
  &nbsp; · &nbsp; <a href="#run-from-source">Run from source</a>
</p>

![Mixamo Downloader with the Mixamo sign-in page on the left and character, rig and download controls on the right](docs/screenshot.png)

[Quick start](#quick-start) · [Library layout](#library-layout) · [Troubleshooting](#troubleshooting) · [Command line](#command-line) · [Development](docs/maintenance.md)

## Quick start

Run the Windows installer and launch **Mixamo Downloader**. It includes everything you need to run the app. You’ll need a Mixamo account to download animations.

> [!NOTE]
> The v1.2.1 installer is unsigned. Windows may show an unknown publisher warning. The [release notes](https://github.com/UnderFusion/mixamo-downloader/releases/tag/v1.2.1) include a SHA-256 checksum for the installer.

1. **Sign in** to Mixamo in the left panel. Choose your character and open an animation. Check the detected **Character ID** or leave it blank to use your primary character.
2. **Match the rig.** Set **Rig type** to the character’s bone count. Choose 65, 49, 41, 25 or a custom value. This setting organizes files. To change the skeleton, switch characters in Mixamo.
3. **Choose an output folder** and click **Download all animations**. Keep the same character selected throughout the batch. The app saves FBX 7.0 files at 30 FPS without skin, plus available GIF previews.

> [!TIP]
> Moving from a source build or an older version? Back up the collection and select its original root folder. The app remembers your folder, but the rig starts at 65 each time. Use separate folders for different characters with the same bone count.

| What you want to do | How to do it |
| --- | --- |
| Resume a batch | Click **Stop** to save progress. Start again with the same character, rig and folder. The app skips existing nonempty FBX files. |
| Find newly added animations | Click **Refresh animation list**, then start an FBX batch. That batch will bypass the 24-hour catalog cache. |
| Fill gaps in the previews | Sign in and choose **Download / Fix GIFs**. It uses the cached catalog to fill missing standalone previews and refresh pack previews without exporting FBX files. |
| Update the app | Open **About & updates**. Installed Windows builds also check at startup. Choose **Download update**, then **Restart and install** when your batch finishes. |

Source builds check for updates on request and link to GitHub. Closing the app does not install an update. You can continue downloading animations if GitHub is unavailable.

## Library layout

The default collection is `Animations` in the project for source runs, or `Animations` in Documents for installed builds. The catalog cache (`animations-cache.json`) and log (`download.log`) live in the project for source runs and Electron’s user-data directory for installed builds.

```text
Animations/
  rig_65/Animations/Walking.fbx
  rig_65/_Packs/Example Pack/Turn.fbx
  rig_25/Animations/Walking.fbx
  _GIF/Walking.gif
  _GIF/_Packs/Example Pack/Turn.gif
  animation-library-65.json
  animation-library-25.json
  LIBRARY_README.md
```

Each index contains a `summary` and an `animations` array. Resolve `fbx_file` and `gif_file` relative to the index folder. Previews are shared between rigs. Pack entries have separate IDs, with `standalone_duplicate` pointing to the matching standalone entry when known. Distinct motions with the same filename receive a suffix.

<details>
<summary><strong>How older collections are handled</strong></summary>

Legacy `Animations/` and `_Packs/` folders in the collection are treated as the 25-bone rig. Mixed directories and nested collections stay in place. The original `animation-library.json` stays as a backup. Only recognized loose FBX names are moved into the selected rig. Conflicting files remain in place.

</details>

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Sign-in expired or HTTP 401/403 | Reload Mixamo, sign in and restart the batch. |
| Repeated export 404s | Open a motion on your own character, verify the ID and retry. |
| Damaged index | Keep a copy and restore a valid backup. For a rebuild, move the damaged file aside and use the generation tool. |
| Missing previews | Refresh the catalog through an FBX run, then use the GIF repair action. Some pack motions only have a pack preview. |
| Unexpectedly skipped FBX | The app checks file size without inspecting the FBX contents. Move a damaged file aside and resume to download it again. |
| Installer or update unavailable | Check that the release includes the matching installer and `latest.yml`. |

If the problem persists, [open an issue](https://github.com/UnderFusion/mixamo-downloader/issues/new) with your app version, operating system and steps to reproduce it. Remove account details, tokens and personal paths from any logs or screenshots.

## Run from source

Install Node.js 22.12 or newer with npm. Run these commands in the project folder, or use `install.bat` followed by `start.bat` on Windows.

```sh
npm ci
npm start
```

The first launch may download Electron. After switching versions, repeat `npm ci` or run `install.bat` again. See the [development guide](docs/maintenance.md) for testing and packaging.

## Command line

These tools run from the source checkout. They use its catalog cache. Avoid running multiple jobs against the same collection at once. Run a script with `--help` for options.

```sh
node scripts/download.mjs --output Animations --rig 65 --refresh
node scripts/download-gifs.mjs --output Animations --rig 65
node scripts/generate-library.mjs --output Animations --rig 65
node scripts/reorganize.mjs --output Animations --rig 65
node scripts/reorganize.mjs --output Animations --rig 65 --move
```

- **FBX** uses `MIXAMO_TOKEN` and optionally `MIXAMO_CHARACTER`. A terminal prompt is available, but its input is visible. Avoid passing credentials as command arguments. Ctrl+C requests a clean stop.
- **GIF repair** and **index generation** use the cached catalog. Set both variables for authenticated product lookups. Index generation works offline without credentials and writes JSON, CSV and the collection guide. The GIF tool needs network access to download new previews.
- **Reorganize** shows a dry run by default. Review the proposed moves, then add `--move` to apply them. Unknown filenames stay untouched.

The output directory defaults to `Animations`. The `--rig` option accepts a whole number from 1 to 999 and defaults to 65. The GIF and index tools also accept the output folder as their first positional argument.

## Account and license

Your Mixamo sign-in can persist on this device. Keep your account tokens private. This independent project is unaffiliated with Adobe. The [MIT license](LICENSE) covers the app code. Only download assets you have permission to use.
