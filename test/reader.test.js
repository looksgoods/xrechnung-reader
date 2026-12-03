'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { DOMParser } = require('@xmldom/xmldom');
const XR = require('../src/xrechnung-reader.js');

const fx = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8');
const opt = { DOMParser };
const errors = (inv) => XR.check(inv).filter((x) => x.level === 'error');

// Minimal PDF with a FlateDecode EmbeddedFile stream, like ZUGFeRD/Factur-X
function fakeZugferdPdf(xml) {
  const body = zlib.deflateSync(Buffer.from(xml, 'utf8'));
  return Buffer.concat([
    Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n2 0 obj\n<< /Type /EmbeddedFile /Subtype /text#2Fxml /Filter /FlateDecode /Length ' + body.length + ' >>\nstream\n', 'latin1'),
    body,
    Buffer.from('\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n', 'latin1')
  ]);
}

test('reads XRechnung CII', () => {
  const inv = XR.parseXml(fx('xrechnung-cii.xml'), opt);
  assert.strictEqual(inv.syntax, 'CII');
  assert.ok(inv.number);
  assert.ok(inv.seller.name);
  assert.ok(inv.lines.length > 0);
  assert.deepStrictEqual(errors(inv), []);
});

test('reads XRechnung UBL', () => {
  const inv = XR.parseXml(fx('xrechnung-ubl.xml'), opt);
  assert.strictEqual(inv.syntax, 'UBL');
  assert.strictEqual(inv.number, 'TEST-2026-001');
  assert.strictEqual(inv.issueDate, '2026-12-01');
  assert.strictEqual(inv.seller.vatId, 'DE123456789');
  assert.strictEqual(inv.lines[0].unit, 'HUR');
  assert.strictEqual(inv.totals.due, 297.5);
  assert.deepStrictEqual(errors(inv), []);
});

test('detects wrong totals and IBAN', () => {
  const bad = fx('xrechnung-ubl.xml').replace('<cbc:PayableAmount currencyID="EUR">297.50', '<cbc:PayableAmount currencyID="EUR">279.50').replace('DE89370400440532013000', 'DE89370400440532013001');
  const rules = errors(XR.parseXml(bad, opt)).map((x) => x.rule);
  assert.ok(rules.includes('BT-115'));
  assert.ok(rules.includes('BT-84'));
});

test('extracts XML from a ZUGFeRD-style PDF', async () => {
  const inv = await XR.read(new Uint8Array(fakeZugferdPdf(fx('xrechnung-cii.xml'))), opt);
  assert.strictEqual(inv.syntax, 'CII');
});

test('plain PDF without XML is rejected', async () => {
  const pdf = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Length 5 >>\nstream\nhello\nendstream\nendobj\n%%EOF', 'latin1');
  await assert.rejects(XR.read(new Uint8Array(pdf), opt), { code: 'NO_EMBEDDED_XML' });
});

test('rejects non-XML and unknown formats', () => {
  assert.throws(() => XR.parseXml('<<<', opt), { code: 'INVALID_XML' });
  assert.throws(() => XR.parseXml('<foo/>', opt), { code: 'UNKNOWN_FORMAT' });
});

test('IBAN check', () => {
  assert.ok(XR.ibanValid('DE89 3704 0044 0532 0130 00'));
  assert.ok(!XR.ibanValid('DE89370400440532013001'));
});

test('German messages', () => {
  const f = XR.check(XR.parseXml(fx('xrechnung-ubl.xml'), opt), { lang: 'de' });
  assert.ok(f.some((x) => /Zahlbetrag: errechnet 297,50/.test(x.message)));
});

test('Leitweg-ID check digits', () => {
  assert.equal(XR.leitwegId('04011000-1234512345-06').valid, true);
  assert.equal(XR.leitwegId('991-33333TEST-33').valid, true);
  const bad = XR.leitwegId('04011000-12345-67');
  assert.equal(bad.format, true); assert.equal(bad.valid, false); assert.equal(bad.checkDigits, '03');
  assert.equal(XR.leitwegId('BE-4711').format, false);
});
