import test from "node:test";
import assert from "node:assert/strict";
import {
  buildCalendarEventModel,
  buildGoogleAuthUrl,
  shouldSyncJobToCalendar,
} from "../scripts/calendar-sync.mjs";

const now = Date.parse("2026-02-10T12:00:00Z");
const day = 24 * 60 * 60 * 1000;

test("closed jobs remove even a previously scheduled interview", () => {
  for (const status of ["Not Selected", "Closed / On Hold", "Interview Lost", "Email Bounced", "Archived"]) {
    assert.equal(shouldSyncJobToCalendar({ status, interviewAt: "2026-02-12T10:00:00Z" }), "delete", status);
  }
  for (const status of ["Interview", "Assessment", "Offer"]) {
    assert.equal(shouldSyncJobToCalendar({ status }), "upsert", status);
  }
  assert.equal(shouldSyncJobToCalendar(), "skip");
});

test("follow-ups become eligible at exactly six days", (t) => {
  t.mock.method(Date, "now", () => now);
  for (const status of ["Applied", "Awaiting Response"]) {
    const sync = (appliedAt) => shouldSyncJobToCalendar({ status, appliedAt });
    assert.equal(sync(undefined), "skip");
    assert.equal(sync("invalid"), "skip");
    assert.equal(sync(new Date(now - 6 * day + 1).toISOString()), "skip");
    assert.equal(sync(new Date(now - 6 * day).toISOString()), "upsert");
  }
});

test("an explicit interview keeps its offset and minutes without optional job details", () => {
  const job = { status: "Interview", interviewAt: "2026-02-12T09:45:00+05:30" };
  const event = buildCalendarEventModel(job);
  assert.equal(event.start.toISOString(), "2026-02-12T04:15:00.000Z");
  assert.equal(event.end.toISOString(), "2026-02-12T05:15:00.000Z");
  assert.equal(event.summary, "Interview: Employer — Role");
  assert.equal(event.location, "");
});

test("follow-ups start a week after applying and last half an hour", (t) => {
  t.mock.method(Date, "now", () => now);
  const applied = new Date(now - 6 * day);
  const event = buildCalendarEventModel({ status: "Applied", appliedAt: applied.toISOString() });
  const expected = new Date(applied.getTime() + 7 * day);
  expected.setMinutes(0, 0, 0);
  assert.equal(event.start.getTime(), expected.getTime());
  assert.equal(event.end - event.start, 30 * 60 * 1000);
});

test("Google consent requests only calendar events and respects the redirect override", () => {
  const env = { GOOGLE_CLIENT_ID: "demo", GOOGLE_REDIRECT_URI: "https://example.invalid/default" };
  const redirect = "https://example.invalid/callback?a=1&b=2";
  const url = new URL(buildGoogleAuthUrl(env, redirect));
  assert.equal(url.origin + url.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
  assert.deepEqual(url.searchParams.getAll("scope"), ["https://www.googleapis.com/auth/calendar.events"]);
  assert.equal(url.searchParams.get("redirect_uri"), redirect);
  assert.equal(url.searchParams.has("state"), false);
  const state = "opaque +/=?&scope=extra#例";
  const consent = new URL(buildGoogleAuthUrl(env, redirect, { state }));
  assert.deepEqual(consent.searchParams.getAll("state"), [state]);
  consent.searchParams.delete("state");
  assert.equal(consent.href, url.href);
  assert.equal(new URL(buildGoogleAuthUrl(env)).searchParams.get("redirect_uri"), env.GOOGLE_REDIRECT_URI);
  assert.throws(() => buildGoogleAuthUrl({}), /GOOGLE_CLIENT_ID/);
});
