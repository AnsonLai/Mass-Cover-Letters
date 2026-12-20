# Application Station WordCraft build

The secondary V2 trial uses WordCraft v0.21.0, source commit `261c6192c03d90fe6de6ca2ccd4beae37f865159`, with `compact-startup.patch` applied.

Application Station modifications skip the startup screen, collapse the ribbon by default (while adding a tab-strip toggle button, single-click-to-open tab behavior, and context-menu item), hide rulers and the Discord link, show QU initials, skip the notice about downloading fonts, keep editor settings out of browser storage, and add embed-only document load, snapshot, revision state, and save acknowledgement APIs. They also fix the font list, which stays on "Loading fonts…" in the stock web version ([issue 9157](https://github.com/storytold/wordcraft/issues/9157)). The patch is available here for review and rebuilding. The compiled bundle is distributed under `vendor/wordcraft/`, including upstream license, attribution, and font notices.

Rebuild on Windows with `scripts/build-wordcraft.ps1`. It optimises for size because GitHub refuses files over 100 MB, which the stock release exceeds. Serve the bundle from the same origin as the application, retaining the generated relative asset paths and hashed filenames. The stock release downloaded by `scripts/fetch-wordcraft.ps1` does not provide the save bridge required by V2.
