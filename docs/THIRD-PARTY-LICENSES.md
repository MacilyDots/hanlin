# Third-party licenses and dependency boundary

## Bundled runtime code

The distributable `hanlin_service` runtime contains project code only. It uses the Python standard library and SQLite built into the interpreter. It bundles no pip package, JavaScript package, model SDK, provider credential, or model weights.

## External development/reference components

- **Wangchao 0.5.2-d061**: external read-only reference/isolated integration target; not redistributed here.
- **SessionDex 0.6.0**, revision `bb14b53260691e16b27ca964672be0996629d85b`, MIT, Copyright (c) 2026 windviki: architecture/benchmark reference only; no SessionDex code is bundled or required at runtime. Reference: https://github.com/windviki/sessiondex/tree/bb14b53260691e16b27ca964672be0996629d85b

The desktop and Python subpackages are distributed under the repository's MIT license. Neither subpackage bundles a network-installed third-party runtime dependency.
