// Safe loader for a restaurant / hotel website: validates URLs, blocks private networks,
// follows a few relevant first-party links, and extracts readable text plus key facts.
import dns from 'node:dns';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import * as cheerio from 'cheerio';

const LIMITS = {
  perRequestMs: 8000,
  totalMs: 25000,
  maxBytes: 1_500_000,
  maxRedirects: 4,
  maxLinkedPages: 5,
  maxCharsPerPage: 7000,
  maxCharsTotal: 26000,
  minReadableChars: 350,
};

// Tests only: allow loopback fixtures. Never set this in normal use.
const allowPrivate = () => process.env.PRACTICE_ROOM_ALLOW_PRIVATE_URLS === '1';

export class SiteError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// ---------- URL / address safety ----------
const blocked = new net.BlockList();
[
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
].forEach(([a, p]) => blocked.addSubnet(a, p, 'ipv4'));
[['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['2001:db8::', 32], ['64:ff9b::', 96], ['100::', 64]]
  .forEach(([a, p]) => blocked.addSubnet(a, p, 'ipv6'));

export function isPrivateAddress(ip) {
  let addr = ip;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(addr);
  if (mapped) addr = mapped[1];
  const fam = net.isIP(addr);
  if (!fam) return true; // unparseable → refuse
  return blocked.check(addr, fam === 4 ? 'ipv4' : 'ipv6');
}

export function validateUrl(input) {
  let raw = String(input || '').trim();
  if (!raw) throw new SiteError('invalid_url', 'Paste a website address first.');
  if (raw.length > 2000) throw new SiteError('invalid_url', 'That address is too long.');
  if (!/^[a-z][a-z0-9+.-]*:/i.test(raw)) raw = 'https://' + raw;
  let u;
  try { u = new URL(raw); } catch { throw new SiteError('invalid_url', 'That does not look like a valid web address.'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new SiteError('invalid_url', 'Only http(s) website addresses are supported.');
  if (u.username || u.password) throw new SiteError('invalid_url', 'Addresses with a username or password are not allowed.');
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || (!host.includes('.') && !net.isIP(host) && !allowPrivate())) throw new SiteError('invalid_url', 'Please use a full public website address (e.g. https://example.com).');
  if (!allowPrivate()) {
    if (u.port && u.port !== '80' && u.port !== '443') throw new SiteError('blocked', 'Only the standard web ports (80/443) are allowed.');
    if (/(^|\.)(localhost|local|internal|lan|home|corp|intranet)$/.test(host)) throw new SiteError('blocked', 'Private or local addresses are not allowed.');
    if (net.isIP(host) && isPrivateAddress(host)) throw new SiteError('blocked', 'Private or local network addresses are not allowed.');
  }
  u.hash = '';
  return u;
}

// Checked at connect time, so DNS answers that point to private ranges are refused (also defeats DNS rebinding).
function safeLookup(hostname, options, cb) {
  if (typeof options === 'function') { cb = options; options = {}; }
  dns.lookup(hostname, { all: true, verbatim: true }, (err, addrs) => {
    if (err) return cb(err);
    if (!allowPrivate() && addrs.some((a) => isPrivateAddress(a.address))) {
      return cb(new SiteError('blocked', 'That address resolves to a private network and is not allowed.'));
    }
    if (options && options.all) return cb(null, addrs);
    cb(null, addrs[0].address, addrs[0].family);
  });
}

function requestOnce(u, deadline) {
  return new Promise((resolve, reject) => {
    const lib = u.protocol === 'https:' ? https : http;
    const remaining = Math.max(500, Math.min(LIMITS.perRequestMs, deadline - Date.now()));
    const req = lib.request({
      protocol: u.protocol, hostname: u.hostname.replace(/^\[|\]$/g, ''), port: u.port || undefined,
      path: u.pathname + u.search, method: 'GET', lookup: safeLookup, timeout: remaining,
      headers: {
        'user-agent': 'PracticeRoomBot/0.1 (user-initiated page read for a speaking-practice tool)',
        accept: 'text/html,application/xhtml+xml,text/plain;q=0.8',
        'accept-language': 'en,ka;q=0.8',
        'accept-encoding': 'gzip, deflate, br',
      },
    }, (res) => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400 && res.headers.location) { res.resume(); return resolve({ redirect: res.headers.location, status }); }
      if (status < 200 || status >= 300) { res.resume(); return reject(new SiteError('http_error', `The website answered with HTTP ${status}.`)); }
      const type = String(res.headers['content-type'] || '').toLowerCase();
      if (type && !/(text\/html|application\/xhtml|text\/plain)/.test(type)) { res.resume(); return reject(new SiteError('unsupported', `That link is not a readable web page (${type.split(';')[0]}).`)); }
      const enc = String(res.headers['content-encoding'] || '').toLowerCase();
      let stream = res;
      if (enc === 'gzip') stream = res.pipe(zlib.createGunzip());
      else if (enc === 'deflate') stream = res.pipe(zlib.createInflate());
      else if (enc === 'br') stream = res.pipe(zlib.createBrotliDecompress());
      const chunks = []; let size = 0;
      stream.on('data', (c) => {
        size += c.length;
        if (size > LIMITS.maxBytes) { req.destroy(new SiteError('too_large', 'The page is too large to read.')); return; }
        chunks.push(c);
      });
      stream.on('end', () => resolve({ html: Buffer.concat(chunks).toString('utf8'), status }));
      stream.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new SiteError('timeout', 'The website took too long to respond.')));
    req.on('error', (e) => reject(e instanceof SiteError ? e : new SiteError(e.code === 'ENOTFOUND' ? 'not_found' : 'network', e.code === 'ENOTFOUND' ? 'That website address could not be found.' : `Could not reach the website (${e.code || e.message}).`)));
    req.end();
  });
}

export async function fetchPage(startUrl, deadline) {
  let u = validateUrl(startUrl);
  for (let hop = 0; hop <= LIMITS.maxRedirects; hop++) {
    if (Date.now() > deadline) throw new SiteError('timeout', 'Loading the website took too long.');
    const r = await requestOnce(u, deadline);
    if (r.redirect) {
      u = validateUrl(new URL(r.redirect, u).toString()); // every redirect target is re-validated
      continue;
    }
    return { url: u.toString(), html: r.html };
  }
  throw new SiteError('too_many_redirects', 'The website redirected too many times.');
}

// ---------- extraction ----------
const BOILERPLATE = /^(accept( all)?( cookies)?|cookie(s)? (settings|policy)|skip to (main )?content|menu|close|open|search|log ?in|sign ?up|subscribe|©.*|all rights reserved.*|privacy policy|terms( of (use|service))?)$/i;

function cleanLines(text) {
  const out = [];
  let prev = '';
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\s+/g, ' ').trim();
    if (line.length < 2 || BOILERPLATE.test(line) || line === prev) continue;
    out.push(line); prev = line;
  }
  return out;
}

