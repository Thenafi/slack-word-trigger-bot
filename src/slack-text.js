import { LinkifyIt } from 'linkify-it';

const links = new LinkifyIt({ fuzzyLink: true, fuzzyEmail: true });
const TOKEN = /<(?:[@#!]|https?:|mailto:)[^<>\s][^<>]*>/g;
const escape = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

// Slack escapes these three characters in event text. Decode & last so that
// a literally typed "&lt;" survives.
export function decodeSlack(text) {
  return text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
}

function encodeTyped(text) {
  let result = '', end = 0;
  for (const { index, lastIndex, url, raw } of links.match(text) || []) {
    const target = escape(url);
    result += escape(text.slice(end, index)) + '<' + target + (url === raw ? '' : '|' + escape(raw)) + '>';
    end = lastIndex;
  }
  return result + escape(text.slice(end));
}

// Turn text as a person types it into the form Slack delivers. Mentions and
// links already written in Slack's markup are kept.
export function encodeSlack(text) {
  let result = '', end = 0;
  for (const match of text.matchAll(TOKEN)) {
    result += encodeTyped(text.slice(end, match.index)) + match[0];
    end = match.index + match[0].length;
  }
  return result + encodeTyped(text.slice(end));
}
