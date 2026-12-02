const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

for (const file of ['gmail_to_slack_notification.js', 'mail.js']) {
  function harness(value = '2026-10-01T12:00:00.500Z', excludedSubject = null) {
    const properties = { SLACK_WEBHOOK_URL: 'https://example.invalid/webhook' };
    if (value !== null) properties.GMAIL_TO_SLACK_START_AT = value;
    const events = [], threads = [], candidates = [], triggers = [];
    const labelReads = [], senderPages = new Map(), senderHeaders = new Map();
    const exclusionLabels = new Map();
    const cacheEntries = new Map();
    let cacheTime = 0;
    let locked = false;
    let responseCode = 200;
    const context = vm.createContext({
      PropertiesService: { getScriptProperties: () => ({
        getProperty: key => properties[key] || null,
        getProperties: () => ({ ...properties }),
        deleteProperty: key => { delete properties[key]; },
        setProperty: (key, val) => { properties[key] = val; }
      }) },
      LockService: { getScriptLock: () => ({
        tryLock: () => {
          if (locked) return false;
          locked = true;
          return true;
        },
        releaseLock: () => { locked = false; }
      }) },
      Session: { getActiveUser: () => ({ getEmail: () => 'seemore.co.ltd@gmail.com' }) },
      CacheService: { getUserCache: () => ({
        get: key => {
          const entry = cacheEntries.get(key);
          return entry && cacheTime < entry.expires ? entry.value : null;
        },
        put: (key, value, seconds) => cacheEntries.set(key, { value, expires: cacheTime + seconds })
      }) },
      GmailApp: {
        getUserLabelByName: name => {
          if (!name.startsWith('slack除外/')) return { name, getThreads: () => threads };
          labelReads.push(name);
          return exclusionLabels.get(name) || null;
        },
        createLabel: () => { throw Error('Unexpected label creation'); },
        search: (query, offset, limit) => {
          events.push(['search', query]);
          return candidates.slice(offset, offset + limit);
        }
      },
      Gmail: { Users: { Messages: {
        list: (account, options) => {
          assert.equal(account, 'me');
          assert.deepEqual(Array.from(options.labelIds), ['sender-label-id']);
          return senderPages.get(options.pageToken) || {};
        },
        get: (account, id, options) => {
          assert.equal(account, 'me');
          assert.equal(options.format, 'metadata');
          assert.deepEqual(Array.from(options.metadataHeaders), ['From']);
          assert.ok(senderHeaders.has(id));
          return { payload: { headers: [{ name: 'From', value: senderHeaders.get(id) }] } };
        }
      } } },
      UrlFetchApp: { fetch: (_, options) => {
        events.push(['send', JSON.parse(options.payload).text]);
        return { getResponseCode: () => responseCode };
      } },
      Utilities: {
        newBlob: value => ({ getBytes: () => Buffer.from(value, 'utf8') }),
        formatDate: date => date.toISOString(),
        DigestAlgorithm: { SHA_256: 'sha256' },
        Charset: { UTF_8: 'utf8' },
        computeDigest: (algorithm, value, encoding) => createHash(algorithm).update(value, encoding).digest(),
        base64Encode: bytes => bytes.toString('base64')
      },
      Logger: { log: () => {} },
      ScriptApp: {
        getProjectTriggers: () => triggers.slice(),
        deleteTrigger: trigger => triggers.splice(triggers.indexOf(trigger), 1),
        newTrigger: handler => ({ timeBased: () => ({ everyMinutes: minutes => ({
          create: () => triggers.push({ getHandlerFunction: () => handler, minutes })
        }) }) })
      }
    });
    let source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    if (excludedSubject) {
      const digest = createHash('sha256').update(excludedSubject).digest('base64');
      source = source.replace(/(const GMAIL_TO_SLACK_EXCLUDED_SUBJECT_SHA256 = ").*?(")/,
        (_, prefix, suffix) => prefix + digest + suffix);
    }
    vm.runInContext(source, context);
    function thread(date, subject, from = 'sender@example.invalid', initialLabels = []) {
      const labels = new Set(initialLabels);
      const message = { getDate: () => new Date(date), getSubject: () => subject,
        getId: () => subject, getFrom: () => from, getPlainBody: () => 'body' };
      return {
        getMessages: () => [message],
        getFirstMessageSubject: () => subject,
        getId: () => subject,
        getLabels: () => Array.from(labels, name => ({ getName: () => name })),
        addLabel: label => { labels.add(label.name); events.push(['add', subject, label.name]); },
        removeLabel: label => { labels.delete(label.name); events.push(['remove', subject, label.name]); }
      };
    }
    return { context, properties, events, threads, candidates, triggers, thread,
      exclusionLabels, labelReads, senderPages, senderHeaders,
      advanceCacheTime: seconds => { cacheTime += seconds; },
      setLocked: value => { locked = value; },
      setResponseCode: value => { responseCode = value; } };
  }

  test(file + ': old and boundary mail never sends, new mail keeps label flow', () => {
    const h = harness();
    h.threads.push(h.thread('2026-09-30', 'old'),
      h.thread('2026-10-01T12:00:00.500Z', 'boundary'),
      h.thread('2026-10-01T12:00:01Z', 'new'));
    h.context.forwardLabeledGmailToSlack();
    assert.equal(h.events.filter(e => e[0] === 'send').length, 1);
    assert.match(h.events.find(e => e[0] === 'send')[1], /new/);
    assert.deepEqual(h.events.filter(e => e[0] !== 'send'), [
      ['add', 'new', 'slack転送済み'], ['remove', 'new', '転送']
    ]);
  });

  test(file + ': search and label stage exclude pre-start mail', () => {
    const h = harness();
    h.candidates.push(h.thread('2026-09-30', 'old'), h.thread('2026-10-02', 'new'));
    h.context.labelGmailToSlackTargets();
    const query = h.events.find(e => e[0] === 'search')[1];
    assert.ok(query.includes('after:' + Math.floor(Date.parse(h.properties.GMAIL_TO_SLACK_START_AT) / 1000)));
    assert.ok(query.includes('-from:me') && query.includes('-label:slack転送済み'));
    assert.deepEqual(h.events.filter(e => e[0] === 'add'), [['add', 'new', '転送']]);
  });

  test(file + ': missing, malformed, and future start times fail before side effects', () => {
    for (const value of [null, 'bad date', '2099-01-01T00:00:00Z']) {
      const h = harness(value);
      assert.throws(() => h.context.scheduledGmailToSlack(), /GMAIL_TO_SLACK_START_AT/);
      assert.throws(() => h.context.forwardLabeledGmailToSlack(), /GMAIL_TO_SLACK_START_AT/);
      assert.throws(() => h.context.installGmailToSlackTrigger(), /GMAIL_TO_SLACK_START_AT/);
      assert.equal(h.events.length, 0);
      assert.equal(h.triggers.length, 0);
    }
  });

  test(file + ': resume retry keeps cutoff, exactly one 5-minute trigger, and other jobs', () => {
    const h = harness(null);
    const other = { getHandlerFunction: () => 'unrelatedJob' };
    h.triggers.push(other);
    h.context.resumeGmailToSlackFromNow();
    const firstStart = h.properties.GMAIL_TO_SLACK_START_AT;
    h.context.resumeGmailToSlackFromNow();
    assert.equal(h.properties.GMAIL_TO_SLACK_START_AT, firstStart);
    assert.equal(h.triggers.length, 2);
    assert.ok(h.triggers.includes(other));
    assert.equal(h.triggers.find(t => t !== other).minutes, 5);
    assert.equal(h.events.filter(e => e[0] === 'send').length, 0);
  });

  test(file + ': exact exclusions apply at both stages, other x.ai mail still sends', () => {
    const actualSubject = process.env.GMAIL_TO_SLACK_TEST_SUBJECT;
    const h = harness(undefined, actualSubject ? null : 'excluded support thread');
    const excludedSubject = actualSubject || 'Excluded support thread';
    const make = (subject, from) => h.thread('2026-10-02', subject, from);
    const allowed = make('Different support request', 'Sam <support@x.ai>');
    const excluded = [
      make('ZipWP', 'ZipWP <HELLO@NEWS.ZIPWP.COM>'),
      make('TP-Link', 'Offers <mail@newsletter.tp-link.com>'),
      make('Cloud', 'CloudPlatform-noreply@google.com'),
      make('Fwd: Re: ' + excludedSubject, 'Sam <support@x.ai>')
    ];
    h.candidates.push(...Array.from({ length: 50 }, () => excluded[0]), ...excluded.slice(1), allowed);
    h.threads.push(...excluded, allowed);
    h.context.scheduledGmailToSlack();
    const sends = h.events.filter(e => e[0] === 'send');
    assert.equal(sends.length, 1);
    assert.match(sends[0][1], /Different support request/);
    assert.deepEqual(h.events.filter(e => e[0] === 'add' && e[2] === '転送'),
      [['add', 'Different support request', '転送']]);
  });

  test(file + ': completed and manually relabeled threads never resend', () => {
    const h = harness();
    const completed = h.thread('2026-10-02', 'old delivery', undefined, ['転送', 'slack転送済み']);
    h.threads.push(completed);
    h.candidates.push(completed);
    h.context.scheduledGmailToSlack();
    assert.deepEqual(h.events.filter(e => e[0] !== 'search'), [['remove', 'old delivery', '転送']]);
  });

  test(file + ': message sender and thread subject labels apply at both stages and in diagnostics', () => {
    const h = harness();
    h.exclusionLabels.set('slack除外/送信元', { getId: () => 'sender-label-id' });
    h.senderPages.set(undefined, { messages: [{ id: 'marked' }], nextPageToken: 'next' });
    h.senderPages.set('next', { messages: [{ id: 'also-marked' }] });
    h.senderHeaders.set('marked', 'News <BLOCKED@example.invalid>');
    h.senderHeaders.set('also-marked', 'another@example.invalid');

    const make = (subject, from) => h.thread('2026-10-02', subject, from);
    const subjectReference = make('  Re: Fwd: EXCLUDED topic  ');
    const subjectOffsets = [];
    h.exclusionLabels.set('slack除外/件名', { getThreads: (offset, limit) => {
      subjectOffsets.push(offset);
      return offset === 0 ? Array.from({ length: limit }, () => make('Other topic')) : [subjectReference];
    } });
    const excluded = [make('Other mail', 'blocked@example.invalid'),
      make('Another mail', 'another@example.invalid'), make('fw: excluded TOPIC')];
    const allowed = make('Excluded topic update', 'unlabeled-participant@example.invalid');
    h.candidates.push(...excluded, allowed);
    h.threads.push(...excluded, allowed);

    const status = h.context.getGmailToSlackStatus();
    assert.equal(status.labeled_eligible_count, 1);
    assert.equal(status.labeled_other_excluded_count, 3);
    assert.equal(status.search_candidate_count_up_to_50, 1);
    h.context.scheduledGmailToSlack();
    assert.deepEqual(subjectOffsets, [0, 50]);
    assert.deepEqual(h.labelReads, ['slack除外/送信元', 'slack除外/件名']);
    assert.deepEqual(h.events.filter(e => e[0] === 'add' && e[2] === '転送'),
      [['add', 'Excluded topic update', '転送']]);
    const sends = h.events.filter(e => e[0] === 'send');
    assert.equal(sends.length, 1);
    assert.match(sends[0][1], /Excluded topic update/);
  });

  test(file + ': caches missing labels and picks up label additions and removals after expiry', () => {
    const h = harness();
    const candidate = h.thread('2026-10-02', 'Restore after removal', 'blocked@example.invalid');
    h.candidates.push(candidate);
    const count = () => h.context.getGmailToSlackStatus().search_candidate_count_up_to_50;

    assert.equal(count(), 1);
    h.exclusionLabels.set('slack除外/送信元', { getId: () => 'sender-label-id' });
    h.senderPages.set(undefined, { messages: [{ id: 'marked' }] });
    h.senderHeaders.set('marked', 'blocked@example.invalid');
    h.advanceCacheTime(899);
    assert.equal(count(), 1);
    h.advanceCacheTime(1);
    assert.equal(count(), 0);

    h.senderPages.clear();
    assert.equal(count(), 0);
    h.advanceCacheTime(900);
    assert.equal(count(), 1);
    assert.equal(h.labelReads.length, 6);
  });

  test(file + ': Slack success survives failed Gmail label update and lock overlap', () => {
    const h = harness();
    const thread = h.thread('2026-10-02', 'interrupted');
    const updateLabel = thread.addLabel;
    thread.addLabel = () => { throw Error('Gmail write failed'); };
    h.threads.push(thread);
    h.setLocked(true);
    h.context.forwardLabeledGmailToSlack();
    assert.equal(h.events.length, 0);
    h.setLocked(false);
    assert.throws(() => h.context.forwardLabeledGmailToSlack(), /Gmail write failed/);
    thread.addLabel = updateLabel;
    h.context.forwardLabeledGmailToSlack();
    assert.deepEqual(h.events.map(e => e[0]), ['send', 'add', 'remove']);
  });

  test(file + ': Slack HTTP failure leaves the thread queued for retry', () => {
    const h = harness();
    h.threads.push(h.thread('2026-10-02', 'retry'));
    h.setResponseCode(503);
    h.context.forwardLabeledGmailToSlack();
    assert.deepEqual(h.events.map(e => e[0]), ['send']);
    assert.equal(h.properties.GMAIL_TO_SLACK_SENT_retry, undefined);
    h.setResponseCode(200);
    h.context.forwardLabeledGmailToSlack();
    assert.deepEqual(h.events.map(e => e[0]), ['send', 'send', 'add', 'remove']);
  });
}
