# Standalone Runtime Notices

The Hanlin standalone review console (`assets/standalone/`) uses **zero** third-party
JavaScript/CSS runtime dependencies and requires **zero** build step:

- Pure native browser ES modules under `assets/standalone/js/`
- Pure native CSS stylesheets under `assets/standalone/css/`
- Native HTML5 Canvas 2D and standard DOM APIs (safe DOM text construction, zero raw HTML injection, zero external CDN)
- Locally bundled subsetted font under `assets/standalone/fonts/noto-serif-sc-subset.woff2`:
  derived from **Noto Serif SC** (variable weight 400–700, subset to ASCII, CJK punctuation,
  GB2312 Level 1 common simplified Chinese characters, and UI characters), licensed under the
  **SIL Open Font License, Version 1.1**.

The historical DSH plugin frontend (`client.js` at the package root) is frozen as a
read-only archive snapshot and is not loaded or served by the standalone console.
