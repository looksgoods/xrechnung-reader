# xrechnung-reader

Read and check German/EU e-invoices in the browser or in Node.js: **XRechnung** (UBL and CII), **ZUGFeRD 2.x** and **Factur-X** (XML embedded in the PDF).

- One file, no build step, no network access. In the browser it needs no dependencies at all.
- Returns one normalized JSON object for UBL and CII (seller, buyer, lines, VAT breakdown, totals, payment, attachments).
- `check()` runs a plausibility check of mandatory fields and arithmetic (EN 16931 business terms, § 14 UStG): line sums, net/VAT/gross, amount due, IBAN check digits, Leitweg-ID for XRechnung, MINIMUM/BASIC WL profiles.
- Tests run on Node.js (`npm test`). The parsing logic is the same as in the E-Rechnung-Viewer on looksgoods.de.

This is the parser behind the free [E-Rechnung-Viewer on looksgoods.de](https://looksgoods.de/e-rechnung-viewer/). If you just want to open an invoice, use the website; nothing is uploaded there either.

> `check()` is a plausibility check, **not** a replacement for the official [KoSIT validator](https://github.com/itplr-kosit/validator). It catches the errors that matter in day-to-day bookkeeping (wrong totals, missing VAT ID, broken IBAN), not every schematron rule.

## Install

```bash
npm install xrechnung-reader
```

Or in the browser without npm:

```html
<script src="xrechnung-reader.js"></script>
<script>
  // window.XRechnungReader
</script>
```

## Usage

### Node.js

```js
const fs = require('node:fs');
const XR = require('xrechnung-reader');

const invoice = await XR.read(fs.readFileSync('invoice.pdf'));   // ZUGFeRD/Factur-X PDF, or XML bytes
console.log(invoice.number, invoice.seller.name, invoice.totals.due);

for (const f of XR.check(invoice)) {
  if (f.level !== 'ok') console.log(f.level, f.rule, f.message);
}
```

In Node.js the package uses [`@xmldom/xmldom`](https://www.npmjs.com/package/@xmldom/xmldom) as XML parser (installed as a dependency). You can pass your own: `XR.parseXml(xml, { DOMParser })`.

### Browser (file input)

```js
input.addEventListener('change', async () => {
  const buf = await input.files[0].arrayBuffer();
  try {
    const invoice = await XRechnungReader.read(buf);
    const findings = XRechnungReader.check(invoice);
  } catch (e) {
    // e.code: INVALID_XML | UNKNOWN_FORMAT | ZUGFERD_1 | NO_EMBEDDED_XML
  }
});
```

### CLI

```bash
npx xrechnung-reader invoice.xml          # summary + problems, exit code 1 on errors
npx xrechnung-reader invoice.pdf --json   # full JSON
```

## API

| Function | Returns |
|---|---|
| `read(input, options?)` | `Promise<Invoice>`. `input` is XML text, `ArrayBuffer` or `Uint8Array` (XML or PDF). |
| `parseXml(xml, options?)` | `Invoice` (synchronous, XML only) |
| `extractXmlFromPdf(bytes)` | `Promise<string \| null>`: the embedded XML of a ZUGFeRD/Factur-X PDF |
| `check(invoice, { lang: 'en' \| 'de' }?)` | Messages in English (default) or German. `{ level: 'ok' \| 'warning' \| 'error', rule, message }[]` |
| `ibanValid(iban)` | `boolean` (ISO 13616 mod 97) |
| `leitwegId(id)` | `{format, valid, checkDigits}`: German Leitweg-ID (BT-10 for public buyers), check digits ISO 7064 mod 97-10 |
| `CODES` | Labels for document types (UNTDID 1001), VAT categories (UNTDID 5305), payment means (UNTDID 4461), common units (UN/ECE Rec. 20) |

### Invoice object (excerpt)

```js
{
  syntax: 'CII' | 'UBL',
  specification: 'urn:cen.eu:en16931:2017#compliant#urn:xeinkauf.de:kosit:xrechnung_3.0', // BT-24
  number: 'RE-2026-0815',          // BT-1
  typeCode: '380',                 // BT-3
  issueDate: '2026-12-01',         // BT-2, ISO date
  currency: 'EUR',                 // BT-5
  buyerReference: '04011000-…',    // BT-10 / Leitweg-ID
  seller: { name, street, postcode, city, country, vatId, taxNumber, electronicAddress, … },
  buyer:  { … },
  lines: [{ id, name, quantity, unit, price, taxRate, taxCategory, net }],
  taxes: [{ category, rate, base, amount, exemptionReason }],
  totals: { lines, allowances, charges, net, tax, gross, prepaid, rounding, due },
  payment: [{ code, iban, bic, accountName }],
  attachments: [{ filename, mimeCode, base64, description }]
}
```

## Limits

- ZUGFeRD 1.0 is detected and rejected (it no longer counts as an e-invoice in Germany since 2025).
- Encrypted PDFs cannot be read.
- PDF extraction uses `DecompressionStream` (all current browsers, Node.js 18+).

## Background

From 1 January 2025 every German business must be able to receive e-invoices; issuing them becomes mandatory in stages from 2027 and 2028 (§ 27 (38) UStG). A guide in German: [E-Rechnung-Pflicht: welche Stufe gilt für mich?](https://looksgoods.de/e-rechnung-pflicht/)

## License

MIT © Looks Einkaufs & Verwaltungs GmbH
