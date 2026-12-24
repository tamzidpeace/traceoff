import { describe, it, expect } from 'vitest';
import { inspectImage } from '../src/core/inspector/inspectImage';
import { inspectPdf, PdfInspectError } from '../src/core/inspector/inspectPdf';
import { classifyMetadataField, classifyMetadataKey, hasGpsField } from '../src/core/inspector/shared';
import {
  buildJpegWithExif,
  buildMinimalC2paJumbf,
  buildMinimalExifTiff,
  buildPngWithMeta,
  buildWebpWithMeta,
  buildPdfWithDeepMeta,
} from './helpers/fixtures';

describe('inspectImage', () => {
  it('detects GPS, device Make, Orientation, and ICC profile in JPEG without counting ICC as tracking tag', async () => {
    const jpeg = buildJpegWithExif({
      gps: [23.8103, 90.4125],
      make: 'Apple',
      orientation: 6,
      icc: true,
    });

    const report = await inspectImage(jpeg, 'jpeg');

    expect(report.format).toBe('jpeg');
    expect(report.hasGps).toBe(true);
    expect(report.riskLevel).toBe('high');
    expect(report.orientation).toBe(6);
    expect(report.hasIccProfile).toBe(true);
    expect(report.isSignedPdf).toBe(false);
    expect(report.embeddedImageWithMetaCount).toBe(0);
    expect(report.totalTags).toBeGreaterThan(0);

    const keys = report.fields.map((f) => f.key.toLowerCase());
    expect(keys.some((k) => k.includes('gps') || k.includes('latitude'))).toBe(true);
    expect(keys.some((k) => k === 'make')).toBe(true);
    expect(report.fields.some((f) => f.value.includes('Apple'))).toBe(true);
    expect(report.fields.some((f) => f.category === 'location' && f.sensitive)).toBe(true);
    expect(report.fields.some((f) => f.category === 'device')).toBe(true);
  });

  it('reports JPEG COM comments and XMP metadata even when no EXIF is present', async () => {
    const jpeg = buildJpegWithExif({
      comment: 'Exported from Darktable',
      xmp: '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/" dc:creator="Arafat"/></rdf:RDF></x:xmpmeta>',
    });

    const report = await inspectImage(jpeg, 'jpeg');
    expect(report.hasGps).toBe(false);
    expect(report.riskLevel).toBe('medium');
    expect(report.fields.some((f) => f.value.includes('Exported from Darktable'))).toBe(true);
    expect(report.fields.some((f) => f.value.includes('Arafat') || f.key.toLowerCase().includes('xmp'))).toBe(true);
  });

  it('treats standalone ICC profile without tracking metadata as clean', async () => {
    const jpeg = buildJpegWithExif({ icc: true });
    const report = await inspectImage(jpeg, 'jpeg');

    expect(report.hasIccProfile).toBe(true);
    expect(report.totalTags).toBe(0);
    expect(report.fields).toHaveLength(0);
    expect(report.riskLevel).toBe('clean');
  });

  it('detects PNG tEXt Software chunk as medium risk', async () => {
    const png = buildPngWithMeta({ text: { Software: 'Photoshop' } });
    const report = await inspectImage(png, 'png');

    expect(report.format).toBe('png');
    expect(report.hasGps).toBe(false);
    expect(report.riskLevel).toBe('medium');
    expect(report.totalTags).toBeGreaterThan(0);
    expect(
      report.fields.some(
        (f) => f.key.toLowerCase().includes('software') && f.value.includes('Photoshop')
      )
    ).toBe(true);
  });

  it('detects PNG eXIf GPS, zTXt, iTXt, tIME, and iCCP without counting iCCP as tracking tag', async () => {
    const png = buildPngWithMeta({
      exif: buildMinimalExifTiff({ gps: [23.8103, 90.4125], make: 'Canon' }),
      ztxt: { Comment: 'Hidden compressed note' },
      itxt: { Author: 'Alice' },
      time: new Date('2026-05-01T12:00:00Z'),
      iccp: true,
    });
    const report = await inspectImage(png, 'png');

    expect(report.hasGps).toBe(true);
    expect(report.riskLevel).toBe('high');
    expect(report.hasIccProfile).toBe(true);
    expect(report.fields.some((f) => f.value.includes('Canon'))).toBe(true);
    expect(report.fields.some((f) => f.value.includes('Hidden compressed note'))).toBe(true);
    expect(report.fields.some((f) => f.value.includes('Alice'))).toBe(true);
    expect(report.fields.some((f) => f.key.toLowerCase().includes('time'))).toBe(true);

    const iccOnlyPng = buildPngWithMeta({ iccp: true });
    const iccOnlyReport = await inspectImage(iccOnlyPng, 'png');
    expect(iccOnlyReport.hasIccProfile).toBe(true);
    expect(iccOnlyReport.totalTags).toBe(0);
    expect(iccOnlyReport.riskLevel).toBe('clean');
  });

  it('detects WebP EXIF (GPS), XMP, and ICCP chunks', async () => {
    const webp = buildWebpWithMeta({
      exif: buildMinimalExifTiff({ gps: [23.8103, 90.4125], make: 'Sony' }),
      xmp: '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmp:CreatorTool="Lightroom"/></rdf:RDF></x:xmpmeta>',
      iccp: true,
    });

    const report = await inspectImage(webp, 'webp');

    expect(report.format).toBe('webp');
    expect(report.hasGps).toBe(true);
    expect(report.riskLevel).toBe('high');
    expect(report.hasIccProfile).toBe(true);
    expect(report.fields.some((f) => f.value.includes('Sony'))).toBe(true);
    expect(report.fields.some((f) => f.value.includes('Lightroom') || f.key.toLowerCase().includes('xmp'))).toBe(true);

    const iccOnlyWebp = buildWebpWithMeta({ iccp: true });
    const iccOnlyReport = await inspectImage(iccOnlyWebp, 'webp');
    expect(iccOnlyReport.hasIccProfile).toBe(true);
    expect(iccOnlyReport.totalTags).toBe(0);
    expect(iccOnlyReport.riskLevel).toBe('clean');
  });

  it('falls back to PNG eXIf chunk scanning when eXIf has Exif\\0\\0 prefix', async () => {
    const tiff = buildMinimalExifTiff({ gps: [23.8103, 90.4125], make: 'Nikon' });
    const prefixed = new Uint8Array(6 + tiff.length);
    prefixed.set(new TextEncoder().encode('Exif\0\0'), 0);
    prefixed.set(tiff, 6);

    const pngBase = buildPngWithMeta({ text: { Comment: 'test' } });
    const ihdrEnd = 8 + 4 + 4 + 13 + 4; // sig + IHDR
    const typeAndData = new Uint8Array(4 + prefixed.length);
    typeAndData.set(new TextEncoder().encode('eXIf'), 0);
    typeAndData.set(prefixed, 4);
    const { crc32 } = await import('./helpers/fixtures');
    const c = crc32(typeAndData);
    const chunk = new Uint8Array(12 + prefixed.length);
    const dv = new DataView(chunk.buffer);
    dv.setUint32(0, prefixed.length, false);
    chunk.set(typeAndData, 4);
    dv.setUint32(8 + prefixed.length, c, false);

    const pngWithPrefixedExif = new Uint8Array(pngBase.length + chunk.length);
    pngWithPrefixedExif.set(pngBase.subarray(0, ihdrEnd), 0);
    pngWithPrefixedExif.set(chunk, ihdrEnd);
    pngWithPrefixedExif.set(pngBase.subarray(ihdrEnd), ihdrEnd + chunk.length);

    const report = await inspectImage(pngWithPrefixedExif, 'png');
    expect(report.hasGps).toBe(true);
    expect(report.riskLevel).toBe('high');
    expect(report.fields.some((f) => f.value.includes('Nikon'))).toBe(true);
  });
});

