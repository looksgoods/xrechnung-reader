<!-- Entwurf dev.to, 03.12.2026. Nicht veröffentlicht. Konto + Veröffentlichen: Karsten, nach Ja im Chat „Phase 1 SEO: looksgoods.de“.
     Vorher: GitHub-Repo und npm-Paket müssen live sein (Links unten prüfen). Autorname/Profil nach Karstens Wahl. -->
---
title: Reading ZUGFeRD and XRechnung e-invoices in the browser, without a server
published: false
tags: javascript, opensource, webdev, germany
canonical_url:
---

From January 2027 many German businesses have to send B2B invoices as e-invoices, and since January 2025 every business has to be able to receive them. In practice that means a lot of people now get an email with an `.xml` file, or a PDF that secretly carries an XML file inside, and no idea how to read it.

We run a small German site with free tools for shop owners, and one of them is an e-invoice viewer. The rule we set ourselves: **the invoice never leaves the user's browser.** Invoices contain IBANs, customer names and prices; there is no good reason to upload them anywhere just to display them.

This post shows how that works, and the parser is now open source: [`xrechnung-reader`](https://github.com/looksgoods/xrechnung-reader) (MIT, one file, no dependencies in the browser).

## Two syntaxes, one data model

A German e-invoice follows the European standard EN 16931, which defines *business terms* (BT-1 invoice number, BT-2 issue date, BT-112 gross total …). It can be written in two XML syntaxes:

- **UBL** (OASIS Universal Business Language), root element `Invoice` or `CreditNote`
- **CII** (UN/CEFACT Cross Industry Invoice), root element `CrossIndustryInvoice`

XRechnung can be either. ZUGFeRD 2.x and Factur-X are always CII, embedded in a PDF/A-3.

So the first step is boring but important: read both into one object.

```js
const r = doc.documentElement;
if (r.localName === 'CrossIndustryInvoice') return readCII(r);
if (r.localName === 'Invoice' || r.localName === 'CreditNote') return readUBL(r);
```

Matching on `localName` instead of prefixed tag names saves you from the namespace prefix lottery (`rsm:`, `ram:`, `cbc:`, `cac:` or none at all). A tiny path helper walks child elements by local name:

```js
function node(el, path) {
  let cur = el;
  for (const name of path.split('/')) {
    cur = [...cur.childNodes].find(n => n.nodeType === 1 && n.localName === name);
    if (!cur) return null;
  }
  return cur;
}
// CII: node(root, 'ExchangedDocument/ID')   UBL: node(root, 'ID')
```

Using `childNodes` and `nodeType` (instead of `children`) keeps it working with both the browser DOM and `@xmldom/xmldom` in Node.js.

## Getting the XML out of a ZUGFeRD PDF without a PDF library

PDF.js would work, but it is a large dependency for a job that needs one stream. ZUGFeRD puts the XML in an embedded file stream, usually `FlateDecode`-compressed. That is enough to find it:

1. Read the PDF bytes as Latin-1 so byte offsets stay intact.
2. Find every `n 0 obj … stream` with a regex and remember where the data starts and `endstream` ends.
3. Prefer streams whose dictionary says `/EmbeddedFile` or `/Subtype /text#2Fxml`.
4. Inflate with the built-in `DecompressionStream('deflate')`.
5. Keep the first result that contains `CrossIndustryInvoice`.

```js
function inflate(bytes) {
  const ds = new DecompressionStream('deflate');
  const w = ds.writable.getWriter();
  w.write(bytes); w.close();
  return new Response(ds.readable).arrayBuffer();
}
```

`DecompressionStream` exists in all current browsers and in Node.js 18+, so the same code runs in both. It does not handle encrypted PDFs, and a PDF that hides the embedded file dictionary inside a compressed object stream falls back to trying every small stream.

## Checking, not just displaying

Displaying is half the job. The questions people actually have are "is this a valid e-invoice?" and "do the numbers add up?". `check()` runs a plausibility check:

- mandatory fields (invoice number, date, seller address, VAT ID or tax number, delivery date)
- the arithmetic chain: sum of lines → net → VAT per rate → gross → amount due
- IBAN check digits (mod 97)
- profiles MINIMUM and BASIC WL, which carry no line items and do not count as an e-invoice in Germany
- the Leitweg-ID (buyer reference) that public-sector XRechnung requires

```js
const XR = require('xrechnung-reader');
const invoice = await XR.read(fs.readFileSync('invoice.pdf'));
XR.check(invoice, { lang: 'de' })
  .filter(f => f.level === 'error')
  .forEach(f => console.log(f.rule, f.message));
```

It is deliberately not a full schematron validation; for that there is the official [KoSIT validator](https://github.com/itplr-kosit/validator) (Java). The goal is catching the errors that cost money in bookkeeping: wrong totals, a missing VAT ID, a mistyped IBAN.

There is also a CLI:

```bash
npx xrechnung-reader invoice.pdf
```

## Try it

- Library: [github.com/looksgoods/xrechnung-reader](https://github.com/looksgoods/xrechnung-reader) · `npm i xrechnung-reader`
- Web viewer (German, no upload): [looksgoods.de/e-rechnung-viewer](https://looksgoods.de/e-rechnung-viewer/)

Issues and pull requests with real-world invoices that break it are very welcome (please anonymize them first).
