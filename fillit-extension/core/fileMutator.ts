import { PDFDocument } from 'pdf-lib';
import type { FileConstraints, MutatedFileResult } from './types';

function inferMimeType(name: string, currentType: string): string {
  if (currentType && currentType !== 'application/octet-stream') return currentType.toLowerCase();
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'png') return 'image/png';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'gif') return 'image/gif';
  if (ext === 'pdf') return 'application/pdf';
  if (ext === 'heic') return 'image/heic';
  if (ext === 'heif') return 'image/heif';
  return currentType || 'application/octet-stream';
}

async function decodeOrientedBitmap(source: Blob): Promise<ImageBitmap> {
  try {
    return await createImageBitmap(source, { imageOrientation: 'from-image' });
  } catch {
    return await createImageBitmap(source);
  }
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Could not encode image.'))), type, quality);
  });
}

async function rasterToJpg(file: Blob, quality = 0.92, maxEdge = 2048): Promise<Blob> {
  const bitmap = await decodeOrientedBitmap(file);
  const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const context = canvas.getContext('2d');
  if (!context) {
    bitmap.close();
    throw new Error('Canvas is unavailable.');
  }
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return canvasToBlob(canvas, 'image/jpeg', quality);
}

async function compressJpg(file: Blob, maxBytes: number): Promise<Blob> {
  const bitmap = await decodeOrientedBitmap(file);
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  if (!context) {
    bitmap.close();
    throw new Error('Canvas is unavailable.');
  }
  let scale = Math.min(1, 2048 / Math.max(bitmap.width, bitmap.height));
  let quality = 0.9;
  let result: Blob = file;
  let attempts = 0;

  while (attempts < 20) {
    attempts++;
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    result = await canvasToBlob(canvas, 'image/jpeg', quality);
    if (result.size <= maxBytes) break;
    if (quality > 0.25) {
      quality = Math.max(0.25, Number((quality - 0.12).toFixed(2)));
    } else if (scale > 0.06) {
      scale *= 0.72;
    } else {
      break;
    }
  }
  bitmap.close();
  return result;
}

async function buildPdfFromImageBytes(
  imageBytes: Uint8Array,
  format: 'png' | 'jpg',
): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const embedded = format === 'png'
    ? await pdf.embedPng(imageBytes)
    : await pdf.embedJpg(imageBytes);
  const maxPageSide = 792;
  const scale = Math.min(1, maxPageSide / Math.max(embedded.width, embedded.height));
  const pageWidth = Math.max(72, Math.round(embedded.width * scale));
  const pageHeight = Math.max(72, Math.round(embedded.height * scale));
  const page = pdf.addPage([pageWidth, pageHeight]);
  page.drawImage(embedded, { x: 0, y: 0, width: pageWidth, height: pageHeight });
  return new Uint8Array(await pdf.save());
}