describe('inspectPdf', () => {
  it('inspects Info dict, XMP, Annotation author, and embedded JPEG GPS/Make', async () => {
    const embeddedJpeg = buildJpegWithExif({
      gps: [23.8103, 90.4125],
      make: 'Apple',
    });
    const pdf = await buildPdfWithDeepMeta({
      author: 'Arafat',
      xmp: '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/" dc:creator="Arafat"/></rdf:RDF></x:xmpmeta>',
      annotAuthor: 'Reviewer',
      embeddedJpeg,
    });

    const report = await inspectPdf(pdf);

    expect(report.format).toBe('pdf');
    expect(report.riskLevel).toBe('high');
    expect(report.hasGps).toBe(true);
    expect(report.embeddedImageWithMetaCount).toBe(1);
    expect(report.isSignedPdf).toBe(false);
    expect(report.totalTags).toBeGreaterThan(0);

    expect(report.fields.some((f) => f.value.includes('Arafat') && f.category === 'author')).toBe(true);
    expect(report.fields.some((f) => f.key.toLowerCase().includes('xmp'))).toBe(true);
    expect(report.fields.some((f) => f.value.includes('Reviewer'))).toBe(true);
    expect(report.fields.some((f) => f.category === 'pdf-embedded' && f.value.includes('Apple'))).toBe(true);
    expect(
      report.fields.some(
        (f) => f.category === 'location' || (f.category === 'pdf-embedded' && f.key.toLowerCase().includes('gps'))
      )
    ).toBe(true);
  });

  it('sets isSignedPdf: true when PDF has /AcroForm /Sig or /ByteRange', async () => {
    const signedPdf = await buildPdfWithDeepMeta({ signed: true });
    const report = await inspectPdf(signedPdf);

    expect(report.isSignedPdf).toBe(true);
  });

  it('throws PdfInspectError with code encrypted on encrypted PDF bytes', async () => {
    const encryptedPdf = await buildPdfWithDeepMeta({ encrypted: true });

    await expect(inspectPdf(encryptedPdf)).rejects.toThrow(PdfInspectError);
    await expect(inspectPdf(encryptedPdf)).rejects.toMatchObject({
      code: 'encrypted',
    });
  });

  it('reports clean when PDF has no metadata', async () => {
    const cleanPdf = await buildPdfWithDeepMeta({});
    const report = await inspectPdf(cleanPdf);

    expect(report.riskLevel).toBe('clean');
    expect(report.hasGps).toBe(false);
    expect(report.totalTags).toBe(0);
    expect(report.embeddedImageWithMetaCount).toBe(0);
    expect(report.isSignedPdf).toBe(false);
  });

  it('detects page-level XMP and PieceInfo metadata', async () => {
    const pdf = await buildPdfWithDeepMeta({
      pageXmp:
        '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmp:CreatorTool="InDesign"/></rdf:RDF></x:xmpmeta>',
      pieceInfo: true,
    });
    const report = await inspectPdf(pdf);

    expect(report.riskLevel).toBe('medium');
    expect(report.fields.some((f) => f.value.includes('InDesign'))).toBe(true);
    expect(report.fields.some((f) => f.key.toLowerCase().includes('pieceinfo'))).toBe(true);
  });

  it('throws PdfInspectError with code invalid on corrupt PDF bytes', async () => {
    const invalid = new TextEncoder().encode('not-a-pdf-file');

    await expect(inspectPdf(invalid)).rejects.toThrow(PdfInspectError);
    await expect(inspectPdf(invalid)).rejects.toMatchObject({
      code: 'invalid',
    });
  });

  it('extracts standard nested RDF XMP elements (dc:creator/rdf:Seq/rdf:li) and raises hasGps on XMP-only GPS', async () => {
    const rdfXmp = [
      '<x:xmpmeta xmlns:x="adobe:ns:meta/">',
      '  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">',
      '    <rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:exif="http://ns.adobe.com/exif/1.0/">',
      '      <dc:creator><rdf:Seq><rdf:li>Tamzid Peace</rdf:li></rdf:Seq></dc:creator>',
      '      <dc:title><rdf:Alt><rdf:li xml:lang="x-default">Secret Draft</rdf:li></rdf:Alt></dc:title>',
      '      <exif:GPSLatitude>23,48.618N</exif:GPSLatitude>',
      '      <exif:GPSLongitude>90,24.750E</exif:GPSLongitude>',
      '    </rdf:Description>',
      '  </rdf:RDF>',
      '</x:xmpmeta>',
    ].join('\n');

    const pdf = await buildPdfWithDeepMeta({ xmp: rdfXmp });
    const pdfReport = await inspectPdf(pdf);

    expect(pdfReport.hasGps).toBe(true);
    expect(pdfReport.riskLevel).toBe('high');
    expect(
      pdfReport.fields.some(
        (f) => f.key.includes('dc:creator') && f.value.includes('Tamzid Peace')
      )
    ).toBe(true);
    expect(
      pdfReport.fields.some(
        (f) => f.key.includes('dc:title') && f.value.includes('Secret Draft')
      )
    ).toBe(true);

    const webp = buildWebpWithMeta({ xmp: rdfXmp });
    const webpReport = await inspectImage(webp, 'webp');
    expect(webpReport.hasGps).toBe(true);
    expect(webpReport.riskLevel).toBe('high');
    expect(
      webpReport.fields.some(
        (f) => f.key === 'xmp:dc:creator' && f.value === 'Tamzid Peace'
      )
    ).toBe(true);
  });
});

