/*!
 * xrechnung-reader – reads German/EU e-invoices (XRechnung UBL + CII, ZUGFeRD 2.x / Factur-X PDF)
 * and runs a plausibility check of the mandatory fields and totals (EN 16931 business terms).
 * Runs in the browser and in Node.js >= 18. No network access, no dependencies in the browser.
 * MIT License – (c) 2026 Looks Einkaufs & Verwaltungs GmbH – https://looksgoods.de/e-rechnung-viewer/
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.XRechnungReader = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ---------- DOM helpers (work with browser DOM and @xmldom/xmldom) ---------- */
  function children(el, name) {
    var r = []; if (!el) return r;
    for (var n = el.firstChild; n; n = n.nextSibling) if (n.nodeType === 1 && n.localName === name) r.push(n);
    return r;
  }
  function node(el, path) {
    if (!el) return null; var parts = path.split('/'), cur = el;
    for (var i = 0; i < parts.length; i++) { cur = children(cur, parts[i])[0]; if (!cur) return null; }
    return cur;
  }
  function all(el, path) {
    if (!el) return []; var set = [el];
    path.split('/').forEach(function (p) { var n = []; set.forEach(function (m) { n = n.concat(children(m, p)); }); set = n; });
    return set;
  }
  function text(el, path) { var k = path ? node(el, path) : el; return k ? String(k.textContent).trim() : ''; }
  function num(s) { if (s === '' || s == null) return null; var n = parseFloat(s); return isNaN(n) ? null : n; }
  function isoDate(s) { s = (s || '').trim(); var m = /^(\d{4})-?(\d{2})-?(\d{2})/.exec(s); return m ? m[1] + '-' + m[2] + '-' + m[3] : (s || null); }
  function round2(n) { return Math.round(n * 100) / 100; }
  function attr(el, name) { return el && el.getAttribute ? (el.getAttribute(name) || '') : ''; }

  /* ---------- Code lists (UNTDID 1001, 5305, 4461; UN/ECE Rec. 20 subset) ---------- */
  var CODES = {
    documentType: { '380': 'Invoice', '381': 'Credit note', '384': 'Corrected invoice', '326': 'Partial invoice', '389': 'Self-billed invoice', '386': 'Prepayment invoice', '875': 'Partial construction invoice', '876': 'Partial final construction invoice', '877': 'Final construction invoice' },
    taxCategory: { S: 'Standard rate', Z: 'Zero rated', E: 'Exempt', AE: 'Reverse charge', K: 'Intra-community supply', G: 'Export outside the EU', O: 'Not subject to VAT', L: 'Canary Islands', M: 'Ceuta/Melilla' },
    paymentMeans: { '1': 'Not defined', '10': 'Cash', '20': 'Cheque', '30': 'Credit transfer', '31': 'Debit transfer', '42': 'Payment to bank account', '48': 'Bank card', '49': 'Direct debit', '54': 'Credit card', '55': 'Debit card', '57': 'Standing agreement', '58': 'SEPA credit transfer', '59': 'SEPA direct debit', '68': 'Online payment', '97': 'Clearing between partners' },
    unit: { C62: 'piece', H87: 'piece', XPP: 'piece', EA: 'each', KGM: 'kg', GRM: 'g', LTR: 'l', MLT: 'ml', MTR: 'm', MTK: 'm²', MTQ: 'm³', HUR: 'hour', MIN: 'minute', DAY: 'day', WEE: 'week', MON: 'month', ANN: 'year', LS: 'lump sum', SET: 'set', XBX: 'box', XCT: 'carton', XCR: 'crate', XPK: 'pack', XBO: 'bottle', KMT: 'km', TNE: 't', KWH: 'kWh', P1: '%' }
  };

  function ibanValid(iban) {
    var s = (iban || '').replace(/\s/g, '').toUpperCase();
    if (!/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(s)) return false;
    s = s.slice(4) + s.slice(0, 4);
    var r = 0;
    for (var i = 0; i < s.length; i++) { var c = s.charCodeAt(i), v = c >= 65 ? String(c - 55) : s[i]; for (var j = 0; j < v.length; j++) r = (r * 10 + (+v[j])) % 97; }
    return r === 1;
  }

  // Leitweg-ID (KoSIT format spec): coarse address 2-12 digits, optional fine address up to 30 alphanumerics, check digits ISO 7064 mod 97-10.
  var LEITWEG = /^\d{2,12}(-[A-Za-z0-9]{1,30})?-\d{2}$/;
  function leitwegId(id) {
    var s = String(id || '').trim();
    if (!LEITWEG.test(s)) return { format: false, valid: false };
    var raw = s.replace(/-/g, '').toUpperCase(), body = raw.slice(0, -2), r = 0;
    for (var i = 0; i < body.length; i++) { var v = String(parseInt(body[i], 36)); for (var j = 0; j < v.length; j++) r = (r * 10 + (+v[j])) % 97; }
    r = (r * 100) % 97;
    var cd = ('0' + (98 - r)).slice(-2);
    return { format: true, valid: cd === raw.slice(-2), checkDigits: cd };
  }

  /* ---------- PDF: find the embedded XML (ZUGFeRD 2.x / Factur-X) ---------- */
  function latin1(bytes) { var s = '', n = 0x8000; for (var i = 0; i < bytes.length; i += n) s += String.fromCharCode.apply(null, bytes.subarray(i, i + n)); return s; }
  function inflate(bytes) {
    if (typeof DecompressionStream === 'undefined') return Promise.reject(new Error('DecompressionStream not available (needs a current browser or Node.js >= 18).'));
    var ds = new DecompressionStream('deflate'), w = ds.writable.getWriter();
    w.write(bytes).catch(function () {}); w.close().catch(function () {});
    return new Response(ds.readable).arrayBuffer().then(function (b) { return new Uint8Array(b); });
  }
  function isPdf(bytes) { return bytes.length > 4 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46; }

  /**
   * Extracts the invoice XML embedded in a ZUGFeRD/Factur-X PDF.
   * @param {ArrayBuffer|Uint8Array} data PDF bytes
   * @returns {Promise<string|null>} XML text, or null if the PDF contains no e-invoice
   */
  function extractXmlFromPdf(data) {
    var bytes = data instanceof Uint8Array ? data : new Uint8Array(data), s = latin1(bytes);
    if (/\/Encrypt\s/.test(s)) return Promise.reject(new Error('The PDF is encrypted; embedded invoice data cannot be read.'));
    var re = /\d+\s+\d+\s+obj\b([\s\S]{0,3000}?)\bstream\r?\n/g, m, cand = [];
    while ((m = re.exec(s))) {
      var dict = m[1], start = re.lastIndex, end = s.indexOf('endstream', start);
      if (end < 0) break;
      cand.push({ dict: dict, start: start, end: end, embedded: /\/EmbeddedFile\b/.test(dict) || /\/Subtype\s*\/(text#2Fxml|application#2Fxml)/i.test(dict) });
      re.lastIndex = end;
    }
    var queue = cand.filter(function (k) { return k.embedded; });
    if (!queue.length) queue = cand.filter(function (k) { return k.end - k.start < 3e6; });
    var i = 0;
    function next() {
      if (i >= queue.length) return Promise.resolve(null);
      var k = queue[i++], e2 = k.end;
      while (e2 > k.start && k.end - e2 < 2 && (bytes[e2 - 1] === 10 || bytes[e2 - 1] === 13)) e2--;
      var raw = bytes.subarray(k.start, e2), full = bytes.subarray(k.start, k.end);
      var p = /\/FlateDecode/.test(k.dict) ? inflate(raw).catch(function () { return inflate(full); }).catch(function () { return null; }) : Promise.resolve(raw);
      return p.then(function (b) {
        if (b) {
          var t = new TextDecoder('utf-8').decode(b).replace(/^﻿/, '');
          if (/CrossIndustryInvoice|<(\w+:)?(Invoice|CreditNote)[\s>]/.test(t) && t.indexOf('<') > -1) return t.slice(t.indexOf('<'));
        }
        return next();
      });
    }
    return next();
  }

  /* ---------- CII (ZUGFeRD 2.x, Factur-X, XRechnung CII) ---------- */
  function partyCII(p) {
    if (!p) return null;
    var vatId = '', taxNumber = '';
    all(p, 'SpecifiedTaxRegistration/ID').forEach(function (r) { var sc = attr(r, 'schemeID'); if (sc === 'VA') vatId = text(r); else if (sc === 'FC') taxNumber = text(r); });
    var a = node(p, 'PostalTradeAddress');
    return {
      id: text(p, 'ID'), name: text(p, 'Name'), tradingName: text(p, 'SpecifiedLegalOrganization/TradingBusinessName'),
      street: [text(a, 'LineOne'), text(a, 'LineTwo'), text(a, 'LineThree')].filter(Boolean).join(', '),
      postcode: text(a, 'PostcodeCode'), city: text(a, 'CityName'), country: text(a, 'CountryID'),
      vatId: vatId, taxNumber: taxNumber, legalRegistrationId: text(p, 'SpecifiedLegalOrganization/ID'),
      contactName: text(p, 'DefinedTradeContact/PersonName') || text(p, 'DefinedTradeContact/DepartmentName'),
      contactPhone: text(p, 'DefinedTradeContact/TelephoneUniversalCommunication/CompleteNumber'),
      contactEmail: text(p, 'DefinedTradeContact/EmailURIUniversalCommunication/URIID'),
      electronicAddress: text(p, 'URIUniversalCommunication/URIID')
    };
  }
  function readCII(r) {
    var tx = node(r, 'SupplyChainTradeTransaction');
    var ag = node(tx, 'ApplicableHeaderTradeAgreement'), de = node(tx, 'ApplicableHeaderTradeDelivery'), st = node(tx, 'ApplicableHeaderTradeSettlement');
    var cur = text(st, 'InvoiceCurrencyCode'), su = node(st, 'SpecifiedTradeSettlementHeaderMonetarySummation');
    var taxTotal = null; all(su, 'TaxTotalAmount').forEach(function (t) { var c = attr(t, 'currencyID'); if (taxTotal === null || !c || c === cur) taxTotal = num(text(t)); });
    return {
      syntax: 'CII', specification: text(r, 'ExchangedDocumentContext/GuidelineSpecifiedDocumentContextParameter/ID'),
      number: text(r, 'ExchangedDocument/ID'), typeCode: text(r, 'ExchangedDocument/TypeCode'), issueDate: isoDate(text(r, 'ExchangedDocument/IssueDateTime/DateTimeString')),
      notes: all(r, 'ExchangedDocument/IncludedNote').map(function (n) { return text(n, 'Content'); }).filter(Boolean),
      currency: cur, buyerReference: text(ag, 'BuyerReference'), orderReference: text(ag, 'BuyerOrderReferencedDocument/IssuerAssignedID'),
      contractReference: text(ag, 'ContractReferencedDocument/IssuerAssignedID'),
      seller: partyCII(node(ag, 'SellerTradeParty')), buyer: partyCII(node(ag, 'BuyerTradeParty')),
      deliveryDate: isoDate(text(de, 'ActualDeliverySupplyChainEvent/OccurrenceDateTime/DateTimeString')),
      period: { start: isoDate(text(st, 'BillingSpecifiedPeriod/StartDateTime/DateTimeString')), end: isoDate(text(st, 'BillingSpecifiedPeriod/EndDateTime/DateTimeString')) },
      dueDate: isoDate(text(st, 'SpecifiedTradePaymentTerms/DueDateDateTime/DateTimeString')),
      paymentTerms: all(st, 'SpecifiedTradePaymentTerms').map(function (t) { return text(t, 'Description'); }).filter(Boolean).join(' '),
      payment: all(st, 'SpecifiedTradeSettlementPaymentMeans').map(function (p) { return { code: text(p, 'TypeCode'), iban: text(p, 'PayeePartyCreditorFinancialAccount/IBANID') || text(p, 'PayerPartyDebtorFinancialAccount/IBANID'), accountName: text(p, 'PayeePartyCreditorFinancialAccount/AccountName'), bic: text(p, 'PayeeSpecifiedCreditorFinancialInstitution/BICID') }; }),
      allowancesCharges: all(st, 'SpecifiedTradeAllowanceCharge').map(function (z) { return { charge: text(z, 'ChargeIndicator/Indicator') === 'true', amount: num(text(z, 'ActualAmount')), reason: text(z, 'Reason'), taxRate: num(text(z, 'CategoryTradeTax/RateApplicablePercent')) }; }),
      taxes: all(st, 'ApplicableTradeTax').map(function (t) { return { category: text(t, 'CategoryCode'), rate: num(text(t, 'RateApplicablePercent')), base: num(text(t, 'BasisAmount')), amount: num(text(t, 'CalculatedAmount')), exemptionReason: text(t, 'ExemptionReason') }; }),
      totals: { lines: num(text(su, 'LineTotalAmount')), charges: num(text(su, 'ChargeTotalAmount')), allowances: num(text(su, 'AllowanceTotalAmount')), net: num(text(su, 'TaxBasisTotalAmount')), tax: taxTotal, gross: num(text(su, 'GrandTotalAmount')), prepaid: num(text(su, 'TotalPrepaidAmount')), rounding: num(text(su, 'RoundingAmount')), due: num(text(su, 'DuePayableAmount')) },
      lines: all(tx, 'IncludedSupplyChainTradeLineItem').map(function (l) {
        var q = node(l, 'SpecifiedLineTradeDelivery/BilledQuantity');
        return { id: text(l, 'AssociatedDocumentLineDocument/LineID'), name: text(l, 'SpecifiedTradeProduct/Name'), description: text(l, 'SpecifiedTradeProduct/Description'),
          itemId: text(l, 'SpecifiedTradeProduct/SellerAssignedID') || text(l, 'SpecifiedTradeProduct/GlobalID'),
          quantity: num(q && text(q)), unit: attr(q, 'unitCode'), price: num(text(l, 'SpecifiedLineTradeAgreement/NetPriceProductTradePrice/ChargeAmount')),
          priceBaseQuantity: num(text(l, 'SpecifiedLineTradeAgreement/NetPriceProductTradePrice/BasisQuantity')),
          taxRate: num(text(l, 'SpecifiedLineTradeSettlement/ApplicableTradeTax/RateApplicablePercent')), taxCategory: text(l, 'SpecifiedLineTradeSettlement/ApplicableTradeTax/CategoryCode'),
          net: num(text(l, 'SpecifiedLineTradeSettlement/SpecifiedTradeSettlementLineMonetarySummation/LineTotalAmount')) };
      }),
      attachments: all(ag, 'AdditionalReferencedDocument').map(function (d) { var b = node(d, 'AttachmentBinaryObject'); return b ? { filename: attr(b, 'filename') || text(d, 'IssuerAssignedID') || 'attachment', mimeCode: attr(b, 'mimeCode') || 'application/octet-stream', base64: text(b), description: text(d, 'Name') } : null; }).filter(Boolean)
    };
  }

  /* ---------- UBL (XRechnung UBL, Peppol BIS) ---------- */
  function partyUBL(p) {
    if (!p) return null;
    var vatId = '', taxNumber = '';
    all(p, 'PartyTaxScheme').forEach(function (t) { var id = text(t, 'CompanyID'); if (text(t, 'TaxScheme/ID') === 'VAT') vatId = id; else taxNumber = id; });
    var a = node(p, 'PostalAddress');
    return {
      id: text(p, 'PartyIdentification/ID'), name: text(p, 'PartyLegalEntity/RegistrationName') || text(p, 'PartyName/Name'), tradingName: text(p, 'PartyName/Name'),
      street: [text(a, 'StreetName'), text(a, 'AdditionalStreetName'), text(a, 'AddressLine/Line')].filter(Boolean).join(', '),
      postcode: text(a, 'PostalZone'), city: text(a, 'CityName'), country: text(a, 'Country/IdentificationCode'),
      vatId: vatId, taxNumber: taxNumber, legalRegistrationId: text(p, 'PartyLegalEntity/CompanyID'),
      contactName: text(p, 'Contact/Name'), contactPhone: text(p, 'Contact/Telephone'), contactEmail: text(p, 'Contact/ElectronicMail'), electronicAddress: text(p, 'EndpointID')
    };
  }
  function readUBL(r) {
    var credit = r.localName === 'CreditNote', cur = text(r, 'DocumentCurrencyCode'), lm = node(r, 'LegalMonetaryTotal');
    var taxTotal = null, taxes = [];
    all(r, 'TaxTotal').forEach(function (t) {
      var b = node(t, 'TaxAmount'); if (b && (!attr(b, 'currencyID') || attr(b, 'currencyID') === cur)) taxTotal = num(text(b));
      all(t, 'TaxSubtotal').forEach(function (s) { taxes.push({ category: text(s, 'TaxCategory/ID'), rate: num(text(s, 'TaxCategory/Percent')), base: num(text(s, 'TaxableAmount')), amount: num(text(s, 'TaxAmount')), exemptionReason: text(s, 'TaxCategory/TaxExemptionReason') }); });
    });
    var qtyTag = credit ? 'CreditedQuantity' : 'InvoicedQuantity';
    return {
      syntax: 'UBL', specification: text(r, 'CustomizationID'), number: text(r, 'ID'),
      typeCode: text(r, credit ? 'CreditNoteTypeCode' : 'InvoiceTypeCode') || (credit ? '381' : '380'), issueDate: isoDate(text(r, 'IssueDate')),
      notes: children(r, 'Note').map(function (n) { return text(n); }).filter(Boolean),
      currency: cur, buyerReference: text(r, 'BuyerReference'), orderReference: text(r, 'OrderReference/ID'), contractReference: text(r, 'ContractDocumentReference/ID'),
      seller: partyUBL(node(r, 'AccountingSupplierParty/Party')), buyer: partyUBL(node(r, 'AccountingCustomerParty/Party')),
      deliveryDate: isoDate(text(r, 'Delivery/ActualDeliveryDate')), period: { start: isoDate(text(r, 'InvoicePeriod/StartDate')), end: isoDate(text(r, 'InvoicePeriod/EndDate')) },
      dueDate: isoDate(text(r, 'DueDate') || text(r, 'PaymentMeans/PaymentDueDate')),
      paymentTerms: children(node(r, 'PaymentTerms'), 'Note').map(function (n) { return text(n); }).join(' '),
      payment: all(r, 'PaymentMeans').map(function (p) { return { code: text(p, 'PaymentMeansCode'), iban: text(p, 'PayeeFinancialAccount/ID') || text(p, 'PaymentMandate/PayerFinancialAccount/ID'), accountName: text(p, 'PayeeFinancialAccount/Name'), bic: text(p, 'PayeeFinancialAccount/FinancialInstitutionBranch/ID') }; }),
      allowancesCharges: children(r, 'AllowanceCharge').map(function (z) { return { charge: text(z, 'ChargeIndicator') === 'true', amount: num(text(z, 'Amount')), reason: text(z, 'AllowanceChargeReason'), taxRate: num(text(z, 'TaxCategory/Percent')) }; }),
      taxes: taxes,
      totals: { lines: num(text(lm, 'LineExtensionAmount')), charges: num(text(lm, 'ChargeTotalAmount')), allowances: num(text(lm, 'AllowanceTotalAmount')), net: num(text(lm, 'TaxExclusiveAmount')), tax: taxTotal, gross: num(text(lm, 'TaxInclusiveAmount')), prepaid: num(text(lm, 'PrepaidAmount')), rounding: num(text(lm, 'PayableRoundingAmount')), due: num(text(lm, 'PayableAmount')) },
      lines: children(r, credit ? 'CreditNoteLine' : 'InvoiceLine').map(function (l) {
        var q = node(l, qtyTag);
        return { id: text(l, 'ID'), name: text(l, 'Item/Name'), description: text(l, 'Item/Description'),
          itemId: text(l, 'Item/SellersItemIdentification/ID') || text(l, 'Item/StandardItemIdentification/ID'),
          quantity: num(q && text(q)), unit: attr(q, 'unitCode'), price: num(text(l, 'Price/PriceAmount')), priceBaseQuantity: num(text(l, 'Price/BaseQuantity')),
          taxRate: num(text(l, 'Item/ClassifiedTaxCategory/Percent')), taxCategory: text(l, 'Item/ClassifiedTaxCategory/ID'), net: num(text(l, 'LineExtensionAmount')) };
      }),
      attachments: all(r, 'AdditionalDocumentReference').map(function (d) { var b = node(d, 'Attachment/EmbeddedDocumentBinaryObject'); return b ? { filename: attr(b, 'filename') || text(d, 'ID') || 'attachment', mimeCode: attr(b, 'mimeCode') || 'application/octet-stream', base64: text(b), description: text(d, 'DocumentDescription') } : null; }).filter(Boolean)
    };
  }

  function InvoiceError(code, message) { var e = new Error(message); e.code = code; return e; }

  /**
   * Parses invoice XML (XRechnung UBL/CII, ZUGFeRD 2.x, Factur-X).
   * @param {string} xml
   * @param {{DOMParser?: Function}} [options] pass a DOMParser in Node.js, e.g. require('@xmldom/xmldom').DOMParser
   * @returns {object} normalized invoice
   */
  function parseXml(xml, options) {
    var DP = (options && options.DOMParser) || (typeof DOMParser !== 'undefined' ? DOMParser : null);
    if (!DP && typeof module === 'object' && typeof require === 'function') { try { DP = require('@xmldom/xmldom').DOMParser; } catch (e) { /* not installed */ } }
    if (!DP) throw InvoiceError('NO_DOMPARSER', 'No DOMParser available. In Node.js pass { DOMParser: require("@xmldom/xmldom").DOMParser }.');
    var errors = [], doc;
    try {
      doc = new DP({ onError: function (level, msg) { if (level !== 'warning') errors.push(msg); } })
        .parseFromString(String(xml).replace(/^﻿/, ''), 'application/xml');
    } catch (e) { errors.push(e && e.message); }
    if (!doc || !doc.documentElement || errors.length || doc.getElementsByTagName('parsererror').length) throw InvoiceError('INVALID_XML', 'The file is not well-formed XML.');
    var r = doc.documentElement, w = r.localName;
    if (w === 'CrossIndustryInvoice') return readCII(r);
    if (w === 'Invoice' || w === 'CreditNote') return readUBL(r);
    if (w === 'SCRDMCCBDACIOMessageStructure' || w === 'CrossIndustryDocument') throw InvoiceError('ZUGFERD_1', 'This is ZUGFeRD 1.0, which no longer counts as an e-invoice in Germany since 2025.');
    throw InvoiceError('UNKNOWN_FORMAT', 'Unknown format (' + w + '). Expected XRechnung, ZUGFeRD or Factur-X.');
  }

  /**
   * Reads XML text or PDF bytes and returns the normalized invoice.
   * @param {string|ArrayBuffer|Uint8Array} input
   * @param {{DOMParser?: Function}} [options]
   * @returns {Promise<object>}
   */
  function read(input, options) {
    if (typeof input === 'string') return Promise.resolve().then(function () { return parseXml(input, options); });
    var bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    if (isPdf(bytes)) return extractXmlFromPdf(bytes).then(function (x) {
      if (!x) throw InvoiceError('NO_EMBEDDED_XML', 'The PDF contains no embedded ZUGFeRD/Factur-X XML. A plain PDF invoice is not an e-invoice.');
      return parseXml(x, options);
    });
    return Promise.resolve().then(function () { return parseXml(new TextDecoder('utf-8').decode(bytes), options); });
  }

  /* ---------- Messages (en, de) ---------- */
  function f2(n, lang) { return lang === 'de' ? n.toFixed(2).replace('.', ',') : n.toFixed(2); }
  var MSG = {
    en: {
      present: function (p) { return p.name + ' present'; }, missing: function (p) { return p.name + ' missing'; },
      specBad: function (p) { return 'Profile ' + p.spec + ' (MINIMUM/BASIC WL) has no invoice lines and is not a valid e-invoice under § 14 UStG.'; },
      specOk: function (p) { return 'Specification identifier: ' + p.spec; }, specNone: function () { return 'No specification identifier'; },
      taxIdOk: function () { return 'Seller VAT ID or tax number present'; }, taxIdNone: function () { return 'Neither seller VAT ID nor tax number (§ 14 (4) UStG)'; },
      sellerIdNone: function () { return 'No seller identifier (BT-29), legal registration (BT-30) or VAT ID (BT-31)'; },
      dateOk: function () { return 'Delivery date or invoicing period present'; }, dateNone: function () { return 'No delivery date (required by § 14 UStG unless it equals the issue date and the invoice says so)'; },
      noLines: function () { return 'No invoice lines'; }, lineNoName: function (p) { return p.n + ' line(s) without item name'; }, linesOk: function (p) { return p.n + ' line(s) with item name'; },
      refOk: function (p) { return 'Buyer reference / Leitweg-ID: ' + p.ref; }, refNone: function (p) { return 'No buyer reference / Leitweg-ID' + (p.xr ? ' (mandatory in XRechnung)' : ''); },
      calc: function (p) { return p.what + ': calculated ' + p.calc + ', stated ' + p.stated; },
      vatLine: function (p) { return 'VAT ' + p.rate + ' %: ' + p.base + ' × ' + p.rate + ' % = ' + p.calc + ', stated ' + p.stated; },
      exemptNone: function (p) { return 'Tax category ' + p.cat + ' without exemption reason'; }, vatOk: function () { return 'VAT amounts per rate are correct'; },
      vatNone: function () { return 'No VAT breakdown'; }, vatSum: function (p) { return 'Sum of VAT amounts ' + p.calc + ' differs from VAT total ' + p.stated; },
      leitweg: function (p) { return p.ok ? 'Leitweg-ID check digits valid' : 'Leitweg-ID ' + p.ref + ': check digits should be ' + p.cd; },
      iban: function (p) { return 'IBAN check digits ' + (p.ok ? 'valid' : 'INVALID') + ': ' + p.iban; },
      small: function () { return 'Gross amount up to 250 EUR: small-amount invoice, no e-invoice required'; },
      names: { number: 'Invoice number', date: 'Issue date', currency: 'Currency', seller: 'Seller name', sellerAddr: 'Complete seller address', buyer: 'Buyer name', buyerAddr: 'Complete buyer address', contact: 'Seller contact', sellerEaddr: 'Seller electronic address', buyerEaddr: 'Buyer electronic address', lines: 'Sum of line net amounts', net: 'Net total', gross: 'Gross total', due: 'Amount due' }
    },
    de: {
      present: function (p) { return p.name + ' vorhanden'; }, missing: function (p) { return p.name + ' fehlt'; },
      specBad: function (p) { return 'Profil ' + p.spec + ': MINIMUM und BASIC WL enthalten keine Rechnungspositionen und gelten nicht als E-Rechnung nach § 14 UStG.'; },
      specOk: function (p) { return 'Profil erkannt: ' + p.spec; }, specNone: function () { return 'Keine Profilangabe gefunden'; },
      taxIdOk: function () { return 'Steuernummer oder USt-IdNr. des Verkäufers vorhanden'; }, taxIdNone: function () { return 'Weder USt-IdNr. noch Steuernummer des Verkäufers angegeben (§ 14 Abs. 4 UStG)'; },
      sellerIdNone: function () { return 'Keine Kennung des Verkäufers: Es fehlen Verkäuferkennung (BT-29), Registernummer (BT-30) und USt-IdNr. (BT-31)'; },
      dateOk: function () { return 'Leistungsdatum oder Leistungszeitraum angegeben'; }, dateNone: function () { return 'Kein Leistungsdatum angegeben. Nach § 14 UStG Pflicht, außer es steht ausdrücklich, dass es dem Rechnungsdatum entspricht.'; },
      noLines: function () { return 'Keine Rechnungspositionen enthalten'; }, lineNoName: function (p) { return p.n + ' Position(en) ohne Bezeichnung'; }, linesOk: function (p) { return p.n + ' Position(en) mit Bezeichnung'; },
      refOk: function (p) { return 'Käuferreferenz / Leitweg-ID: ' + p.ref; }, refNone: function (p) { return 'Keine Käuferreferenz bzw. Leitweg-ID' + (p.xr ? ', bei XRechnung Pflicht' : ''); },
      calc: function (p) { return p.what + ': errechnet ' + p.calc + ', angegeben ' + p.stated; },
      vatLine: function (p) { return 'Steuer ' + p.rate + ' %: ' + p.base + ' × ' + p.rate + ' % ergibt ' + p.calc + ', angegeben ' + p.stated; },
      exemptNone: function (p) { return 'Steuerkategorie ' + p.cat + ' ohne Befreiungsgrund'; }, vatOk: function () { return 'Steuerbeträge je Steuersatz stimmen'; },
      vatNone: function () { return 'Keine Aufschlüsselung der Umsatzsteuer'; }, vatSum: function (p) { return 'Summe der Steuerbeträge ' + p.calc + ' weicht vom Steuerbetrag ' + p.stated + ' ab'; },
      leitweg: function (p) { return p.ok ? 'Prüfziffer der Leitweg-ID korrekt' : 'Leitweg-ID ' + p.ref + ': Die Prüfziffer müsste ' + p.cd + ' lauten. Beim Auftraggeber nachfragen.'; },
      iban: function (p) { return p.ok ? 'IBAN-Prüfziffer korrekt: ' + p.iban : 'IBAN ' + p.iban + ' hat eine falsche Prüfziffer. Vor dem Überweisen beim Lieferanten nachfragen.'; },
      small: function () { return 'Bruttobetrag bis 250 €: Kleinbetragsrechnung, für die keine E-Rechnung vorgeschrieben ist.'; },
      names: { number: 'Rechnungsnummer', date: 'Rechnungsdatum', currency: 'Währung', seller: 'Name des Verkäufers', sellerAddr: 'Vollständige Anschrift des Verkäufers', buyer: 'Name des Käufers', buyerAddr: 'Vollständige Anschrift des Käufers', contact: 'Kontaktangaben des Verkäufers', sellerEaddr: 'Elektronische Adresse des Verkäufers', buyerEaddr: 'Elektronische Adresse des Käufers', lines: 'Summe der Positionen', net: 'Nettobetrag', gross: 'Bruttobetrag', due: 'Zahlbetrag' }
    }
  };

  /**
   * Plausibility check of mandatory fields and arithmetic (subset of EN 16931 / § 14 UStG).
   * Not a replacement for the official KoSIT validator.
   * @param {object} inv invoice from parseXml()/read()
   * @param {{lang?: 'en'|'de'}} [options] message language, default 'en'
   * @returns {{level:'ok'|'warning'|'error', rule:string, message:string}[]}
   */
  function check(inv, options) {
    var lang = options && options.lang === 'de' ? 'de' : 'en', M = MSG[lang], N = M.names;
    var out = [], s = inv.totals, cur = inv.currency;
    function add(level, rule, message) { out.push({ level: level, rule: rule, message: message }); }
    function field(v, rule, key, severity) { if (v) add('ok', rule, M.present({ name: N[key] })); else add(severity || 'error', rule, M.missing({ name: N[key] })); }
    function cmp(rule, key, calc, stated) { add(Math.abs(calc - stated) < 0.011 ? 'ok' : 'error', rule, M.calc({ what: N[key], calc: f2(calc, lang), stated: f2(stated, lang) })); }
    var spec = (inv.specification || '').toLowerCase();
    if (/minimum|basicwl/.test(spec)) add('error', 'BT-24', M.specBad({ spec: inv.specification }));
    else if (spec) add('ok', 'BT-24', M.specOk({ spec: inv.specification }));
    else add('warning', 'BT-24', M.specNone());
    field(inv.number, 'BT-1', 'number'); field(inv.issueDate, 'BT-2', 'date'); field(cur, 'BT-5', 'currency');
    var v = inv.seller || {}, k = inv.buyer || {};
    field(v.name, 'BT-27', 'seller'); field(v.street && v.postcode && v.city, 'BG-5', 'sellerAddr');
    if (v.vatId || v.taxNumber) add('ok', 'BT-31/BT-32', M.taxIdOk());
    else if (inv.taxes.some(function (t) { return t.category === 'S'; }) || !inv.taxes.length) add('error', 'BT-31/BT-32', M.taxIdNone());
    if (!(v.id || v.legalRegistrationId || v.vatId)) add('error', 'BR-CO-26', M.sellerIdNone());
    field(k.name, 'BT-44', 'buyer'); field(k.street && k.postcode && k.city, 'BG-8', 'buyerAddr', 'warning');
    if (inv.deliveryDate || inv.period.start) add('ok', 'BT-72/BG-14', M.dateOk()); else add('warning', 'BT-72', M.dateNone());
    if (!inv.lines.length) add('error', 'BG-25', M.noLines());
    else { var noName = inv.lines.filter(function (l) { return !l.name; }).length; if (noName) add('error', 'BT-153', M.lineNoName({ n: noName })); else add('ok', 'BT-153', M.linesOk({ n: inv.lines.length })); }
    var xr = /xrechnung/.test(spec);
    if (inv.buyerReference) add('ok', 'BT-10', M.refOk({ ref: inv.buyerReference })); else add(xr ? 'error' : 'warning', 'BT-10', M.refNone({ xr: xr }));
    var lw = leitwegId(inv.buyerReference);
    if (lw.format) add(lw.valid ? 'ok' : (xr ? 'error' : 'warning'), 'BT-10', M.leitweg({ ok: lw.valid, ref: inv.buyerReference, cd: lw.checkDigits }));
    if (xr) { field(v.contactName || v.contactPhone || v.contactEmail, 'BG-6', 'contact'); field(v.electronicAddress, 'BT-34', 'sellerEaddr'); field(k.electronicAddress, 'BT-49', 'buyerEaddr'); }
    if (s.lines != null) cmp('BT-106', 'lines', round2(inv.lines.reduce(function (a, l) { return a + (l.net || 0); }, 0)), s.lines);
    var allow = inv.allowancesCharges.filter(function (z) { return !z.charge; }).reduce(function (a, z) { return a + (z.amount || 0); }, 0);
    var charge = inv.allowancesCharges.filter(function (z) { return z.charge; }).reduce(function (a, z) { return a + (z.amount || 0); }, 0);
    if (s.lines != null && s.net != null) cmp('BT-109', 'net', round2(s.lines - allow + charge), s.net);
    var taxErr = 0;
    inv.taxes.forEach(function (t) {
      if (t.base != null && t.rate != null && t.amount != null && Math.abs(round2(t.base * t.rate / 100) - t.amount) > 0.011) { taxErr++; add('error', 'BT-117', M.vatLine({ rate: t.rate, base: f2(t.base, lang), calc: f2(round2(t.base * t.rate / 100), lang), stated: f2(t.amount, lang) })); }
      if (t.category && t.category !== 'S' && t.category !== 'Z' && !t.exemptionReason) add('warning', 'BT-120', M.exemptNone({ cat: t.category }));
    });
    if (inv.taxes.length && !taxErr) add('ok', 'BT-117', M.vatOk());
    if (!inv.taxes.length) add('error', 'BG-23', M.vatNone());
    var taxSum = round2(inv.taxes.reduce(function (a, t) { return a + (t.amount || 0); }, 0));
    if (s.tax != null && inv.taxes.length && Math.abs(taxSum - s.tax) > 0.011) add('error', 'BT-110', M.vatSum({ calc: f2(taxSum, lang), stated: f2(s.tax, lang) }));
    if (s.net != null && s.gross != null) cmp('BT-112', 'gross', round2(s.net + (s.tax || 0)), s.gross);
    if (s.gross != null && s.due != null) cmp('BT-115', 'due', round2(s.gross - (s.prepaid || 0) + (s.rounding || 0)), s.due);
    inv.payment.forEach(function (p) { if (p.iban) { var ok = ibanValid(p.iban); add(ok ? 'ok' : 'error', 'BT-84', M.iban({ ok: ok, iban: p.iban })); } });
    if (s.gross != null && s.gross <= 250 && cur === 'EUR') add('warning', '§ 33 UStDV', M.small());
    return out;
  }

  return { read: read, parseXml: parseXml, extractXmlFromPdf: extractXmlFromPdf, check: check, ibanValid: ibanValid, leitwegId: leitwegId, CODES: CODES, version: '0.1.0' };
}));