function extractJsonLd($) {
  const facts = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    let data; try { data = JSON.parse($(el).contents().text()); } catch { return; }
    const nodes = Array.isArray(data) ? data : data['@graph'] ? data['@graph'] : [data];
    for (const n of nodes) {
      if (!n || typeof n !== 'object') continue;
      const t = [].concat(n['@type'] || []).join(',');
      if (!/Restaurant|Hotel|LodgingBusiness|FoodEstablishment|Cafe|BarOrPub|Menu|Resort|BedAndBreakfast|Hostel|Motel/i.test(t)) continue;
      const add = (k, v) => { if (v) facts.push(`${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`.slice(0, 300)); };
      add('Name', n.name); add('Type', t); add('Cuisine', [].concat(n.servesCuisine || []).join(', '));
      add('Price range', n.priceRange); add('Phone', n.telephone);
      if (n.address && typeof n.address === 'object') add('Address', [n.address.streetAddress, n.address.addressLocality, n.address.addressCountry].filter(Boolean).join(', '));
      [].concat(n.openingHours || []).forEach((h) => add('Opening hours', h));
      [].concat(n.openingHoursSpecification || []).forEach((h) => add('Opening hours', `${[].concat(h.dayOfWeek || []).join('/')} ${h.opens || ''}-${h.closes || ''}`));
      add('Check-in time', n.checkinTime); add('Check-out time', n.checkoutTime);
      [].concat(n.amenityFeature || []).slice(0, 15).forEach((a) => add('Amenity', a && a.name));
    }
  });
  return facts;
}

