/**
 * Gmail -> Slack notifier for Google Apps Script.
 *
 * Run this project under seemore.co.ltd@gmail.com.
 * Store the Slack incoming webhook URL in Script Properties as SLACK_WEBHOOK_URL.
 */
const GMAIL_TO_SLACK_SENT_PREFIX = "GMAIL_TO_SLACK_SENT_";
const GMAIL_TO_SLACK_SENT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const GMAIL_TO_SLACK_EXCLUSIONS_CACHE_KEY = "gmail-to-slack-exclusions-v1";
const GMAIL_TO_SLACK_EXCLUSIONS_CACHE_SECONDS = 15 * 60;
// Keep the private support thread subject out of the public repository.
const GMAIL_TO_SLACK_EXCLUDED_SUBJECT_SHA256 = "IF0vlKK/lltRqMj6hYFVAbqWW1NRVfEFDM4BTH47Sfk=";

function forwardLabeledGmailToSlack() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(0)) return;
  try {
    forwardLabeledGmailToSlack_();
  } finally {
    lock.releaseLock();
  }
}

function forwardLabeledGmailToSlack_() {
  const startAt = getGmailToSlackStartAt_();
  const TARGET_LABEL = "転送";
  const DONE_LABEL = "slack転送済み";
  const WEBHOOK_URL = getSlackWebhookUrl_();

  const targetLabel = GmailApp.getUserLabelByName(TARGET_LABEL);
  if (!targetLabel) return;

  const properties = PropertiesService.getScriptProperties();
  const sent = properties.getProperties();
  const cutoff = Date.now() - GMAIL_TO_SLACK_SENT_RETENTION_MS;
  for (const key of Object.keys(sent)) {
    if (key.startsWith(GMAIL_TO_SLACK_SENT_PREFIX) && Number(sent[key]) < cutoff) {
      properties.deleteProperty(key);
    }
  }

  const threads = targetLabel.getThreads();
  if (!threads.length) return;
  const exclusions = getGmailToSlackLabelExclusions_();

  threads.forEach(function(thread) {
    const messages = thread.getMessages();
    const message = messages[messages.length - 1];
    if (!isGmailToSlackMessageEligible_(message, startAt, exclusions)) return;

    const sentKey = GMAIL_TO_SLACK_SENT_PREFIX + message.getId();
    if (hasGmailToSlackDoneLabel_(thread, DONE_LABEL) || sent[sentKey]) {
      completeGmailToSlackThread_(thread, targetLabel, DONE_LABEL);
      return;
    }

    const subject = message.getSubject() || "(件名なし)";
    const from = message.getFrom() || "";
    const date = Utilities.formatDate(message.getDate(), "Asia/Tokyo", "yyyy/MM/dd HH:mm");

    const body = (message.getPlainBody() || "")
      .replace(/\s+/g, " ")
      .trim();
    const excerpt = body.slice(0, 300) + (body.length > 300 ? "…" : "");

    const gmailUrl = buildGmailThreadUrl_(thread);
    const shortUrl = slackLinkText_(gmailUrl, "メールを開く");

    const text = [
      "📩 *Gmail通知*",
      `*件名:* ${subject}`,
      `*送信元:* ${from}`,
      `*日時:* ${date}`,
      `*リンク:* ${shortUrl}`,
      "─────────────",
      excerpt
    ].join("\n");

    const res = UrlFetchApp.fetch(WEBHOOK_URL, {
      method: "post",
      contentType: "application/json",
      payload: JSON.stringify({ text: text }),
      muteHttpExceptions: true
    });

    if (res.getResponseCode() === 200) {
      try {
        properties.setProperty(sentKey, String(Date.now()));
      } finally {
        completeGmailToSlackThread_(thread, targetLabel, DONE_LABEL);
      }
    } else {
      Logger.log("Slack送信失敗: " + res.getResponseCode());
    }
  });
}

function completeGmailToSlackThread_(thread, targetLabel, doneLabelName) {
  if (!hasGmailToSlackDoneLabel_(thread, doneLabelName)) {
    thread.addLabel(getOrCreateGmailLabel_(doneLabelName));
  }
  thread.removeLabel(targetLabel);
}

function hasGmailToSlackDoneLabel_(thread, doneLabelName) {
  return thread.getLabels().some(label => label.getName() === doneLabelName);
}

function normalizeGmailToSlackAddress_(value) {
  const from = (value || "").trim().toLowerCase();
  return (from.match(/<([^<>]+)>\s*$/)?.[1] || from).trim();
}

function normalizeGmailToSlackSubject_(value) {
  return (value || "").trim()
    .replace(/^(?:(?:re|fwd?):\s*)+/i, "")
    .trim()
    .toLowerCase();
}

