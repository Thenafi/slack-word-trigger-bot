import PostalMime, { addressParser } from 'postal-mime';
import { Parser } from 'htmlparser2';
import { LinkifyIt } from 'linkify-it';
import { OFFICIAL_PAGES } from './config.js';

const MAX_BYTES = 1024 * 1024;
const textLinks = new LinkifyIt({ fuzzyLink: true, urlAuth: true });

export function toAddresses(mail) {
  const header = mail?.to ?? mail?.To ?? mail?.headers?.to ?? mail?.headers?.To;
  const result = [];
  for (const item of Array.isArray(header) ? header : [header]) {
    const raw = typeof item === 'string' ? item : item?.address || item?.original;
    if (typeof raw !== 'string') continue;
    for (const { address } of addressParser(raw, { flatten: true })) {
      if (address?.includes('@')) result.push(address);
    }
  }
  return result;
}

function external(file) {
  return file.is_external || file.mode === 'external' || file.filetype === 'remote';
}

export function emailType(file, slackbot) {
  if (!file) return false;
  return file.filetype === 'email' || file.mode === 'email' || file.pretty_type?.toLowerCase() === 'email' ||
    file.mimetype === 'message/rfc822' || file.filetype === 'eml' ||
    !!(file.to || file.To || file.headers?.to || file.headers?.To) ||
    (slackbot && ['text/html', 'application/json'].includes(file.mimetype));
}

