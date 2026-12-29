# DocScan Local

100% browser-local, zero-upload document & Chinese ID card scanner with in-browser ONNX AI edge detection, sub-pixel perspective rectification, shadow & glare equalization, and multi-page PDF export.

## Features

- **Hybrid AI + Sub-Pixel Edge Detection**
  - Locally vendored **DocAligner LCNet100** (`vendor/ai/docaligner-lcnet100.onnx`, 4.5 MB) running offline via **ONNX Runtime Web (WASM)** with aspect-ratio-preserving square letterbox padding.
  - Stage-2 sub-pixel geometric refiner snaps onto either **printed certificate frames** (`Frame` mode, symmetric A4 margins, out-of-frame corner reconstruction) or **plain paper edges** (`Paper` mode).
  - Automatic fallback to the fast classical Otsu + RANSAC detector, plus an `AI` / `Classic` toggle.
- **Shadow & Glare Equalizer (`Auto` Enhance)**
  - Unrestricted tile illumination map (`lum 24..254`) with neighbor diffusion to handle both deep phone/hand shadows and blown-out lamp/window glare.
  - Up to `4.8×` Retinex shadow rescue with shadow-adaptive denoising, glare ink recovery for washed-out text, two-tone local white balance, and noise-gated edge-aware sharpening.
  - Presets: `Auto`, `Color`, `Raw`, `Gray`, `B&W`.
- **2-Side Chinese ID Card Combiner (`ID Card (2-Side)`)**
  - Combine Front (`人像面`) and Back (`国徽面`) onto one printable sheet: **A4 1:1 Scale (`85.6 × 54.0 mm`, ISO/IEC 7810 ID-1)**, **Compact**, or **Side-by-Side**.
  - `3.18 mm` rounded-corner clipping, optional hairline border, optional tiled security watermark, per-side 90° rotate, swap, and individual draggable corner fine-tuning with zoom loupe.
- **Exports & Queue**
  - Multi-page queue, drag & drop, `Cmd/Ctrl + V` clipboard paste, `150` / `300 DPI` export, zero-dependency **JPG / PNG / multi-page PDF**.
  - Responsive mobile UI for scanning directly from a phone on the same Wi-Fi network.

## Quick Start

```bash
./start.sh
```

Prints both URLs on startup:
- Local Mac: `http://127.0.0.1:8765/`
- Mobile (same Wi-Fi): `http://<LAN-IP>:8765/`

No Node.js, npm, pip install, or build step required — only Python 3 stdlib to serve static files.

## Files

| File | Purpose |
| --- | --- |
| `index.html` | App layout & mode tabs (`Document` / `ID Card (2-Side)`) |
| `style.css` | Responsive desktop & mobile studio styling |
| `ai-detector.js` | ONNX Runtime Web loader & letterboxed DocAligner inference |
| `scanner.js` | Classic CV fallback, sub-pixel refiner, bicubic warp, out-of-frame corner fill, `Auto` shadow/glare equalizer, ID card composer |
| `pdf.js` | Zero-dependency JPEG-to-PDF 1.4 multi-page generator |
| `app.js` | Interactive 4-corner handles, loupe, queue, live controls, exports |
| `vendor/ai/` | Offline `onnxruntime-web` (1.20.1 SIMD WASM) + `docaligner-lcnet100.onnx` |
| `start.sh` | One-command LAN HTTP server launcher |

## Credits

- Corner detection model: [DocsaidLab/DocAligner](https://github.com/DocsaidLab/DocAligner) (`docaligner-lcnet100.onnx` mirror via Hugging Face `kittypdf/DocAligner-ONNX`).
- Browser inference runtime: [ONNX Runtime Web](https://onnxruntime.ai/).
