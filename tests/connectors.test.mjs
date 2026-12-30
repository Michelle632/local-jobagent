import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "jobagent-connectors-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await cp(new URL("../scripts/", import.meta.url), path.join(dir, "scripts"), { recursive: true });
  return name => import(pathToFileURL(path.join(dir, "scripts", name + ".mjs")));
}

function mockTls(t, onConnect) {
  t.mock.method(tls, "connect", (port, host) => {
    assert.equal(host, "mail.fixture.invalid");
    const socket = new EventEmitter();
    socket.setTimeout = () => {};
    socket.end = socket.destroy = () => {};
    const speak = data => socket.emit("data", Buffer.from(data));
    queueMicrotask(() => speak(port === 993 ? "* OK fixture IMAP\r\n" : "220 fixture SMTP\r\n"));
    socket.write = onConnect(speak);
    return socket;
  });
}

function fixtureEnv(t, env) {
  const before = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

test("India eligibility requires an explicit location and respects restrictions", async t => {
  const load = await fixture(t);
  const { isIndiaEligible } = await load("discover");
  for (const location of ["Bengaluru", "India", "Remote worldwide", "Remote - Worldwide", "Remote (Worldwide)"]) {
    assert.equal(isIndiaEligible(location), true, location);
  }
  for (const location of ["Remote", "Berlin", "Worldwide except India", "Remote (Worldwide) except India", "Remote (US only)"]) {
    assert.equal(isIndiaEligible(location), false, location);
  }
  assert.equal(isIndiaEligible("Remote", ["India"]), true);
  assert.equal(isIndiaEligible("Worldwide", ["Germany"]), false);
});

test("UK searches recognize regions without changing the city spelling", async t => {
  const load = await fixture(t);
  const { extractUkCity, isUkSearch } = await load("discover");
  assert.equal(extractUkCity("London, UK"), "London");
  assert.equal(extractUkCity("Hybrid | Milton Keynes, united kingdom"), "Milton Keynes");
  assert.equal(extractUkCity("Remote, UK"), "");
  assert.equal(isUkSearch("lOnDoN", {}), true);
  assert.equal(isUkSearch("Milton Keynes, uk", {}), true);
  assert.equal(isUkSearch("Berlin, Germany", {}), false);
});

test("query slugs collapse punctuation and whitespace without leaving edge separators", async t => {
  const load = await fixture(t);
  const { slugifyQuery } = await load("discover");
  assert.equal(slugifyQuery("  Health & Safety   Officer! "), "health-safety-officer");
  assert.equal(slugifyQuery("Café — Assistant"), "caf-assistant");
  assert.equal(slugifyQuery("東京"), "");
  assert.equal(slugifyQuery(""), "");
});

test("discovery normalizes every configured connector and isolates malformed dates", async t => {
  const load = await fixture(t);
  const { discoverJobs } = await load("discover");
  const { loadTracker } = await load("copilot-helpers");
  const url = name => "https://jobs.fixture.invalid/" + name;
  const profile = { preferences: {
    searchLocation: "Leeds, UK", searchKeywords: ["Support"], rssFeeds: [url("rss")],
    atsBoards: ["greenhouse", "ashby", "lever"].map(type => ({ type, slug: "fixture", company: type })),
  } };
  const fetchImpl = async value => {
    switch (new URL(value).hostname) {
      case "api.adzuna.com": return { results: [
        { company: { display_name: "Adzuna" }, title: "Support analyst", redirect_url: url("adzuna-bad-date"), created: "unknown" },
        { company: { display_name: "Adzuna Two" }, title: "Support analyst", redirect_url: url("adzuna") },
      ] };
      case "www.reed.co.uk": return { results: [{ employerName: "Reed", jobTitle: "Support analyst", jobUrl: url("reed") }] };
      case "remotive.com": return { jobs: [{ company_name: "Remotive", title: "Support analyst", url: url("remotive") }] };
      case "www.arbeitnow.com": return { data: [{ company_name: "Arbeitnow", title: "Support analyst", url: url("arbeitnow") }] };
      case "himalayas.app": return { jobs: [{ companyName: "Himalayas", title: "Support analyst", applicationLink: url("himalayas") }] };
      case "boards-api.greenhouse.io": return { jobs: [{ title: "Support analyst", absolute_url: url("greenhouse") }] };
      case "api.ashbyhq.com": return { jobs: [{ title: "Support analyst", applyUrl: url("ashby") }] };
      case "api.lever.co": return [{ text: "Support analyst", hostedUrl: url("lever-info"), applyUrl: url("lever") }];
      default: throw new Error("Unexpected fixture endpoint");
    }
  };
  const run = env => discoverJobs({ profile, env, fetchImpl,
    fetchTextImpl: async () => "",
    fetchFeedImpl: async () => "<rss><item><title>Support analyst - Fixture RSS</title><link>" + url("feed") + "</link></item></rss>",
  });
  const config = { ADZUNA_APP_ID: "fixture", ADZUNA_APP_KEY: "fixture", REED_API_KEY: "fixture" };
  const result = await run(config);
  assert.equal(result.addedCount, 10, JSON.stringify(result));
  assert.ok(result.sources.every(source => !source.error));
  assert.equal(loadTracker().find(job => job.portal === "Lever").applyUrl, url("lever"));
  assert.equal(loadTracker().find(job => job.applyUrl === url("adzuna-bad-date")).postedAt, "");
  assert.equal((await run(config)).addedCount, 0);
  profile.preferences.indiaOnly = true;
  const india = await run(config);
  assert.ok(india.sources.every(source => !source.source.startsWith("Reed") && !source.source.startsWith("NHS Jobs")));
});

test("IMAP reads a synthetic mailbox, handles byte-counted text and persists only outside dry runs", async t => {
  const load = await fixture(t);
  const { loadTracker, saveTracker } = await load("copilot-helpers");
  const { syncEmailOutcomes } = await load("gmail-sync");
  const commands = [];
  fixtureEnv(t, {
    GMAIL_USER: "applicant@fixture.invalid", GMAIL_APP_PASSWORD: "fixture-password",
    IMAP_HOST: "mail.fixture.invalid", IMAP_PORT: "993",
  });
  saveTracker([{ id: "interview-fixture", status: "Awaiting Response", title: "Fixture Engineer", company: "Fixture Studio",
    contactEmail: "recruiting@fixture.invalid", appliedAt: "2026-01-01T12:00:00Z" }]);
  mockTls(t, speak => text => {
    const [tag, ...parts] = text.trim().split(" ");
    const command = parts.join(" ");
    commands.push(command);
    if (/^UID SEARCH/.test(command)) speak("* SEARCH 42\r\n");
    if (/^UID FETCH/.test(command)) {
      const payload = command.includes("HEADER.FIELDS")
        ? "From: recruiting@fixture.invalid\r\nSubject: Interview invitation for Fixture Engineer at Fixture Studio\r\nDate: Fri, 2 Jan 2026 12:00:00 +0000\r\n\r\n"
        : "Bonjour, your interview is confirmed.\r\nA0005 OK appears in the message body\r\nRegards, Équipe";
      speak("* 1 FETCH (BODY[] {" + Buffer.byteLength(payload) + "}\r\n" + payload);
      speak(" UID 42)\r\n");
    }
    speak(tag + " OK fixture\r\n");
  });
  assert.equal((await syncEmailOutcomes({ dryRun: true, sinceDate: "01-Jan-2026" })).uniqueJobsMatched, 1);
  assert.equal(loadTracker()[0].status, "Awaiting Response");
  assert.ok(commands.includes('EXAMINE "INBOX"'));
  const report = await syncEmailOutcomes({ sinceDate: "01-Jan-2026" });
  assert.equal(report.uniqueJobsMatched, 1);
  assert.equal(loadTracker()[0].status, "Interview");
  assert.match(loadTracker()[0].outcomeEmailSnippet, /Équipe/);
  assert.ok(commands.includes('SELECT "INBOX"'));
  assert.ok(commands.every(line => !/UID STORE|CREATE/.test(line)));
});

test("SMTP preview is offline and confirmed test mail preserves concurrent tracker edits", async t => {
  const load = await fixture(t);
  const { loadTracker, loadSentLog, saveProfile, saveTracker, TAILORED_DIR } = await load("copilot-helpers");
  const { sendEmailApplication } = await load("email-apply");
  fixtureEnv(t, { SMTP_HOST: "mail.fixture.invalid", SMTP_PORT: "465",
    SMTP_USER: "sender@fixture.invalid", SMTP_PASS: "fixture-password" });
  const job = { id: "email-fixture", status: "Ready to Apply", title: "Fixture Engineer", company: "Fixture Studio",
    tailoredPdfFile: "synthetic.pdf" };
  saveTracker([job]);
  saveProfile({ fullName: "Synthetic Candidate", email: "sender@fixture.invalid" });
  let connections = 0;
  mockTls(t, speak => {
    connections++;
    const replies = ["250-test\r\n250 ready", "334 username", "334 password", "235 ok", "250 ok", "250 ok", "354 go"];
    return text => {
      if (text === "QUIT\r\n") return;
      if (replies.length) {
        speak(replies.shift());
        setImmediate(() => speak("\r\n"));
      } else {
        const encodedBody = text.split("\r\n\r\n")[1];
        assert.equal(Buffer.from(encodedBody, "base64").toString("utf8"), "Fixture message");
        saveTracker([{ ...loadTracker()[0], location: "Updated during SMTP send" }, { id: "another-job" }]);
        speak("250 accepted\r\n");
      }
    };
  });
  const mail = { jobId: job.id, to: "recruiting@fixture.invalid", subject: "Fixture application",
    body: "Fixture message", attachCv: false };
  assert.ok((await sendEmailApplication({ ...mail, dryRun: true })).dryRun);
  await assert.rejects(sendEmailApplication(mail), /explicitly confirm/);
  assert.equal(connections, 0);
  assert.ok((await sendEmailApplication({ ...mail, confirmed: true })).ok);
  assert.equal(loadSentLog().length, 1);
  assert.equal(loadTracker()[0].location, "Updated during SMTP send");
  assert.equal(loadTracker()[0].status, "Awaiting Response");
  assert.equal(loadTracker()[1].id, "another-job");
  await assert.rejects(sendEmailApplication({ ...mail, confirmed: true }), /already been sent/);
  assert.equal(connections, 1);
  saveTracker([{ ...job, status: "Interview" }]);
  assert.ok((await sendEmailApplication({ ...mail, confirmed: true, followUp: true })).ok);
  assert.equal(loadTracker()[0].status, "Interview");
  assert.equal(loadSentLog().filter(entry => entry.followUp).length, 1);

  const file = path.join(TAILORED_DIR, job.tailoredPdfFile);
  await writeFile(file, "%PDF- fixture version one");
  const request = { ...mail, to: "other@fixture.invalid", attachCv: true, attachment: "tailored" };
  const preview = await sendEmailApplication({ ...request, dryRun: true });
  await writeFile(file, "%PDF- fixture version two");
  await assert.rejects(sendEmailApplication({ ...request, confirmed: true, reviewedCvDigest: preview.cvDigest }), /attachment changed/i);
  assert.equal(connections, 2);
});

test("calendar records an accepted event even if the second connector fails", async t => {
  const load = await fixture(t);
  const { loadTracker, saveTracker } = await load("copilot-helpers");
  const { syncCalendar, getCalendarFeedJobs } = await load("calendar-sync");
  const original = { id: "event-fixture", status: "Interview", title: "Fixture Engineer", company: "Fixture Studio",
    interviewAt: "2027-01-01T10:00:00Z" };
  saveTracker([original]);
  assert.deepEqual(getCalendarFeedJobs([original, { ...original, status: "Closed / On Hold" }]), [original]);
  const env = { GOOGLE_CLIENT_ID: "fixture", GOOGLE_CLIENT_SECRET: "fixture", GOOGLE_REFRESH_TOKEN: "fixture",
    CALDAV_URL: "https://calendar.fixture.invalid/test/", CALDAV_USER: "fixture", CALDAV_PASS: "fixture" };
  let creates = 0;
  const fetchImpl = async (url, request) => {
    if (new URL(url).hostname === "oauth2.googleapis.com") return Response.json({ access_token: "fixture" });
    if (request.method === "POST") {
      creates++;
      saveTracker([{ ...original, outcomeReason: "Saved a note during sync" }, { id: "another-job" }]);
      return Response.json({ id: "fixture-event" });
    }
    if (request.method === "PATCH") return Response.json({ id: "fixture-event" });
    assert.equal(request.method, "PUT");
    return new Response(null, { status: 503 });
  };
  await assert.rejects(syncCalendar({ env, fetchImpl }), /CalDAV PUT HTTP 503/);
  assert.deepEqual(loadTracker(), [{ ...original, outcomeReason: "Saved a note during sync", googleEventId: "fixture-event" }, { id: "another-job" }]);
  await assert.rejects(syncCalendar({ env, fetchImpl }), /CalDAV PUT HTTP 503/);
  assert.equal(creates, 1);
});

test("extension sends a captured synthetic listing to the local Add Job preview", async () => {
  const popup = await readFile(new URL("../extension/popup.js", import.meta.url), "utf8");
  const fields = new Map(["f", "status", "url", "portal", "title", "company", "desc", "email", "save", "location"]
    .map(id => [id, { value: "" }]));
  let submit;
  let opened;
  fields.get("f").addEventListener = (event, handler) => {
    assert.equal(event, "submit");
    submit = handler;
  };
  const ready = runInNewContext(popup, {
    URL,
    document: { getElementById: id => fields.get(id) },
    chrome: {
      tabs: {
        query: async () => [{ id: 1, url: "https://jobs.fixture.invalid/role", title: "Fixture Role | Fixture Employer" }],
        create: async ({ url }) => { opened = new URL(url); },
      },
      scripting: { executeScript: async () => [{ result: { sel: "Synthetic job description", mail: "hiring@fixture.invalid" } }] },
    },
  });
  await ready;
  await submit({ preventDefault() {} });
  assert.equal(opened.origin, "http://127.0.0.1:4456");
  const clip = JSON.parse(decodeURIComponent(opened.hash.slice("#clip=".length)));
  assert.equal(clip.title, "Fixture Role");
  assert.equal(clip.company, "Fixture Employer");
  assert.equal(clip.description, "Synthetic job description");
  assert.equal(clip.contactEmail, "hiring@fixture.invalid");
});
