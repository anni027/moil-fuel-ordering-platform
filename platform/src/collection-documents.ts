import { readCollectionPhoto } from './collection-jpeg.js';
import { stagingPdf, type PdfImage } from './staging-pdf.js';

export type CollectionDocumentDetails = {
  certificate: { ticketNo: string; stationName: string; product: string; tankCode: string };
  certificateNo: string; invoiceNo: string; certificateSha256: string; invoiceSha256: string;
  postedAt: Date; actualMl: string; grossCents: string;
  photoSha256: string; driverPhotoSha256: string | null; signatureSha256: string;
};

type Photo = { base64: string; width: number; height: number; components: number };
export type CollectionMedia = {
  meterPhoto: Photo | null;
  driverPhoto: Photo | null;
  signature: number[][][] | null;
};

/** Re-reads opened evidence into the shape the PDF writer draws. */
export function collectionMedia(opened: { meterPhotoBase64: string; driverPhotoBase64: string | null;
    signature: number[][][] }): CollectionMedia {
  const photo = (value: string | null): Photo | null => {
    if (!value) return null;
    const read = readCollectionPhoto(value);
    return read ? { base64: value, width: read.width, height: read.height, components: read.components } : null;
  };
  return { meterPhoto: photo(opened.meterPhotoBase64), driverPhoto: photo(opened.driverPhotoBase64),
    signature: opened.signature };
}

export function collectionDocument(row: CollectionDocumentDetails, kind: 'certificate' | 'invoice',
    qr?: string, media?: CollectionMedia) {
  const certificate = kind === 'certificate';
  const { ticketNo, stationName, tankCode, product } = row.certificate;
  const number = certificate ? row.certificateNo : row.invoiceNo;
  const hash = certificate ? row.certificateSha256 : row.invoiceSha256;
  const images: PdfImage[] = certificate && media ? [media.meterPhoto && { ...media.meterPhoto, label: 'Meter photo' },
    media.driverPhoto && { ...media.driverPhoto, label: 'Driver photo' }].flatMap((photo) => photo
    ? [{ bytes: Buffer.from(photo.base64, 'base64'), width: photo.width, height: photo.height,
      components: photo.components, label: photo.label }] : []) : [];
  const signature = certificate && media?.signature
    ? { strokes: media.signature, label: 'Driver signature' } : undefined;
  const pdf = stagingPdf(certificate ? 'Collection certificate' : 'Collection statement', [
    `Document: ${number}`, `Ticket: ${ticketNo}`, `Station: ${stationName}`, `Tank: ${tankCode}`,
    `Recorded: ${row.postedAt.toISOString()}`, `${product}: ${Number(row.actualMl) / 1000} L`,
    ...(certificate ? [`Meter photo SHA-256: ${row.photoSha256}`,
      ...(row.driverPhotoSha256 ? [`Driver photo SHA-256: ${row.driverPhotoSha256}`] : []),
      `Signature SHA-256: ${row.signatureSha256}`]
      : [`Amount: USD $${(Number(row.grossCents) / 100).toFixed(2)}`]),
    `Snapshot SHA-256: ${hash}`,
  ], { qr, images, signature });
  return { number, pdf };
}