async function imageBlobToPdf(
  source: Blob,
  mimeType: string,
  maxBytes: number | null,
): Promise<{ pdfBlob: Blob; compressed: boolean }> {
  if (mimeType === 'image/png' && !maxBytes) {
    const pngBytes = new Uint8Array(await source.arrayBuffer());
    const pdfBytes = await buildPdfFromImageBytes(pngBytes, 'png');
    return { pdfBlob: new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' }), compressed: false };
  }

  let jpgBlob = mimeType === 'image/jpeg' ? source : await rasterToJpg(source, 0.9, 2048);
  let pdfBytes = await buildPdfFromImageBytes(new Uint8Array(await jpgBlob.arrayBuffer()), 'jpg');
  let compressed = false;

  if (maxBytes && pdfBytes.byteLength > maxBytes) {
    // Account for ~4 KB PDF structural overhead when compressing embedded JPEG.
    const targetImageBytes = Math.max(4096, maxBytes - 4096);
    jpgBlob = await compressJpg(jpgBlob, targetImageBytes);
    pdfBytes = await buildPdfFromImageBytes(new Uint8Array(await jpgBlob.arrayBuffer()), 'jpg');
    compressed = true;
  }

  return {
    pdfBlob: new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' }),
    compressed,
  };
}

const MIME_EXTENSION_MAP: Record<string, string[]> = {
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/png': ['.png'],
  'image/webp': ['.webp'],
  'image/gif': ['.gif'],
  'image/bmp': ['.bmp'],
  'application/pdf': ['.pdf'],
};

function isFormatAccepted(allowedFormats: string[], mimeType: string, name: string): boolean {
  if (!allowedFormats.length) return true;
  const dotIndex = name.lastIndexOf('.');
  const extension = dotIndex > 0 ? name.slice(dotIndex + 1).toLowerCase() : '';
  const mimeExts = MIME_EXTENSION_MAP[mimeType] ?? [];
  return allowedFormats.some((rawFormat) => {
    const format = rawFormat.trim().toLowerCase();
    return (
      format === mimeType ||
      (extension && format === `.${extension}`) ||
      mimeExts.includes(format) ||
      (format.endsWith('/*') && mimeType.startsWith(format.slice(0, -1)))
    );
  });
}

function normalizeAcceptedJpgName(allowedFormats: string[], name: string): string {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  if (allowedFormats.includes('.jpg') && !allowedFormats.includes('.jpeg') && ext === 'jpeg') {
    return name.replace(/\.jpeg$/i, '.jpg');
  }
  if (allowedFormats.includes('.jpeg') && !allowedFormats.includes('.jpg') && ext === 'jpg') {
    return name.replace(/\.jpg$/i, '.jpeg');
  }
  return name;
}

export async function slicePdf(file: File, pages: number[]): Promise<MutatedFileResult> {
  const source = await PDFDocument.load(await file.arrayBuffer());
  const output = await PDFDocument.create();
  const validPages = pages.filter((page) => Number.isInteger(page) && page >= 0 && page < source.getPageCount());
  if (!validPages.length) throw new Error('Select at least one valid PDF page.');
  const copied = await output.copyPages(source, validPages);
  copied.forEach((page) => output.addPage(page));
  const bytes = await output.save();
  const result = new File([new Uint8Array(bytes)], file.name.replace(/\.pdf$/i, '-sliced.pdf'), { type: 'application/pdf' });
  return {
    file: result,
    originalSize: file.size,
    finalSize: result.size,
    operations: [`Kept ${validPages.length} page${validPages.length === 1 ? '' : 's'}`],
  };
}

export async function mutateFile(file: File, constraints: FileConstraints): Promise<MutatedFileResult> {
  const operations: string[] = [];
  let blob: Blob = file;
  let mimeType = inferMimeType(file.name, file.type);
  let name = file.name;
  const maxBytes = constraints.maxSizeKB ? Math.round(constraints.maxSizeKB * 1024) : null;

  const acceptsPdf = isFormatAccepted(constraints.allowedFormats, 'application/pdf', 'doc.pdf');
  const acceptsJpg = isFormatAccepted(constraints.allowedFormats, 'image/jpeg', 'photo.jpg');
  const isImage = mimeType.startsWith('image/') && mimeType !== 'image/svg+xml';

  // 1. Convert raster images to PDF if form only accepts PDF.
  if (isImage && !isFormatAccepted(constraints.allowedFormats, mimeType, name) && acceptsPdf) {
    const converted = await imageBlobToPdf(blob, mimeType, maxBytes);
    blob = converted.pdfBlob;
    mimeType = 'application/pdf';
    name = name.includes('.') ? name.replace(/\.[^.]+$/, '.pdf') : `${name}.pdf`;
    operations.push('Image → PDF');
    if (converted.compressed) operations.push(`Compressed to ${Math.max(1, Math.round(blob.size / 1024))} KB`);
  } else if (
    isImage &&
    (mimeType === 'image/png' || mimeType === 'image/webp' || mimeType === 'image/gif' || mimeType === 'image/bmp') &&
    acceptsJpg &&
    (!isFormatAccepted(constraints.allowedFormats, mimeType, name) || (maxBytes && blob.size > maxBytes))
  ) {
    // 2. Convert PNG/WebP/GIF/BMP to JPG when JPG is accepted and either original isn't accepted or needs JPEG compression.
    const sourceFormat = mimeType.split('/')[1]?.toUpperCase() || 'Image';
    blob = await rasterToJpg(blob, 0.92, 2048);
    mimeType = 'image/jpeg';
    name = name.includes('.') ? name.replace(/\.[^.]+$/, '.jpg') : `${name}.jpg`;
    operations.push(`${sourceFormat} → JPG`);
  }

  // 3. Compress JPEG if above maxSizeKB.
  if (maxBytes && blob.size > maxBytes && mimeType === 'image/jpeg') {
    blob = await compressJpg(blob, maxBytes);
    operations.push(`Compressed to ${Math.max(1, Math.round(blob.size / 1024))} KB`);
  }

  if (mimeType === 'image/jpeg' && constraints.allowedFormats.length) {
    name = normalizeAcceptedJpgName(constraints.allowedFormats, name);
  }

  // 4. Verify format constraints.
  if (!isFormatAccepted(constraints.allowedFormats, mimeType, name)) {
    throw new Error(`This field accepts ${constraints.allowedFormats.join(', ')}.`);
  }

  // 5. Strictly enforce maxSizeKB regardless of earlier operations.
  const result = new File([blob], name, { type: mimeType, lastModified: file.lastModified || Date.now() });
  if (maxBytes && result.size > maxBytes) {
    throw new Error(`This file (${Math.round(result.size / 1024)} KB) exceeds the ${constraints.maxSizeKB} KB limit.`);
  }

  return { file: result, originalSize: file.size, finalSize: result.size, operations };
}
