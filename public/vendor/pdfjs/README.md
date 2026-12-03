# Vendored PDF.js

The PDF viewer loads these files in the browser. They are copied unmodified
from the npm package `pdfjs-dist@6.5.438` (Mozilla, Apache-2.0; see `LICENSE`
and `wasm/LICENSE_*`), whose tarball matched the registry's integrity hash
`sha512-vg8Pw1x+AFKy4AMDvhuWl5cOYV8d698UoEANoFFhc79hqXDnZQqnOXoxw3HG907WHOg1JYOvLhP756boddFxpA==`.

| File | From the package | SHA-256 |
| --- | --- | --- |
| `pdf.min.mjs` | `build/pdf.min.mjs` | `3a88402882cfa3e7e72c2c9b5149f52f0f88baf1c5b62aa11a41abdbc2072440` |
| `pdf.worker.min.mjs` | `build/pdf.worker.min.mjs` | `1e64c8240e54735ec5913b37acd5134747799cb8c6bb3777c70adbc01232d2aa` |
| `wasm/openjpeg.wasm` | `wasm/openjpeg.wasm` (JPEG 2000 images) | `7ea4b2b04613370ad4e9c1162da750cc88b4b176eac0d0c164b3caff23fc0a46` |
| `wasm/jbig2.wasm` | `wasm/jbig2.wasm` (JBIG2 images) | `466f45c2a61a698152fb5400c27e56ff2ceb73dcb71fde3fc366a502308eaab0` |
| `wasm/qcms_bg.wasm` | `wasm/qcms_bg.wasm` (ICC colour profiles) | `663d86126d5f5fcb1c61490f94353e2a8375660b8c5498ab3ebab5a34b08800e` |

PDF.js is not an npm dependency, so Dependabot does not watch it. Check
https://github.com/mozilla/pdf.js/security/advisories when updating. To update:

```sh
dir=$(mktemp -d) && cd "$dir"
npm pack pdfjs-dist@<version>
npm view pdfjs-dist@<version> dist.integrity      # compare with the next line
echo "sha512-$(openssl dgst -sha512 -binary pdfjs-dist-<version>.tgz | base64 -w0)"
tar -xzf pdfjs-dist-<version>.tgz
# Copy the files in the table above (and LICENSE, wasm/LICENSE_*) over these,
# then update the version, hashes, and integrity in this file.
```
