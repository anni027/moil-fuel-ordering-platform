import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, createHmac } from 'node:crypto';
import test from 'node:test';
import { maxPhotoBytes, readCollectionPhoto } from '../dist/collection-jpeg.js';
import { openCollectionEvidence, readEvidence, readSignature, sealCollectionEvidence, sha256 } from '../dist/collection-evidence.js';

// Synthetic grayscale gradient, encoded by Pillow/libjpeg from a 17×11 pixel grid.
const image = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAALABEBAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEBAAA/AOT8PeGPufu/0r1TRfD8NrbtcXDRwwRIXkkkIVUUDJJJ4AA5zWt/ang//oZ9D/8ABhD/APFVi+HraH5P3YrD+OV7c2ul+H9MgmaOzvXme5iXgSmPy9m7uQCxOOmcHqBjyT7ND/zzFf/Z';
const b64 = (bytes) => bytes.toString('base64');
const hex = (value) => Buffer.from(value.replaceAll(' ', ''), 'hex');
const add = (...parts) => Buffer.concat(parts);
const segment = (marker, body) => add(Buffer.from([0xff, marker, (2 + body.length) >> 8, (2 + body.length) & 255]), body);
const jpeg = Buffer.from(image, 'base64');
const mutate = (index, byte) => {
  const changed = Buffer.from(jpeg);
  changed[index] = byte;
  return b64(changed);
};

test('validates baseline JPEG dimensions, headers, exact entropy completion and canonical base64', () => {
  assert.deepEqual(readCollectionPhoto(image), { width: 17, height: 11, components: 1, bytes: jpeg });
  assert.equal(readCollectionPhoto(`data:image/jpeg;base64,${image}`), null);
  assert.equal(readCollectionPhoto(`${image}\n`), null);
  assert.equal(readCollectionPhoto(b64(Buffer.alloc(maxPhotoBytes + 1))), null);
  assert.equal(readCollectionPhoto(b64(hex('ffd8 ffd9'))), null);
  assert.equal(readCollectionPhoto(b64(add(jpeg.subarray(0, -3), hex('ffd9')))), null, 'EOI cannot repair truncated entropy');
  assert.equal(readCollectionPhoto(b64(add(jpeg, hex('00')))), null);
  assert.equal(readCollectionPhoto(b64(add(jpeg, jpeg))), null);
  const sof = jpeg.indexOf(hex('ffc0'));
  assert.equal(readCollectionPhoto(mutate(sof + 1, 0xc2)), null, 'progressive encoding is not accepted');
  assert.equal(readCollectionPhoto(mutate(sof + 5, 0x20)), null, 'overdimensioned frame');
  assert.equal(readCollectionPhoto(mutate(sof + 8, 0)), null, 'zero width');
  const dht = jpeg.indexOf(hex('ffc4'));
  assert.equal(readCollectionPhoto(mutate(dht + 5, 2)), null, 'invalid Huffman prefix table');
});

test('requires the correct restart markers and each complete minimum coded unit', () => {
  const table = add(hex('01'), Buffer.alloc(15), hex('00'));
  const head = add(hex('ffd8'), segment(0xdb, add(hex('00'), Buffer.alloc(64, 1))),
    segment(0xc0, hex('08 0008 0010 01 01 11 00')),
    segment(0xc4, add(hex('00'), table, hex('10'), table)),
    segment(0xdd, hex('0001')), segment(0xda, hex('01 0100 00 3f 00')));
  const complete = add(head, hex('3f ffd0 3f ffd9'));
  assert.equal(readCollectionPhoto(b64(complete))?.width, 16);
  assert.equal(readCollectionPhoto(b64(add(head, hex('3f ffd1 3f ffd9')))), null);
  assert.equal(readCollectionPhoto(b64(add(head, hex('3f ffd0 ffd9')))), null);
  assert.equal(readCollectionPhoto(b64(add(head, hex('00 ffd0 3f ffd9')))), null, 'fill bits must all be one');
});

