const MAX_LOOKUPS = 15;

// Cloudflare's malware-blocking resolver answers 0.0.0.0 for domains it lists
// as malware or phishing. Only the hostname is sent and no link is opened.
async function isListed(host) {
  const url = new URL('https://security.cloudflare-dns.com/dns-query');
  url.searchParams.set('name', host);
  url.searchParams.set('type', 'A');
  const response = await fetch(url, {
    headers: { Accept: 'application/dns-json' }, redirect: 'manual', signal: AbortSignal.timeout(4000),
  });
  if (!response.ok) throw new Error('dns_' + response.status);
  const { Status, Answer } = await response.json();
  // 0 is a normal answer and 3 is a domain that does not exist.
  if (![0, 3].includes(Status)) throw new Error('dns_status');
  return !!Answer?.some(answer => answer.data === '0.0.0.0');
}

// complete is false when any destination could not be checked, so callers never
// present a skipped or failed lookup as a clean result.
export async function lookupHosts(hosts) {
  const names = hosts.filter(host => /^(?=.*\.[a-z][a-z0-9-]*$)[a-z0-9.-]+$/.test(host));
  const batch = names.slice(0, MAX_LOOKUPS);
  const results = await Promise.allSettled(batch.map(isListed));
  return {
    dangerous: batch.filter((_, i) => results[i].value === true),
    complete: batch.length === hosts.length && results.every(result => result.status === 'fulfilled'),
  };
}
