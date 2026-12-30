import assert from "node:assert/strict";
import test from "node:test";
import { checkSummaryRange, reconcileStage, summarizeStages } from "../../../lib/hydro/anaArchive.ts";
import { createAnaAdapter } from "../../../lib/hydro/providers/anaAdapter.ts";

const from = "2026-12-31T23:00:00.000Z";
const to = "2027-01-01T00:00:00.000Z";
const stage = (minute: number, stageM: number | null) => ({
  measuredAt: new Date(Date.parse(from) + minute * 60_000).toISOString(), updatedAt: null, stageM,
});

test("derived UTC intervals are aligned, exclusive at the end and bounded", () => {
  checkSummaryRange(from, to, "hour");
  assert.throws(() => checkSummaryRange(from, to, "day"), RangeError);
  assert.throws(() => checkSummaryRange(to, from, "hour"), RangeError);
  assert.throws(() => checkSummaryRange(to, "2027-02-02T00:00:00.000Z", "day"), RangeError);
  assert.throws(() => checkSummaryRange(from, "2027-02-30T00:00:00.000Z", "hour"), RangeError);
});

test("hourly prefix compaction keeps zero, nulls, earliest equal peak and gap across expiry", () => {
  const rows = [stage(0, 0), stage(15, 4), stage(30, null), stage(45, 4)];
  const sealed = summarizeStages("synthetic", "hour", [], rows.slice(0, 2));
  const merged = summarizeStages("synthetic", "hour", sealed, rows.slice(2));
  assert.deepEqual(merged, summarizeStages("synthetic", "hour", [], rows));
  assert.equal(merged[0].minM, 0);
  assert.equal(merged[0].peakAt, rows[1].measuredAt);
  assert.equal(merged[0].maxGapMs, 1_800_000);
  assert.equal(merged[0].coverage, null);
  assert.throws(() => summarizeStages("observed", "day", sealed, []), /Incompatible/);
  assert.throws(() => summarizeStages("synthetic", "hour", sealed, rows), /Overlapping/);
});

test("same-revision discrepancy remains unknown until a newer source correction", () => {
  const counts = { inserted: 0, duplicated: 0, revised: 0, conflicts: 0, superseded: 0 };
  const first = stage(0, 0);
  assert.equal(reconcileStage(undefined, first, counts), first);
  const conflict = reconcileStage(first, stage(0, 1), counts);
  assert.equal(conflict?.stageM, null);
  assert.equal(conflict?.conflict, true);
  assert.equal(reconcileStage(conflict!, first, counts), null);
  const revision = { ...first, updatedAt: to };
  assert.equal(reconcileStage(conflict!, revision, counts), revision);
  assert.equal(reconcileStage(revision, first, counts), null);
  assert.deepEqual(counts, { inserted: 1, duplicated: 1, revised: 1, conflicts: 1, superseded: 1 });
});

test("timeout and 401 renewal consume data attempts, blocked reservation prevents fetch", async () => {
  let auth = 0, reservations = 0, sent = 0;
  const adapter = createAnaAdapter({
    identifier: "test", password: "test", reauthOn401: true, now: () => Date.parse(from),
    sleep: async () => {}, onAuthenticationAttempt: () => { auth++; },
    beforeDataAttempt: async () => {
      reservations++;
      if (reservations > 2) throw new Error("budget exhausted");
    },
    fetcher: async input => {
      if (String(input).endsWith("/OAUth/v1")) {
        return Response.json({ code: 200, items: { tokenautenticacao: "test-session" } });
      }
      if (++sent === 1) throw new DOMException("try again", "TimeoutError");
      return new Response(null, { status: 401 });
    },
  });
  await assert.rejects(adapter(), /budget exhausted/);
  assert.deepEqual({ auth, sent, reservations }, { auth: 2, sent: 2, reservations: 3 });
});

test("Retry-After longer than available budget is never shortened", async () => {
  let attempts = 0;
  const adapter = createAnaAdapter({
    identifier: "test", password: "test", now: () => Date.parse(from),
    sleep: async () => { throw new Error("Must not retry early"); },
    beforeDataAttempt: async () => { attempts++; },
    fetcher: async input => String(input).endsWith("/OAUth/v1")
      ? Response.json({ code: 200, items: { tokenautenticacao: "test-session" } })
      : new Response(null, { status: 429, headers: { "Retry-After": "30" } }),
  });
  await assert.rejects(adapter(), /429/);
  assert.equal(attempts, 1);
});