describe('metadata classification & GPS detection helpers', () => {
  it('strips namespace prefix before matching device and non-sensitive technical keys', () => {
    expect(classifyMetadataKey('tiff:Make')).toEqual({ category: 'device', sensitive: true });
    expect(classifyMetadataKey('exif:LensModel')).toEqual({ category: 'device', sensitive: true });
    expect(classifyMetadataKey('tiff:Orientation')).toEqual({
      category: 'other',
      sensitive: false,
    });
  });

  it('does not flag GPSVersionID or GPSStatus as coordinate GPS leaks', () => {
    expect(
      hasGpsField([
        { key: 'GPSVersionID', label: 'GPS Version ID', value: '2.3.0.0', category: 'location', sensitive: true },
        { key: 'GPSStatus', label: 'GPS Status', value: 'A', category: 'location', sensitive: true },
      ])
    ).toBe(false);

    expect(
      hasGpsField([
        { key: 'GPSLatitude', label: 'GPS Latitude', value: '23.8', category: 'location', sensitive: true },
      ])
    ).toBe(true);
    expect(
      hasGpsField([
        { key: 'exif:GPSPosition', label: 'GPS Position', value: '23.8, 90.4', category: 'location', sensitive: true },
      ])
    ).toBe(true);
  });

  it('does not misclassify camera Make "Google", Photoshop, or ICC-only images as AI metadata', async () => {
    expect(classifyMetadataField('Make', 'Google')).toEqual({
      category: 'device',
      sensitive: true,
    });
    expect(classifyMetadataField('Software', 'Photoshop 26.0')).toEqual({
      category: 'author',
      sensitive: true,
    });

    const pixelJpeg = buildJpegWithExif({ make: 'Google', model: 'Pixel 9 Pro', icc: true });
    const pixelReport = await inspectImage(pixelJpeg, 'jpeg');
    expect(pixelReport.hasAiMetadata).toBe(false);
    expect(pixelReport.fields.some((f) => f.category === 'device' && f.value === 'Google')).toBe(true);

    const iccOnly = buildJpegWithExif({ icc: true, app14: true });
    const iccReport = await inspectImage(iccOnly, 'jpeg');
    expect(iccReport.hasAiMetadata).toBe(false);
    expect(iccReport.totalTags).toBe(0);
    expect(iccReport.riskLevel).toBe('clean');
  });
});

