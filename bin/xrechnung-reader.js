#!/usr/bin/env node
'use strict';
// Usage: xrechnung-reader <invoice.xml|invoice.pdf> [--json]
const fs = require('node:fs');
const XR = require('../src/xrechnung-reader.js');
const file = process.argv[2];
if (!file) { console.error('Usage: xrechnung-reader <invoice.xml|invoice.pdf> [--json]'); process.exit(2); }
XR.read(new Uint8Array(fs.readFileSync(file))).then((inv) => {
  const findings = XR.check(inv);
  if (process.argv.includes('--json')) { console.log(JSON.stringify({ invoice: inv, findings }, null, 2)); }
  else {
    const t = inv.totals;
    console.log(`${XR.CODES.documentType[inv.typeCode] || 'Invoice'} ${inv.number} (${inv.syntax}) ${inv.issueDate}`);
    console.log(`Seller: ${inv.seller && inv.seller.name}  Buyer: ${inv.buyer && inv.buyer.name}`);
    console.log(`Net ${t.net}  VAT ${t.tax}  Gross ${t.gross}  Due ${t.due} ${inv.currency}`);
    for (const f of findings) if (f.level !== 'ok') console.log(`[${f.level}] ${f.rule}: ${f.message}`);
  }
  process.exit(findings.some((f) => f.level === 'error') ? 1 : 0);
}).catch((e) => { console.error(e.message); process.exit(2); });