function extractPage(html, pageUrl) {
  const $ = cheerio.load(html);
  const title = ($('title').first().text() || $('h1').first().text() || '').replace(/\s+/g, ' ').trim().slice(0, 140);
  const description = ($('meta[name="description"]').attr('content') || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  const jsonld = extractJsonLd($);
  const links = [];
  $('a[href]').each((_, a) => {
    const href = $(a).attr('href');
    if (!href || /^(mailto:|tel:|javascript:|#)/i.test(href)) return;
    try { links.push({ url: new URL(href, pageUrl).toString(), text: $(a).text().replace(/\s+/g, ' ').trim().slice(0, 80) }); } catch { /* ignore */ }
  });
  $('script, style, noscript, svg, iframe, canvas, template, form, select, button, [aria-hidden="true"], .cookie, #cookie, [class*="cookie"], [id*="cookie"]').remove();
  $('br').replaceWith('\n');
  $('p,li,div,section,article,h1,h2,h3,h4,h5,h6,tr,td,th,dt,dd,header,footer,address,figcaption,summary').each((_, el) => { $(el).append('\n'); $(el).prepend('\n'); });
  const lines = cleanLines($('body').text() || $.root().text());
  return { title, description, lines, jsonld, links };
}

const PRICE = /([$€£₾]\s?\d[\d.,]*|\d[\d.,]*\s?(₾|GEL|lari|USD|EUR|€|\$|£)\b)/i;
const HOURS = /\b(mon|tue|wed|thu|fri|sat|sun)[a-z]*\b[^\n]{0,60}\d|\b\d{1,2}([:.]\d{2})?\s?(am|pm)\b|\b(open|opening|hours|daily|every day|closed)\b[^\n]{0,60}\d|ორშაბათ|სამშაბათ|ოთხშაბათ|ხუთშაბათ|პარასკევ|შაბათ|კვირა|სამუშაო საათ/i;
const POLICY = /\b(check[- ]?in|check[- ]?out|breakfast|parking|pets?|dogs?|cancel\w*|wi-?fi|pool|spa|gym|late|early|deposit|smok\w*|children|kids|extra bed|shuttle|airport|reception|minimum stay|payment|credit card|vat|tax|reservations?|dress code|gluten|vegan|vegetarian|allerg\w*|halal)\b|შესვლა|გასვლა|საუზმე|პარკინგი|პარკირება|გაუქმება|შინაური/i;
const ROOM = /\b(room|suite|double|twin|single|king|queen|view|balcony|sq\.? ?m|m²|bed|bathroom|air[- ]?conditioning|minibar)\b|ნომერი|ოთახი/i;

const LINK_WORDS = {
  waiter: ['menu', 'food', 'drink', 'wine', 'dinner', 'lunch', 'brunch', 'breakfast', 'dessert', 'hours', 'contact', 'about', 'reserv', 'faq', 'allerg', 'mенu', 'მენიუ', 'კერძ', 'სასმელ', 'კონტაქტ', 'ჩვენს შესახებ'],
  hotel: ['room', 'suite', 'accommodation', 'stay', 'faq', 'polic', 'amenit', 'facilit', 'check', 'parking', 'breakfast', 'dining', 'restaurant', 'service', 'contact', 'about', 'spa', 'ნომერ', 'ოთახ', 'სერვის', 'კონტაქტ', 'საუზმე'],
};
const SKIP_EXT = /\.(jpe?g|png|gif|webp|svg|ico|mp4|mov|zip|docx?|xlsx?|css|js|xml|json)(\?|$)/i;

function normalizeHost(h) { return h.toLowerCase().replace(/^www\./, ''); }
function normalizeUrl(u) { const x = new URL(u); x.hash = ''; return (normalizeHost(x.hostname) + x.pathname.replace(/\/+$/, '') + x.search).toLowerCase(); }

export function pickRelevantLinks(links, baseUrl, kind) {
  const base = new URL(baseUrl);
  const words = LINK_WORDS[kind] || LINK_WORDS.waiter;
  const seen = new Set([normalizeUrl(baseUrl)]);
  const scored = [];
  const pdfs = [];
  for (const l of links) {
    let u; try { u = new URL(l.url); } catch { continue; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
    if (normalizeHost(u.hostname) !== normalizeHost(base.hostname)) continue; // first-party only
    const key = normalizeUrl(l.url);
    if (/\.pdf(\?|$)/i.test(u.pathname)) { if (/menu|wine|drink|food|room|rates|policy|მენიუ/i.test(l.text + u.pathname)) pdfs.push(l.url); continue; }
    if (seen.has(key) || SKIP_EXT.test(u.pathname)) continue;
    const hay = (l.text + ' ' + decodeURIComponent(u.pathname)).toLowerCase();
    const score = words.reduce((s, w) => s + (hay.includes(w) ? (l.text.toLowerCase().includes(w) ? 3 : 2) : 0), 0);
    if (score > 0) { seen.add(key); scored.push({ url: u.toString(), score }); }
  }
  scored.sort((a, b) => b.score - a.score);
  return { pages: scored.slice(0, LIMITS.maxLinkedPages).map((s) => s.url), pdfs: [...new Set(pdfs)].slice(0, 3) };
}

function buildSource(kind, pageResults) {
  const priceLines = [], hourLines = [], policyLines = [], roomLines = [];
  const uniq = (arr, x) => { if (!arr.includes(x)) arr.push(x); };
  const jsonldFacts = [];
  for (const p of pageResults) {
    p.jsonld.forEach((f) => uniq(jsonldFacts, f));
    for (const line of p.lines) {
      if (line.length > 220) continue;
      if (PRICE.test(line)) uniq(priceLines, line);
      if (HOURS.test(line)) uniq(hourLines, line);
      if (line.length <= 160 && POLICY.test(line)) uniq(policyLines, line);
      if (line.length <= 140 && kind === 'hotel' && ROOM.test(line) && !/^(view|book|see|read|discover)\b/i.test(line)) uniq(roomLines, line);
    }
  }
  // text handed to the AI: per page, capped
  let text = '';
  for (const p of pageResults) {
    let body = '';
    for (const line of p.lines) { if (body.length + line.length > LIMITS.maxCharsPerPage) break; body += line + '\n'; }
    const block = `### PAGE: ${p.url}\nTitle: ${p.title}\n${p.description ? 'Description: ' + p.description + '\n' : ''}${body}\n`;
    if (text.length + block.length > LIMITS.maxCharsTotal) { text += block.slice(0, Math.max(0, LIMITS.maxCharsTotal - text.length)); break; }
    text += block;
  }
  const verified = [
    ...jsonldFacts.map((f) => `[site data] ${f}`),
    ...hourLines.slice(0, 14).map((f) => `[hours] ${f}`),
    ...priceLines.slice(0, 60).map((f) => `[price] ${f}`),
    ...policyLines.slice(0, 30).map((f) => `[policy] ${f}`),
    ...roomLines.slice(0, 20).map((f) => `[room] ${f}`),
  ];
  return { text, verified, priceLines, hourLines, policyLines, roomLines, jsonldFacts };
}

export async function loadWebsite(rawUrl, kind = 'waiter') {
  if (kind !== 'waiter' && kind !== 'hotel') kind = 'waiter';
  const deadline = Date.now() + LIMITS.totalMs;
  const first = await fetchPage(rawUrl, deadline);
  const main = extractPage(first.html, first.url);
  const results = [{ url: first.url, ...main }];
  const warnings = [];
  const { pages: more, pdfs } = pickRelevantLinks(main.links, first.url, kind);
  if (pdfs.length) warnings.push(`PDF files were found but not read (${pdfs.length}). If the menu or rates are in a PDF, paste the details instead.`);
  const settled = await Promise.allSettled(more.map(async (u) => {
    const pg = await fetchPage(u, deadline);
    return { url: pg.url, ...extractPage(pg.html, pg.url) };
  }));
  const skipped = [];
  settled.forEach((s, i) => { if (s.status === 'fulfilled') results.push(s.value); else skipped.push(more[i]); });
  if (skipped.length) warnings.push(`${skipped.length} linked page(s) could not be loaded.`);

  const src = buildSource(kind, results);
  const readable = results.reduce((n, p) => n + p.lines.join(' ').length, 0);
  if (readable < LIMITS.minReadableChars) {
    throw new SiteError('too_little', 'This website has too little readable text (it may be built with scripts, images or PDFs). Paste the relevant details below instead.');
  }
  if (!src.priceLines.length) warnings.push(kind === 'hotel' ? 'No prices were found; the guest will not quote rates.' : 'No prices were found; the guest will ask you about prices.');
  if (kind === 'waiter' && !src.hourLines.length) warnings.push('No opening hours were found.');
  if (kind === 'hotel' && !src.policyLines.some((l) => /check[- ]?in|check[- ]?out/i.test(l))) warnings.push('No check-in/check-out times were found.');

  const highlights = [];
  highlights.push(...src.hourLines.slice(0, 2).map((l) => `Hours: ${l}`));
  highlights.push(...(kind === 'hotel' ? src.roomLines : src.priceLines).slice(0, 3).map((l) => (kind === 'hotel' ? `Rooms: ${l}` : `Menu: ${l}`)));
  highlights.push(...src.policyLines.slice(0, 3).map((l) => `Info: ${l}`));
  return {
    kind,
    title: results[0].title || new URL(first.url).hostname,
    pages: results.map((p) => ({ url: p.url, title: p.title, chars: p.lines.join(' ').length })),
    counts: { prices: src.priceLines.length, hours: src.hourLines.length, policies: src.policyLines.length, rooms: src.roomLines.length },
    highlights: highlights.slice(0, 8),
    warnings,
    source: { text: src.text, verified: src.verified },
  };
}

export const SITE_LIMITS = LIMITS;