describe('AI metadata & C2PA/JUMBF inspection', () => {
  it('detects single-segment and multi-segment JPEG APP11 C2PA manifest stores', async () => {
    const c2pa = buildMinimalC2paJumbf({
      generatorName: 'Google C2PA Core Generator Library',
      generatorVersion: '1044870003:1047299199',
      action: 'c2pa.created',
      description: 'Created by Google Generative AI.',
      digitalSourceType: 'http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia',
      signer: 'Google LLC',
    });

    for (const split of [undefined, 120]) {
      const jpeg = buildJpegWithExif({ c2pa, c2paSplitBytes: split });
      const report = await inspectImage(jpeg, 'jpeg');

      expect(report.hasAiMetadata).toBe(true);
      expect(report.hasGps).toBe(false);
      expect(report.riskLevel).toBe('medium');
      expect(report.totalTags).toBeGreaterThanOrEqual(4);
      expect(
        report.fields.some(
          (f) => f.category === 'ai' && f.value.includes('Google C2PA Core Generator Library')
        )
      ).toBe(true);
      expect(
        report.fields.some(
          (f) => f.category === 'ai' && f.value.includes('Created by Google Generative AI.')
        )
      ).toBe(true);
      expect(
        report.fields.some(
          (f) => f.category === 'ai' && f.value.includes('trainedAlgorithmicMedia')
        )
      ).toBe(true);
      expect(
        report.fields.some((f) => f.category === 'ai' && f.value.includes('Google LLC'))
      ).toBe(true);
      // Bare c2pa.opened without description/softwareAgent/digitalSourceType is skipped
      expect(report.fields.some((f) => f.value === 'c2pa.opened')).toBe(false);
    }
  });

  it('parses single-quoted XMP attributes and flags AI provenance', async () => {
    const singleQuotedXmp = `<x:xmpmeta xmlns:x='adobe:ns:meta/'><rdf:RDF xmlns:rdf='http://www.w3.org/1999/02/22-rdf-syntax-ns#'><rdf:Description rdf:about='' xmlns:iptcExt='http://iptc.org/std/Iptc4xmpExt/2008-02-29/' xmlns:photoshop='http://ns.adobe.com/photoshop/1.0/' iptcExt:DigitalSourceType='http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia' photoshop:Credit='Made with Google AI'/></rdf:RDF></x:xmpmeta>`;

    const jpeg = buildJpegWithExif({ xmp: singleQuotedXmp });
    const report = await inspectImage(jpeg, 'jpeg');

    expect(report.hasAiMetadata).toBe(true);
    expect(report.riskLevel).toBe('medium');
    expect(
      report.fields.some(
        (f) =>
          f.category === 'ai' &&
          f.key.includes('DigitalSourceType') &&
          f.value.includes('trainedAlgorithmicMedia')
      )
    ).toBe(true);
    expect(
      report.fields.some(
        (f) =>
          f.category === 'ai' &&
          f.key.includes('Credit') &&
          f.value.includes('Made with Google AI')
      )
    ).toBe(true);
  });

  it('detects PNG caBX C2PA, Stable Diffusion parameters, and ComfyUI prompt/workflow', async () => {
    const cabx = buildMinimalC2paJumbf({
      generatorName: 'ChatGPT',
      description: 'Created by OpenAI DALL-E.',
      signer: 'OpenAI',
    });
    const png = buildPngWithMeta({
      cabx,
      text: {
        parameters: 'a cat on mars\nSteps: 20, Sampler: Euler a, CFG scale: 7',
        prompt: '{"1":{"class_type":"KSampler"}}',
        workflow: '{"nodes":[]}',
      },
    });
    const report = await inspectImage(png, 'png');

    expect(report.hasAiMetadata).toBe(true);
    expect(report.riskLevel).toBe('medium');
    expect(report.fields.some((f) => f.key === 'c2pa:manifest' && f.value.includes('PNG caBX'))).toBe(true);
    expect(report.fields.some((f) => f.key === 'parameters' && f.category === 'ai')).toBe(true);
    expect(report.fields.some((f) => f.key === 'prompt' && f.category === 'ai')).toBe(true);
    expect(report.fields.some((f) => f.key === 'workflow' && f.category === 'ai')).toBe(true);
  });

  it('detects WebP C2PA chunk', async () => {
    const c2pa = buildMinimalC2paJumbf({
      generatorName: 'Adobe Firefly',
      description: 'Generated with Adobe Firefly.',
      signer: 'Adobe',
    });
    const webp = buildWebpWithMeta({ c2pa });
    const report = await inspectImage(webp, 'webp');

    expect(report.hasAiMetadata).toBe(true);
    expect(report.riskLevel).toBe('medium');
    expect(report.fields.some((f) => f.key === 'c2pa:manifest' && f.value.includes('WebP C2PA'))).toBe(true);
    expect(report.fields.some((f) => f.category === 'ai' && f.value.includes('Adobe Firefly'))).toBe(true);
  });
});
