# Third-party notices

Akasha is distributed under the MIT license. Runtime dependencies retain their own licenses and notices.

The package bundles compiled/runtime portions of its declared npm dependencies, including Sourcegraph SCIP tooling and TypeScript, plus the Three.js runtime used by the local Mosaic. See `dist/akasha-sbom.cdx.json` in a built package for exact versions and licenses. The example under `examples/akasha-v1-demo/` is an original synthetic fixture; no external repository checkout is included.

Akasha does not redistribute the TypeORM, pytest, Lemmy, or other repositories used for development verification.

The Python runtime assets include unmodified pure-Python Tomli 2.2.1 by Taneli
Hukkinen (MIT), used only when Python's standard-library `tomllib` is unavailable.
Source and pin: `scripts/_akasha_vendor/tomli/PIN.json`; packaged license:
`dist/core4/_akasha_vendor/tomli/LICENSE`. The pinned wheel SHA-256 is
`CB55C73C5F4408779D0CF3EEF9F762B9C9F147A77DE7B258BEF0A5628ADC85CC`.
This fallback preserves the Python >=3.10 floor; it does not execute Cargo or
repository code to parse manifests. Upstream: https://github.com/hukkin/tomli.

## Three.js 0.134.0

The local Mosaic bundles `three.min.js` and `OrbitControls.js` from Three.js
0.134.0 (https://github.com/mrdoob/three.js). Both files are distributed under
the following MIT license:

The MIT License

Copyright © 2010-2021 three.js authors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.

## tree-sitter (web-tree-sitter 0.25.10) and tree-sitter-rust 0.24.0

The Rust syntax pass parses `.rs` files with tree-sitter. `dist/tree-sitter.wasm` is the
web-tree-sitter 0.25.10 runtime (https://github.com/tree-sitter/tree-sitter, MIT; the
JavaScript binding is bundled into the scan scripts). `dist/tree-sitter-rust.wasm` is the
unmodified prebuilt grammar from the tree-sitter-rust 0.24.0 npm package
(https://github.com/tree-sitter/tree-sitter-rust, MIT), vendored at
`vendor/tree-sitter/tree-sitter-rust.wasm` (SHA-256
`f65f354215611fd94ad34134b3427eb3d58cbb745df7b6509ba722184db73d57`) with its license in
`vendor/tree-sitter/tree-sitter-rust.LICENSE`. Both run as WebAssembly; no native build step.

## Fonts: EB Garamond, Space Mono, Yatra One, Material Symbols Outlined

The local UI serves these fonts from its own server (`dist/mosaic-v1/`); it requests nothing from Google Fonts or any
other host. They were downloaded unmodified from Google Fonts (css2 API, woff2) and are vendored in `dev/mosaic-v1/vendor/`,
with `akasha-fonts.css` pointing at the local files.

- **EB Garamond** (weights 400 to 600, variable), Copyright 2017 The EB Garamond Project Authors
  (https://github.com/octaviopardo/EBGaramond12). SIL Open Font License 1.1: `EBGaramond-OFL.txt`.
- **Space Mono** (400, 700), Copyright 2016 The Space Mono Project Authors (https://github.com/googlefonts/spacemono).
  SIL Open Font License 1.1: `SpaceMono-OFL.txt`.
- **Yatra One** (400, latin subset), Copyright 2014 The Yatra Project Authors. Display font for the UI's brand name.
  SIL Open Font License 1.1: `YatraOne-OFL.txt`.
- **Material Symbols Outlined** (variable, weight and fill axes), Google (https://github.com/google/material-design-icons).
  Apache License 2.0: `MaterialSymbols-LICENSE.txt`.

SHA-256 of the vendored files:

```
a4a59a843df684faa5d3b8396e7c814a2c948924fb9d536ea15b0ca92a3aab6f *akasha-fonts.css
7738b6004721f3d23e4e284b1055120f0ac1fd96fd01e5786b58b3042998876c *eb-garamond-0.woff2
197ed98b8524dd8664aefb5d5ef4ca515d2df1ef90d3f771e19cb0893b95cc2b *eb-garamond-1.woff2
3cd432d0dc2b756e69eea4325fd40f3515a31753445238f7fb5d349588192511 *eb-garamond-2.woff2
f6475b2f7530f248b5d3a0237d97dc2e1987665153dcb888fbeea3b0f9019b56 *eb-garamond-3.woff2
af68d0b256558e0fecffabca6696d47c78902249db6bc7e1ac9964980a610a77 *eb-garamond-4.woff2
f8d3fa06e20989a938972165406a1b731cdc7fe33ff2b0b6798c75aa63709901 *eb-garamond-5.woff2
88603384163d301aebd5bd769832a8bfe3c9004ec24178417b9817f0ad32c63b *eb-garamond-6.woff2
b59daf9add262cc52f368172ff1d0cfb30d1188c48cb7ce8e173b2c457371766 *material-symbols-outlined-13.woff2
97f6df0559c6393b851812484ae859b7c539815d5fcdab7d17234492480fa16c *space-mono-10.woff2
52edd9a8959ec3e68d618e2a4757182c0e61bfeea61679850cad8744a68cadf3 *space-mono-11.woff2
2d46bd159b53f55c41167a4f1540a074649464194fd1e416f5b4694a6c0f282c *space-mono-12.woff2
a748973d5d192a27d69862f5af5f9182d4420d3a924e7b992ae82182e9b12cd8 *space-mono-7.woff2
44ad50c760fa8f5b62da3d489edb40adebabaf97988b9b0adbbc3f0be859050a *space-mono-8.woff2
fb4a81a2d0a893e5c38c394a7e716a1cef0b24610a0af49c96f6d529bd66bf2b *space-mono-9.woff2
86e1ebd67675aec3c0420d8367a36221e97180dc5c359f7a9b2fa1512237f711 *yatra-one.woff2
0985066662eb755ed3683ae5482a81a9195b49ce3f7e165cc2388b3dbece7dd7 *EBGaramond-OFL.txt
8e4ee42b2553e1e01504e61cb0d46d148cd8c9e5eacaa3622a7df2d4f2955b9f *SpaceMono-OFL.txt
6d27c8b6204d21e76ccca378f8cab04bdcda30a2d83ebead76ad629f5204d1de *YatraOne-OFL.txt
58d1e17ffe5109a7ae296caafcadfdbe6a7d176f0bc4ab01e12a689b0499d8bd *MaterialSymbols-LICENSE.txt
```
