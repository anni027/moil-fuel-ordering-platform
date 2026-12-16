import { stagingPdf } from './staging-pdf.js';

export type CollectionDocumentDetails = {
  certificate: { ticketNo: string; stationName: string; product: string; tankCode: string };
  certificateNo: string; invoiceNo: string; certificateSha256: string; invoiceSha256: string;
  postedAt: Date; actualMl: string; grossCents: string;
  photoSha256: string; driverPhotoSha256: string | null; signatureSha256: string;
};

export function collectionDocument(row: CollectionDocumentDetails, kind: 'certificate' | 'invoice', qr?: string) {
  const certificate = kind === 'certificate';
  const { ticketNo, stationName, tankCode, product } = row.certificate;
  const number = certificate ? row.certificateNo : row.invoiceNo;
  const hash = certificate ? row.certificateSha256 : row.invoiceSha256;
  const pdf = stagingPdf(certificate ? 'Collection certificate' : 'Collection statement', [
    `Document: ${number}`, `Ticket: ${ticketNo}`, `Station: ${stationName}`, `Tank: ${tankCode}`,
    `Recorded: ${row.postedAt.toISOString()}`, `${product}: ${Number(row.actualMl) / 1000} L`,
    ...(certificate ? [`Meter photo SHA-256: ${row.photoSha256}`,
      ...(row.driverPhotoSha256 ? [`Driver photo SHA-256: ${row.driverPhotoSha256}`] : []),
      `Signature SHA-256: ${row.signatureSha256}`]
      : [`Amount: USD $${(Number(row.grossCents) / 100).toFixed(2)}`]),
    `Snapshot SHA-256: ${hash}`,
  ], { qr });
  return { number, pdf };
}
