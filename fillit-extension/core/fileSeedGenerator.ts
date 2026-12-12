import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { createUuid } from './aesGcm';
import type { StoredVaultDocument } from './db';

const FALLBACK_PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
  0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49,
  0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

async function makePdf(name: string, title: string): Promise<StoredVaultDocument> {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([612, 792]);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  page.drawText(title, { x: 54, y: 720, size: 24, font, color: rgb(0.12, 0.16, 0.22) });
  page.drawText('Generated locally by FillIt · Knowledge Vault', { x: 54, y: 680, size: 12, font });
  page.drawText('This fictional document is safe for extension demos.', { x: 54, y: 650, size: 12, font });
  const bytes = await pdf.save();
  const blob = new Blob([new Uint8Array(bytes)], { type: 'application/pdf' });
  const now = Date.now();
  return {
    id: createUuid(),
    name,
    mimeType: 'application/pdf',
    size: blob.size,
    category: 'Identity',
    createdAt: now,
    updatedAt: now,
    blob,
  };
}

function drawSeedCard(
  context: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D,
  width: number,
  height: number,
  label: string,
): void {
  context.fillStyle = '#111827';
  context.fillRect(0, 0, width, height);
  context.fillStyle = '#7dd3fc';
  context.font = 'bold 48px sans-serif';
  context.fillText(label, 60, 110);
  context.fillStyle = '#e5e7eb';
  context.font = '28px sans-serif';
  context.fillText('FillIt local demo asset', 60, 170);
}

async function makePng(name: string, label: string): Promise<StoredVaultDocument> {
  let blob: Blob | null = null;
  try {
    if (typeof OffscreenCanvas !== 'undefined') {
      const canvas = new OffscreenCanvas(900, 600);
      const context = canvas.getContext('2d');
      if (context) {
        drawSeedCard(context, canvas.width, canvas.height, label);
        blob = await canvas.convertToBlob({ type: 'image/png' });
      }
    } else if (typeof document !== 'undefined') {
      const canvas = document.createElement('canvas');
      canvas.width = 900;
      canvas.height = 600;
      const context = canvas.getContext('2d');
      if (context) {
        drawSeedCard(context, canvas.width, canvas.height, label);
        blob = await new Promise<Blob>((resolve, reject) => {
          canvas.toBlob((res) => (res ? resolve(res) : reject(new Error('PNG encoding failed.'))), 'image/png');
        });
      }
    }
  } catch {
    blob = null;
  }
  const finalBlob = blob ?? new Blob([FALLBACK_PNG], { type: 'image/png' });
  const now = Date.now();
  return {
    id: createUuid(),
    name,
    mimeType: 'image/png',
    size: finalBlob.size,
    category: 'Portfolio',
    createdAt: now,
    updatedAt: now,
    blob: finalBlob,
  };
}

export async function generateSeedDocuments(): Promise<StoredVaultDocument[]> {
  return Promise.all([
    makePdf('dev-resume.pdf', 'Dev Persona Resume'),
    makePdf('founder-resume.pdf', 'Founder Persona Resume'),
    makePng('portfolio-cover.png', 'Portfolio Cover'),
    makePng('identity-card.png', 'Identity Card'),
  ]);
}