test('checks safe meters, declaration, normalized signature coordinates and total limits', () => {
  const signature = [[[0, 1000], [1000, 0]], [[123, 456]]];
  assert.equal(readSignature(signature), JSON.stringify(signature));
  for (const bad of [[], [[[0, 2]]], [[[0, 2], [0, 2]]], [[[0, 1, 2]]], [[[0, 0.1], [1, 2]]],
    [[[0, 2], [0, 1001]]], [[[0, 2], ['3', 4]]], Array.from({ length: 9 }, () => Array(256).fill([1, 2]))]) {
    assert.equal(readSignature(bad), null);
  }
  const photos = { declaration: true, signature, photoBase64: image, driverPhotoBase64: image };
  const valid = { ...photos, openingMeterMl: 100, closingMeterMl: 1000 };
  assert.equal(readEvidence({ ...valid, varianceReason: '  pre\u0301vue  ' }).varianceReason, 'prévue');
  assert.throws(() => readEvidence({ ...valid, varianceReason: 'x\ny' }), { code: 'VARIANCE_REASON_INVALID' });
  assert.throws(() => readEvidence({ ...valid, varianceReason: '\ud800' }), { code: 'VARIANCE_REASON_INVALID' });
  assert.throws(() => readEvidence({ ...valid, declaration: false }), { code: 'DECLARATION_REQUIRED' });
  assert.throws(() => readEvidence({ ...valid, closingMeterMl: 100 }), { code: 'METER_INVALID' });
  assert.throws(() => readEvidence({ ...valid, closingMeterMl: Number.MAX_SAFE_INTEGER + 1 }), { code: 'METER_INVALID' });
  assert.throws(() => readEvidence({ ...photos, closingMeterMl: 100 }), { code: 'METER_INVALID' });
  assert.throws(() => readEvidence({ ...photos, driverPhotoBase64: 'invalid' }), { code: 'DRIVER_PHOTO_INVALID' });
  assert.equal(readEvidence(photos).actualMl, null);
  assert.equal(readEvidence(valid).actualMl, 900);
});

test('stores both encrypted photos and strokes bound to the collection id and stable evidence hashes', () => {
  const evidence = readEvidence({ declaration: true,
    signature: [[[1, 1], [2, 2]]], photoBase64: image, driverPhotoBase64: image });
  assert.equal(evidence.photoSha256, sha256(jpeg));
  assert.equal(evidence.driverPhotoSha256, sha256(jpeg));
  assert.equal(evidence.signatureSha256, sha256('[[[1,1],[2,2]]]'));
  const authKey = Buffer.alloc(32, 17);
  const id = 'd059f55b-5503-4a60-a0d9-4b52d25a13da';
  const sealed = sealCollectionEvidence(authKey, id, evidence);
  assert.notDeepEqual(sealCollectionEvidence(authKey, id, evidence), sealed);
  assert.equal(sealed[0], 2);
  assert.equal(sealed.includes(jpeg), false);
  const key = createHmac('sha256', authKey).update('collection-evidence-key/v1').digest();
  const open = (id) => {
    const decoder = createDecipheriv('aes-256-gcm', key, sealed.subarray(1, 13));
    decoder.setAuthTag(sealed.subarray(13, 29));
    decoder.setAAD(Buffer.from(`collection-evidence/v1:${id}`));
    return add(decoder.update(sealed.subarray(29)), decoder.final());
  };
  assert.throws(() => open('another-collection'));
  const decoded = open(id);
  assert.equal(decoded.readUInt32BE(0), jpeg.length);
  assert.deepEqual(decoded.subarray(4, jpeg.length + 4), jpeg);
  const driverLengthOffset = jpeg.length + 4;
  const driverStart = driverLengthOffset + 4;
  assert.equal(decoded.readUInt32BE(driverLengthOffset), jpeg.length);
  assert.deepEqual(decoded.subarray(driverStart, driverStart + jpeg.length), jpeg);
  assert.equal(decoded.subarray(driverStart + jpeg.length).toString(), '[[[1,1],[2,2]]]');
});

test('opens sealed evidence only for its collection and keeps version 1 readable', () => {
  const authKey = Buffer.alloc(32, 17);
  const id = 'd059f55b-5503-4a60-a0d9-4b52d25a13da';
  const evidence = readEvidence({ declaration: true, signature: [[[1, 1], [2, 2]]],
    photoBase64: image, driverPhotoBase64: image });
  const opened = openCollectionEvidence(authKey, id, sealCollectionEvidence(authKey, id, evidence));
  assert.equal(opened.version, 2);
  assert.equal(opened.meterPhotoBase64, image);
  assert.equal(opened.driverPhotoBase64, image);
  assert.deepEqual(opened.signature, [[[1, 1], [2, 2]]]);
  assert.throws(() => openCollectionEvidence(authKey, 'another-collection', sealCollectionEvidence(authKey, id, evidence)));

  const key = createHmac('sha256', authKey).update('collection-evidence-key/v1').digest();
  const nonce = Buffer.alloc(12, 3);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(`collection-evidence/v1:${id}`));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(jpeg.length);
  const chunks = [cipher.update(length), cipher.update(jpeg), cipher.update('[[[1,1],[2,2]]]'), cipher.final()];
  const legacy = Buffer.concat([Buffer.from([1]), nonce, cipher.getAuthTag(), ...chunks]);
  const legacyOpened = openCollectionEvidence(authKey, id, legacy);
  assert.equal(legacyOpened.version, 1);
  assert.equal(legacyOpened.meterPhotoBase64, image);
  assert.equal(legacyOpened.driverPhotoBase64, null);
  assert.deepEqual(legacyOpened.signature, [[[1, 1], [2, 2]]]);
});