function getGmailToSlackLabelExclusions_() {
  const cache = CacheService.getUserCache();
  const cached = cache.get(GMAIL_TO_SLACK_EXCLUSIONS_CACHE_KEY);
  if (cached) {
    const { addresses, subjects } = JSON.parse(cached);
    return { addresses: new Set(addresses), subjects: new Set(subjects) };
  }

  const addresses = new Set();
  const senderLabel = GmailApp.getUserLabelByName("slack除外/送信元");
  if (senderLabel) {
    // GmailApp exposes thread labels only. Query message labels to avoid blocking other participants.
    let pageToken;
    do {
      const page = Gmail.Users.Messages.list("me", {
        labelIds: [senderLabel.getId()], includeSpamTrash: true,
        maxResults: 500, pageToken: pageToken
      });
      for (const { id } of page.messages || []) {
        const message = Gmail.Users.Messages.get("me", id, {
          format: "metadata", metadataHeaders: ["From"]
        });
        const from = (message.payload?.headers || []).find(header => header.name.toLowerCase() === "from");
        const address = normalizeGmailToSlackAddress_(from?.value);
        if (address) addresses.add(address);
      }
      pageToken = page.nextPageToken;
    } while (pageToken);
  }

  const subjects = new Set();
  const subjectLabel = GmailApp.getUserLabelByName("slack除外/件名");
  if (subjectLabel) {
    const limit = 50;
    for (let offset = 0; ; offset += limit) {
      const threads = subjectLabel.getThreads(offset, limit);
      for (const thread of threads) {
        subjects.add(normalizeGmailToSlackSubject_(thread.getFirstMessageSubject()));
      }
      if (threads.length < limit) break;
    }
  }

  const serialized = JSON.stringify({ addresses: [...addresses], subjects: [...subjects] });
  if (Utilities.newBlob(serialized).getBytes().length <= 100 * 1024) {
    cache.put(GMAIL_TO_SLACK_EXCLUSIONS_CACHE_KEY, serialized, GMAIL_TO_SLACK_EXCLUSIONS_CACHE_SECONDS);
  }
  return { addresses, subjects };
}

function isGmailToSlackMessageEligible_(message, startAt, exclusions) {
  if (!message || message.getDate().getTime() <= startAt) return false;

  const address = normalizeGmailToSlackAddress_(message.getFrom());
  const domain = address.split("@")[1];
  const subject = normalizeGmailToSlackSubject_(message.getSubject());
  return address !== "hello@news.zipwp.com"
    && address !== "cloudplatform-noreply@google.com"
    && domain !== "newsletter.tp-link.com"
    && !exclusions.addresses.has(address)
    && !exclusions.subjects.has(subject)
    && Utilities.base64Encode(Utilities.computeDigest(
      Utilities.DigestAlgorithm.SHA_256, subject, Utilities.Charset.UTF_8
    )) !== GMAIL_TO_SLACK_EXCLUDED_SUBJECT_SHA256;
}

function scheduledGmailToSlack() {
  labelGmailToSlackTargets();
  forwardLabeledGmailToSlack();
}

function labelGmailToSlackTargets() {
  getGmailToSlackStartAt_();
  const TARGET_LABEL = "転送";
  const DONE_LABEL = "slack転送済み";
  const targetLabel = getOrCreateGmailLabel_(TARGET_LABEL);

  labelGmailToSlackTargets_(targetLabel, TARGET_LABEL, DONE_LABEL);
}

function labelGmailToSlackTargets_(targetLabel, targetLabelName, doneLabelName) {
  const startAt = getGmailToSlackStartAt_();
  const threads = findGmailToSlackCandidates_(targetLabelName, doneLabelName, startAt);
  Logger.log("転送ラベル付与対象: " + threads.length + "件");
  threads.forEach(thread => thread.addLabel(targetLabel));
}

function findGmailToSlackCandidates_(targetLabelName, doneLabelName, startAt, exclusions) {
  const query = buildGmailToSlackQuery_(targetLabelName, doneLabelName, startAt);
  const limit = 50;
  const candidates = [];
  for (let offset = 0; candidates.length < limit; offset += limit) {
    const threads = GmailApp.search(query, offset, limit);
    if (threads.length && !exclusions) exclusions = getGmailToSlackLabelExclusions_();
    for (const thread of threads) {
      const messages = thread.getMessages();
      if (!hasGmailToSlackDoneLabel_(thread, doneLabelName)
          && isGmailToSlackMessageEligible_(messages[messages.length - 1], startAt, exclusions)) {
        candidates.push(thread);
        if (candidates.length === limit) break;
      }
    }
    if (threads.length < limit) break;
  }
  return candidates;
}

function buildGmailToSlackQuery_(targetLabelName, doneLabelName, startAt) {
  const parts = [
    "in:inbox",
    "newer_than:14d",
    `-label:${doneLabelName}`,
    "-from:me",
    "-subject:セキュリティ",
    `-subject:"Notion Team"`,
    "-subject:security",
    "-subject:不審なアクティビティ",
    `-subject:"Google で iPhone のセットアップを完了しましょう"`,
    "-subject:件の未読メッセージがあります",
    `-subject:"Set preferences, add memory, and choose a look"`,
    "-subject:Notionでチームに参加しましょう",
    "-subject:平素はエックスサーバーをご利用いただき誠にありがとうございます。",
    "-from:info@tamaseika.com",
    "-from:no-reply@accounts.google.com",
    "-from:security-noreply@accountprotection.microsoft.com",
    "-from:mail@mail.adobe.com"
  ];

  parts.push(`-label:${targetLabelName}`);
  parts.push("after:" + Math.floor(startAt / 1000));

  return parts.join(" ");
}

