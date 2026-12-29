/**
 * pdf.js — Zero-dependency pure-JS JPEG-to-PDF 1.4 builder.
 * Embeds each page's JPEG byte stream directly via /DCTDecode (no re-encoding).
 */
(function (global) {
  'use strict';

  function strBytes(str) {
    const out = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xff;
    return out;
  }

  function concat(parts) {
    let total = 0;
    for (const p of parts) total += p.length;
    const out = new Uint8Array(total);
    let off = 0;
    for (const p of parts) { out.set(p, off); off += p.length; }
    return out;
  }

  /**
   * Build a multi-page PDF Blob from an array of pages:
   *   [{ jpegBytes: Uint8Array, widthPx, heightPx, pageWidthPt?, pageHeightPt? }]
   */
  function buildPDF(pages) {
    const objects = []; // 1-indexed object bodies (array of Uint8Array)
    const addObj = parts => { objects.push(parts); return objects.length; };

    const catalogId = addObj([]); // placeholder 1
    const pagesId = addObj([]);   // placeholder 2
    const pageIds = [];

    for (const p of pages) {
      const ratio = p.heightPx / p.widthPx;
      let pw = p.pageWidthPt || 595.28; // A4 width in pt
      let ph = p.pageHeightPt || (pw * ratio);
      if (p.widthPx > p.heightPx && !p.pageWidthPt) {
        pw = 841.89; ph = pw * ratio;
      }

      const imgId = addObj([
        strBytes(
          `<< /Type /XObject /Subtype /Image /Width ${p.widthPx} /Height ${p.heightPx} ` +
          `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${p.jpegBytes.length} >>\nstream\n`
        ),
        p.jpegBytes,
        strBytes('\nendstream')
      ]);

      const streamStr = `q\n${pw.toFixed(2)} 0 0 ${ph.toFixed(2)} 0 0 cm\n/Im0 Do\nQ\n`;
      const contentId = addObj([
        strBytes(`<< /Length ${streamStr.length} >>\nstream\n${streamStr}endstream`)
      ]);

      const pageId = addObj([
        strBytes(
          `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${pw.toFixed(2)} ${ph.toFixed(2)}] ` +
          `/Resources << /XObject << /Im0 ${imgId} 0 R >> >> /Contents ${contentId} 0 R >>`
        )
      ]);
      pageIds.push(pageId);
    }

    objects[catalogId - 1] = [strBytes(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`)];
    objects[pagesId - 1] = [strBytes(`<< /Type /Pages /Kids [${pageIds.map(id => id + ' 0 R').join(' ')}] /Count ${pageIds.length} >>`)];

    const parts = [strBytes('%PDF-1.4\n%\xff\xff\xff\xff\n')];
    let offset = parts[0].length;
    const offsets = [0];

    for (let i = 0; i < objects.length; i++) {
      offsets.push(offset);
      const header = strBytes(`${i + 1} 0 obj\n`);
      const footer = strBytes('\nendobj\n');
      parts.push(header); offset += header.length;
      for (const seg of objects[i]) { parts.push(seg); offset += seg.length; }
      parts.push(footer); offset += footer.length;
    }

    const xrefStart = offset;
    let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (let i = 1; i <= objects.length; i++) {
      xref += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
    }
    const trailer = `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
    parts.push(strBytes(xref + trailer));

    return new Blob([concat(parts)], { type: 'application/pdf' });
  }

  function dataURLToBytes(dataUrl) {
    const b64 = dataUrl.split(',')[1];
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  global.MiniPDF = { buildPDF, dataURLToBytes };
})(window);
