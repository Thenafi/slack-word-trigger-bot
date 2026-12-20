'use strict';
const $ = id => document.getElementById(id);
const list = input => [...new Set(input.split(/[,\s]+/).map(value => value.trim()).filter(Boolean))];
let config, providers, dirty = false;

function element(tag, text, className) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}

function showError(error) {
  $('error').textContent = error?.message || '';
  $('error').hidden = !error;
}

async function request(path, method = 'GET', body, headers = {}) {
  const res = await fetch('/admin/api/' + path, {
    method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) throw new Error(data?.error || 'Request failed. Check your connection and sign-in.');
  return data;
}

function edit(changed = true) {
  dirty = changed;
  $('change').textContent = dirty ? 'Unsaved changes' : 'All changes saved';
  $('save').disabled = !dirty;
}

function delayName(value) {
  if (!value) return 'Permanent';
  if (value % 60000 === 0) return value / 60000 + ' min';
  return value / 1000 + ' sec';
}

function delayControl(select, current, update) {
  const values = [0, 300000, 600000, 900000, 3600000, 86400000];
  if (!values.includes(current)) values.push(current);
  select.replaceChildren(...values.map(value => new Option(value ? 'After ' + delayName(value) : 'Never', value)),
    new Option('Custom delay…', 'custom'));
  select.value = String(current);
  select.onchange = () => {
    let value = Number(select.value);
    if (select.value === 'custom') {
      const answer = prompt('Delete after how many seconds? Cleanup runs every minute.', '300');
      value = Number(answer) * 1000;
      if (!answer || !Number.isSafeInteger(value) || value <= 0 || value > 31536000000) {
        select.value = String(current);
        return;
      }
    }
    update(value);
    delayControl(select, value, update);
    edit();
  };
}

function renderRules(openIndex) {
  const rules = config.triggers;
  $('count').textContent = rules.length;
  $('rule-list').replaceChildren();
  if (!rules.length) $('rule-list').append(element('p', 'No rules yet. Add a rule to start matching messages.', 'panel'));
  rules.forEach((rule, index) => {
    const card = $('rule-template').content.firstElementChild.cloneNode(true);
    const find = selector => card.querySelector(selector);
    find('.position').textContent = String(index + 1).padStart(2, '0');
    const summarize = () => {
      find('.pattern').textContent = rule.pattern || 'New rule';
      const info = [rule.regex ? 'Regex' : 'Keyword'];
      if (rule.matchEmailRecipients) info.push('Email To');
      info.push(rule.channels?.join(', ') || 'All channels');
      info.push(rule.targetChannel ? 'To ' + rule.targetChannel : 'Thread reply');
      find('.summary').textContent = info.join('  ·  ');
      const tag = find('.tag');
      tag.textContent = rule.enabled === false ? 'Disabled' : delayName(rule.type === 'temporary' ? rule.delay : 0);
      tag.dataset.state = rule.enabled === false ? 'off' : rule.type === 'temporary' ? 'timer' : 'on';
    };
    summarize();
    for (const input of card.querySelectorAll('[data-field]')) {
      const field = input.dataset.field;
      const array = ['channels', 'excludeUsers'].includes(field);
      const checkbox = input.type === 'checkbox';
      if (checkbox) input.checked = rule[field] ?? ['enabled', 'triggerOnThreads'].includes(field);
      else input.value = array ? (rule[field] || []).join(', ') : rule[field] || '';
      input.oninput = () => {
        rule[field] = checkbox ? input.checked : array ? list(input.value) :
          field === 'targetChannel' ? input.value.trim() : input.value;
        edit();
        summarize();
      };
    }
    delayControl(find('.delay'), rule.type === 'temporary' ? rule.delay : 0, value => {
      rule.type = value ? 'temporary' : 'permanent';
      if (value) rule.delay = value;
      else delete rule.delay;
      summarize();
    });
    const move = offset => {
      rules.splice(index, 1);
      rules.splice(index + offset, 0, rule);
      edit();
      renderRules(index + offset);
    };
    find('.up').disabled = index === 0;
    find('.down').disabled = index === rules.length - 1;
    find('.up').onclick = () => move(-1);
    find('.down').onclick = () => move(1);
    find('.remove').onclick = () => {
      if (!confirm('Remove this rule? Save changes to apply.')) return;
      rules.splice(index, 1);
      edit();
      renderRules();
    };
    card.open = index === openIndex;
    $('rule-list').append(card);
    if (card.open) card.querySelector('input[data-field=pattern]').focus();
  });
}

function renderEmail() {
  const email = config.email;
  $('enabled').checked = email.enabled;
  $('channels').value = email.channels.join(', ');
  $('mode').value = email.mode;
  $('hosts').value = email.trustedHosts.join('\n');
  delayControl($('check-delay'), email.deleteAfterMs, value => email.deleteAfterMs = value);
  const help = () => {
    $('trust-help').textContent = email.trustedHosts.length ?
      email.trustedHosts.length + ' trusted hosts. Remove any line to stop trusting that host.' :
      'The trusted list is empty. All scanned emails will be flagged for review.';
  };
  const input = () => {
    email.enabled = $('enabled').checked;
    email.channels = list($('channels').value);
    email.mode = $('mode').value;
    email.trustedHosts = list($('hosts').value.toLowerCase());
    help();
    edit();
  };
  for (const id of ['enabled', 'channels', 'mode', 'hosts']) $(id).oninput = input;
  help();
  $('presets').replaceChildren();
  for (const [name, hosts] of Object.entries(providers)) {
    const add = element('button', '＋ ' + name);
    add.title = hosts.join(', ');
    add.onclick = () => {
      $('hosts').value = [...new Set([...email.trustedHosts, ...hosts])].join('\n');
      input();
    };
    $('presets').append(add);
  }
}

function item(parent, title, subtitle, action) {
  const row = element('div', '', 'item');
  const body = element('div', title);
  body.append(element('small', subtitle));
  row.append(body);
  if (action) row.append(action);
  $(parent).append(row);
}

async function activity() {
  const data = await request('status');
  $('jobs').replaceChildren();
  $('checks').replaceChildren();
  if (!data.jobs.length) $('jobs').append(element('p', 'No pending or failed jobs.'));
  for (const job of data.jobs) {
    if (job.status === 'pending') item('jobs', job.action === 'delete' ? 'Pending deletions' : 'Pending posts',
      'Next due ' + new Date(job.next).toLocaleString(), element('span', job.count, 'tag'));
  }
  for (const job of data.failed) {
    const retry = element('button', 'Retry');
    retry.onclick = () => run(async () => {
      await request('retry', 'POST', { id: job.id });
      await activity();
    });
    item('jobs', 'Failed ' + job.action + ' in ' + job.channel, job.error + ' · ' + job.attempts + ' attempts', retry);
  }
  if (!data.checks.length) $('checks').append(element('p', 'No email checks recorded yet.'));
  const verdicts = { matched: 'Hosts matched', no_links: 'No links', incomplete: 'Incomplete', review: 'Review' };
  for (const check of data.checks) {
    const tag = element('span', verdicts[check.verdict], 'tag');
    if (check.verdict !== 'matched') tag.dataset.state = 'warning';
    const link = element('a', 'View in Slack ↗');
    link.href = 'https://slack.com/archives/' + encodeURIComponent(check.channel) + '/p' + check.source_ts.replace('.', '');
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    item('checks', check.hosts.join(', ') || 'No destinations available',
      new Date(check.checked_at).toLocaleString() + ' · ' + check.channel, link);
    $('checks').lastElementChild.prepend(tag);
  }
}

async function renderKeys() {
  const keys = await request('keys');
  $('key-list').replaceChildren();
  if (!keys.length) $('key-list').append(element('p', 'No active API keys.'));
  for (const key of keys) {
    const revoke = element('button', 'Revoke', 'danger');
    revoke.onclick = () => run(async () => {
      if (!confirm('Revoke ' + key.name + ' immediately?')) return;
      await request('keys/' + key.id, 'DELETE');
      await renderKeys();
    });
    item('key-list', key.name, (key.scope === 'write' ? 'Read and write' : 'Read only') +
      ' · Created ' + new Date(key.created_at).toLocaleDateString(), revoke);
  }
}

async function run(fn) {
  showError(null);
  try { await fn(); }
  catch (error) { showError(error); }
}

async function navigate() {
  if (!config) return;
  const name = location.hash.slice(1);
  const active = ['rules', 'email', 'keys', 'activity'].includes(name) ? name : 'rules';
  for (const section of document.querySelectorAll('section')) section.hidden = section.id !== active;
  for (const link of document.querySelectorAll('nav a')) {
    if (link.hash === '#' + active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  window.scrollTo(0, 0);
  if (active === 'keys') await renderKeys();
  if (active === 'activity') await activity();
}

$('new-key').onsubmit = event => {
  event.preventDefault();
  run(async () => {
    $('create').disabled = true;
    try {
      const result = await request('keys', 'POST', { name: $('key-name').value, scope: $('scope').value });
      $('new-key').reset();
      $('token').value = result.token;
      $('copy').textContent = 'Copy key';
      $('reveal').showModal();
      await renderKeys();
    } finally { $('create').disabled = false; }
  });
};
$('copy').onclick = async () => {
  $('token').select();
  try {
    await navigator.clipboard.writeText($('token').value);
    $('copy').textContent = 'Copied';
  } catch { $('copy').textContent = 'Select and copy manually'; }
};
$('close').onclick = () => $('reveal').close();
$('reveal').onclose = () => $('token').value = '';
$('refresh').onclick = () => run(activity);
$('add').onclick = () => {
  config.triggers.push({ pattern: '', response: '', type: 'permanent', triggerOnThreads: true, regex: false });
  edit();
  renderRules(config.triggers.length - 1);
};
$('save').onclick = () => run(async () => {
  $('save').disabled = true;
  $('save').textContent = 'Saving…';
  document.querySelector('main').inert = true;
  try {
    config = await request('config', 'PUT', config, { 'If-Match': '"' + config.revision + '"' });
    edit(false);
    renderRules();
    renderEmail();
  } finally {
    document.querySelector('main').inert = false;
    $('save').textContent = 'Save changes';
    $('save').disabled = !dirty;
  }
});
window.addEventListener('beforeunload', event => {
  if (dirty) { event.preventDefault(); event.returnValue = true; }
});
window.addEventListener('hashchange', () => run(navigate));
run(async () => {
  [config, providers] = await Promise.all([request('config'), request('providers')]);
  $('example').textContent = 'curl -H "Authorization: Bearer $BOT_API_KEY" \\\n  ' + location.origin + '/api/v1/config';
  edit(false);
  renderRules();
  renderEmail();
  await navigate();
});