function getOrCreateGmailLabel_(labelName) {
  return GmailApp.getUserLabelByName(labelName) || GmailApp.createLabel(labelName);
}

function installGmailToSlackTrigger() {
  assertExpectedGmailAccount_("seemore.co.ltd@gmail.com");
  getGmailToSlackStartAt_();
  removeGmailToSlackTrigger();

  ScriptApp.newTrigger("scheduledGmailToSlack")
    .timeBased()
    .everyMinutes(5)
    .create();
}

// Re-running this function preserves the boundary so retries cannot lose new mail.
function resumeGmailToSlackFromNow() {
  assertExpectedGmailAccount_("seemore.co.ltd@gmail.com");
  const properties = PropertiesService.getScriptProperties();
  if (!properties.getProperty("GMAIL_TO_SLACK_START_AT")) {
    properties.setProperty("GMAIL_TO_SLACK_START_AT", new Date().toISOString());
  }
  getSlackWebhookUrl_();
  installGmailToSlackTrigger();
  return getGmailToSlackStatus();
}

function getGmailToSlackStartAt_() {
  const value = PropertiesService.getScriptProperties().getProperty("GMAIL_TO_SLACK_START_AT");
  const timestamp = Date.parse(value || "");
  if (!Number.isFinite(timestamp) || timestamp <= 0 || timestamp > Date.now()) {
    throw new Error("Set a valid GMAIL_TO_SLACK_START_AT before forwarding. No mail was sent.");
  }
  return timestamp;
}

// Read-only diagnosis: no sending or Gmail label changes.
function getGmailToSlackStatus() {
  assertExpectedGmailAccount_("seemore.co.ltd@gmail.com");
  const startAt = getGmailToSlackStartAt_();
  const label = GmailApp.getUserLabelByName("転送");
  const threads = label ? label.getThreads() : [];
  const exclusions = threads.length ? getGmailToSlackLabelExclusions_() : undefined;
  let eligible = 0;
  let pastExcluded = 0;
  threads.forEach(function(thread) {
    const messages = thread.getMessages();
    const message = messages[messages.length - 1];
    if (message && message.getDate().getTime() <= startAt) pastExcluded++;
    if (!hasGmailToSlackDoneLabel_(thread, "slack転送済み")
        && isGmailToSlackMessageEligible_(message, startAt, exclusions)) eligible++;
  });
  const status = {
    start_at_jst: Utilities.formatDate(new Date(startAt), "Asia/Tokyo", "yyyy/MM/dd HH:mm:ss"),
    scheduled_trigger_count: ScriptApp.getProjectTriggers().filter(function(trigger) {
      return trigger.getHandlerFunction() === "scheduledGmailToSlack";
    }).length,
    labeled_eligible_count: eligible,
    labeled_past_excluded_count: pastExcluded,
    labeled_other_excluded_count: threads.length - eligible - pastExcluded,
    search_candidate_count_up_to_50: findGmailToSlackCandidates_("転送", "slack転送済み", startAt, exclusions).length
  };
  Logger.log(JSON.stringify(status));
  return status;
}

function removeGmailToSlackTrigger() {
  const handlerFunctions = [
    "scheduledGmailToSlack",
    "forwardLabeledGmailToSlack",
    "labelGmailToSlackTargets"
  ];

  ScriptApp.getProjectTriggers().forEach(function(trigger) {
    if (handlerFunctions.indexOf(trigger.getHandlerFunction()) !== -1) {
      ScriptApp.deleteTrigger(trigger);
    }
  });
}

function buildGmailThreadUrl_(thread) {
  return "https://mail.google.com/mail/u/0/#all/" + thread.getId();
}

function slackLinkText_(url, label) {
  return "<" + url + "|" + String(label || "リンク").replace(/[<>|]/g, " ").trim() + ">";
}

function getSlackWebhookUrl_() {
  const url = PropertiesService.getScriptProperties().getProperty("SLACK_WEBHOOK_URL");
  if (!url) {
    throw new Error("Set the SLACK_WEBHOOK_URL script property before running.");
  }
  return url;
}

function assertExpectedGmailAccount_(expectedEmail) {
  const expected = String(expectedEmail || "").toLowerCase();
  const active = getSessionEmail_("getActiveUser");
  const effective = getSessionEmail_("getEffectiveUser");
  const actual = (active || effective || "").toLowerCase();

  if (!actual) {
    throw new Error("Could not verify the running Google account. Expected " + expectedEmail + ".");
  }

  if (actual !== expected) {
    throw new Error("Wrong Gmail account for Slack forwarding: " + actual + ". Expected " + expectedEmail + ".");
  }
}

function getSessionEmail_(methodName) {
  try {
    const user = Session[methodName]();
    return user && user.getEmail ? String(user.getEmail() || "") : "";
  } catch (e) {
    return "";
  }
}