// Never attach a Slack bearer token to a URL provided by an email or remote file.
async function fetchSlack(url, token, signal) {
  if (!token) throw new Error('missing_token');
  const response = await fetch(url, {
    headers: { Authorization: 'Bearer ' + token }, redirect: 'manual', signal,
  });
  if (!response.ok) throw new Error('slack_' + response.status);
  if (Number(response.headers.get('content-length')) > MAX_BYTES) throw new Error('file_too_large');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '', size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel();
      throw new Error('file_too_large');
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

function addParts(mail, parts) {
  for (const address of toAddresses(mail)) parts.addresses.add(address);
  for (const subject of [mail?.subject, mail?.Subject, mail?.headers?.subject]) {
    if (typeof subject === 'string' && subject) parts.subjects.add(subject);
  }
  for (const key of ['body-plain', 'plain_text', 'text', 'body-html', 'html', 'simplified_html']) {
    const value = mail?.[key];
    if (typeof value !== 'string' || !value.trim()) continue;
    if (key.includes('html')) parts.html.add(value);
    else parts.plain.add(value);
  }
}

async function parseContent(content, file, parts) {
  if (typeof content !== 'string' || !content.trim()) return;
  if (content.length > MAX_BYTES) throw new Error('file_too_large');
  // Slack uses text/html for JSON envelopes containing To and both MIME bodies.
  if (content.trimStart().startsWith('{')) {
    addParts(JSON.parse(content), parts);
  } else if (file.mimetype === 'message/rfc822' || file.filetype === 'eml') {
    const parsed = await PostalMime.parse(content, { maxNestingDepth: 20, maxPartCount: 100, maxHeadersSize: 65536 });
    addParts(parsed, parts);
  } else if (/<(?:!doctype|html|div|p|body|a|table)\b/i.test(content)) {
    parts.html.add(content);
  } else if (file.mimetype !== 'application/json') {
    parts.plain.add(content);
  }
}

export async function readEmail(file, { token, slackbot, needBody, signal }) {
  if (!file || external(file)) return null;
  const stub = (!file.filetype && !file.mimetype) || file.file_access === 'check_file_info';
  if (!emailType(file, slackbot) && !stub) return null;
  const parts = { addresses: new Set(), subjects: new Set(), html: new Set(), plain: new Set(), incomplete: false };
  const hasBody = () => parts.html.size || parts.plain.size;
  // Slack metadata may include a plain preview while omitting the actual
  // HTML destinations. Prefer the full file whenever a download is available.
  const needsBody = () => needBody && (!hasBody() || !(file.content || file['body-html'] || file.html));
  try {
    addParts(file, parts);
    await parseContent(file.content, file, parts);
    const hasDownload = file.url_private_download || file.url_private;
    if (file.id && (stub || !parts.addresses.size || (needsBody() && !hasDownload))) {
      try {
        const info = JSON.parse(await fetchSlack('https://slack.com/api/files.info?file=' +
          encodeURIComponent(file.id), token, signal));
        if (!info.ok || !info.file) throw new Error(info.error || 'files_info');
        file = { ...file, ...info.file };
        if (external(file)) return null;
        if (!emailType(file, slackbot) && (file.filetype || file.mimetype)) return null;
        addParts(file, parts);
        await parseContent(file.content, file, parts);
      } catch (error) {
        if (!file.url_private_download && !file.url_private) throw error;
      }
    }
    if ((!parts.addresses.size || needsBody()) && emailType(file, slackbot) && (file.url_private_download || file.url_private)) {
      const url = new URL(file.url_private_download || file.url_private);
      if (url.origin !== 'https://files.slack.com' || url.username || url.password || external(file)) {
        throw new Error('unexpected_host');
      }
      if (file.size > MAX_BYTES) throw new Error('file_too_large');
      const content = await fetchSlack(url, token, signal);
      const full = { addresses: parts.addresses, subjects: parts.subjects, plain: new Set(), html: new Set() };
      await parseContent(content, file, full);
      if (needBody && !full.plain.size && !full.html.size) parts.incomplete = true;
      for (const html of full.html) parts.html.add(html);
      for (const text of full.plain) parts.plain.add(text);
    }
  } catch (err) {
    // Incomplete files are never counted as approved, even alongside a good one.
    console.warn('Email could not be fully read', file.id, ['missing_scope', 'file_too_large',
      'unexpected_host', 'file_not_found', 'missing_token'].includes(err.message) ? err.message : 'read_failed');
    parts.incomplete = true;
  }
  if (!emailType(file, slackbot) && !parts.addresses.size && !(slackbot && stub)) return null;
  parts.incomplete ||= !hasBody();
  return parts;
}

// Visible subject and body text for rules that opt in to matching it.
export function emailText({ subjects, plain, html }) {
  const text = [...subjects, ...plain];
  for (const source of html) {
    let hidden = 0, visible = '';
    const isHidden = name => ['style', 'script', 'title'].includes(name);
    const parser = new Parser({
      onopentag(name) {
        if (isHidden(name)) hidden++;
        if (['p', 'br', 'li', 'div', 'td', 'tr'].includes(name)) visible += '\n';
      },
      ontext(value) { if (!hidden) visible += value; },
      onclosetag(name) { if (isHidden(name)) hidden--; },
    }, { decodeEntities: true });
    parser.end(source);
    text.push(visible);
  }
  return text.join('\n').slice(0, 200000);
}

function extractLinks(parts) {
  const links = new Set();
  const add = value => {
    if (links.size >= 500 || value.length > 8192) throw new Error('too_many_links');
    const url = value.trim();
    if (url && !/^(?:#|mailto:|tel:)/i.test(url)) links.add(url);
  };
  function fromText(text) {
    for (const link of textLinks.match(text) || []) {
      // A name such as "Booking.com" written in a sentence has no scheme to
      // judge, so only its host has to be trusted. Real HTML destinations must
      // still be complete web addresses.
      if (link.schema !== 'mailto:') add(link.schema ? link.raw : 'https://' + link.raw);
    }
  }
  for (const text of parts.plain) fromText(text);
  for (const html of parts.html) {
    let hidden = false, anchor = false;
    const text = [];
    const parser = new Parser({
      onopentag(name, attrs) {
        if (name === 'style' || name === 'script') hidden = true;
        if (name === 'a' && attrs.href) anchor = true;
        if (['a', 'area', 'base'].includes(name) && attrs.href) add(attrs.href);
        if (name === 'form') add(attrs.action || '[form]');
        if (attrs.formaction) add(attrs.formaction);
        if (name === 'meta' && attrs['http-equiv']?.toLowerCase() === 'refresh') add('[refresh]');
        if (['p', 'br', 'li', 'div', 'td', 'a'].includes(name)) text.push(' ');
      },
      // The href is the actual destination. A label such as "Booking.com"
      // isn't a second insecure link.
      ontext(value) { if (!hidden && !anchor) text.push(value); },
      onclosetag(name) {
        if (name === 'a') anchor = false;
        if (name === 'script' || name === 'style') hidden = false;
        if (['p', 'li', 'div', 'td', 'a'].includes(name)) text.push(' ');
      },
    }, { decodeEntities: true });
    parser.end(html);
    fromText(text.join(''));
  }
  return links;
}

function isOfficialPage(url) {
  if (!Object.hasOwn(OFFICIAL_PAGES, url.hostname)) return false;
  const paths = OFFICIAL_PAGES[url.hostname];
  return !paths || paths.includes(url.pathname.toLowerCase().replace(/\/$/, ''));
}

function classify(raw, approved, depth = 0) {
  // Never resolve or request a destination. Compare the parsed authority, not
  // the link text, a substring, a parent domain, or a query parameter.
  try {
    const url = new URL(raw.includes('://') && !raw.startsWith('//') ? raw : 'http://' + raw.replace(/^\/\//, ''));
    const host = url.hostname;
    const safeName = /^[a-z0-9.-]{1,253}$/.test(host) && host.includes('.');
    if (!safeName) return { host: 'invalid destination', matches: false };
    // Trusted hosts may use http://, which signatures often still do.
    const exact = /^https?:\/\//i.test(raw) && !/[\s\\\u0000-\u001f]/.test(raw) &&
      !url.username && !url.password && !url.port &&
      (approved.has(host) || (url.protocol === 'https:' && isOfficialPage(url)));
    if (!exact) return { host, matches: false };
    // A trusted site can forward to another address given in the link. Every
    // such address has to pass the same check, and is reported if it does not.
    for (const value of url.searchParams.values()) {
      const target = value.trim();
      if (!/^(?:https?:)?[\\/]{2}/i.test(target)) continue;
      if (depth >= 3) return { host, matches: false };
      const next = classify(target, approved, depth + 1);
      if (!next.matches) return { host, matches: false, destination: next.destination ?? next.host };
    }
    return { host, matches: true };
  } catch {
    return { host: 'invalid destination', matches: false };
  }
}

// Every HTTPS host an email links to. Unreadable link sets return nothing.
export function linkedHosts(parts) {
  try {
    const links = [...extractLinks(parts)].filter(link => /^https:\/\//i.test(link));
    return new Set(links.map(link => classify(link, new Set()).host).filter(host => host !== 'invalid destination'));
  } catch { return new Set(); }
}

// Trusted hosts whose links still fail, such as ones with a port or login.
export function strictFailures(parts, trustedHosts) {
  const approved = new Set(trustedHosts), failed = new Set();
  try {
    for (const link of extractLinks(parts)) {
      const { host, matches, destination } = classify(link, approved);
      if (matches || destination || !approved.has(host)) continue;
      failed.add(host);
    }
  } catch { /* Unreadable link sets are counted as incomplete. */ }
  return failed;
}

export function scanEmails(emails, trustedHosts) {
  const approved = new Set(trustedHosts);
  const hosts = new Set(), flagged = new Set();
  let incomplete = false, noLinks = false;
  for (const parts of emails) {
    incomplete ||= parts.incomplete;
    try {
      const links = extractLinks(parts);
      if (!links.size) noLinks = true;
      for (const link of links) {
        const { host, matches, destination } = classify(link, approved);
        hosts.add(host);
        if (!matches) flagged.add(destination ?? host);
      }
    } catch {
      incomplete = true;
    }
  }
  const verdict = incomplete ? 'incomplete' : flagged.size ? 'review' :
    noLinks || !hosts.size ? 'no_links' : 'matched';
  return { verdict, hosts: [...flagged, ...[...hosts].filter(h => !flagged.has(h))].slice(0, 24),
    flagged: [...flagged].slice(0, 24) };
}

export function checkMessage({ verdict, hosts, flagged, dangerous, dnsComplete }) {
  const names = (dangerous?.length ? dangerous : flagged.length ? flagged : hosts).slice(0, 6).map(h => h.replaceAll('.', '[.]')).join(', ');
  const details = names ? '\n' + names : '';
  if (verdict === 'dangerous') return '🚨 Email link check • DANGER: known malware or phishing site' + details +
    '\nDo not open the links, reply or sign in.';
  if (verdict === 'matched') return '✅ Email link check • All detected web links match the trusted host list.' +
    details + '\nThis does not verify the sender or the request.';
  if (verdict === 'no_links') return '⚠️ Email link check • No web links found. Verify the request independently.';
  if (verdict === 'incomplete') return '⚠️ Email link check • Could not inspect the entire email. Verify it independently before acting.' + details;
  return '⚠️ Email link check • Not on the trusted list' + details +
    (dnsComplete ? '\nNot a known malware or phishing site, but that does not prove it is safe.' : '\nThe malware and phishing check could not be completed.') +
    '\nOpen the official app or site directly before acting.';
}
