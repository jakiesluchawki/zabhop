import test from "node:test";
import assert from "node:assert/strict";
import { keepStartedPlan, queueContext, temperatureRange, visitContext, weatherHeadline } from "../src/visitContext.js";
import { assessThreeDayWeather, recommendVisitLength } from "../src/weatherPlan.js";
import { evaluateMemberEligibility } from "../src/planner.js";
import { loadLiveSnapshot, PUBLIC_APP_URL } from "../src/native.js";

const open = { state: "open", confirmed: true, date: "2026-12-13", opensAt: "11:30", closesAt: "18:30", title: "Winter Kingdom" };

test("brak i przeterminowany kalendarz dają szkic, nie obietnicę działającego parku", () => {
  for (const park of [null, { state: "unknown" }, { state: "unknown", reason: "stale" }]) {
    assert.equal(visitContext(park).state, "draft");
    assert.equal(visitContext(park).actionable, false);
    assert.equal(weatherHeadline({ park, recommendation: { score: 98, headline: "Jedź teraz" } }), "Najpierw potwierdź termin.");
  }
});

test("zimowy kalendarz nie potwierdza letniego katalogu, a zamknięcie wygrywa z pogodą", () => {
  assert.equal(visitContext(open).state, "seasonal");
  assert.match(visitContext(open).detail, /nie oznacza dostępności/);
  assert.equal(weatherHeadline({ park: { ...open, state: "closed" }, recommendation: { score: 99 } }), "Park jest zamknięty.");
  assert.equal(visitContext({ ...open, state: "closed" }).actionable, false);
});

test("plan historyczny i dzień po godzinie zamknięcia nie prowadzą do następnej atrakcji", () => {
  assert.equal(visitContext(open, { today: "2026-12-14" }).state, "past");
  assert.equal(visitContext(open, { today: open.date, nowMinutes: 1110 }).state, "ended");
  assert.equal(visitContext(open, { today: open.date, nowMinutes: 1109 }).state, "seasonal");
});

test("kolejka w planie, aktualna migawka i przyszły dzień są osobnymi informacjami", () => {
  const queue = { isOpen: true, waitTime: 0, freshness: "fresh", stale: false, updatedAt: Date.now() };
  assert.equal(queueContext(queue, { isToday: true }).label, "Kolejka: około 0 min · sprzed chwili");
  assert.equal(queueContext(queue, { isToday: true, now: queue.updatedAt + 31 * 60_000 }).state, "unknown");
  assert.equal(queueContext({ ...queue, updatedAt: null }, { isToday: true }).state, "unknown");
  assert.equal(queueContext(queue, { isToday: true, now: queue.updatedAt - 6 * 60_000 }).state, "unknown");
  assert.equal(queueContext(queue).state, "estimate");
  assert.equal(queueContext({ ...queue, stale: true }, { isToday: true, plannedMinutes: 25 }).state, "unknown");
  assert.equal(queueContext({ ...queue, isOpen: false }, { isToday: true }).state, "closed");
  assert.equal(queueContext({ ...queue, isOpen: false, freshness: "stale" }, { isToday: true }).state, "unknown");
});

test("temperatura ujemna i jednakowe granice są czytelne", () => {
  assert.equal(temperatureRange(-1, -1), "−1°C");
  assert.equal(temperatureRange(-3, 2), "−3 do 2°C");
  assert.equal(temperatureRange(null, 2), "—");
});

test("nocne zamknięcie kolejki nie udaje awarii atrakcji podczas przyszłej wizyty", () => {
  const queue = { isOpen: false, freshness: "fresh", stale: false, updatedAt: Date.now() };
  assert.equal(queueContext(queue, { isToday: true, parkDay: open, nowMinutes: 45 }).state, "outside-hours");
  assert.equal(queueContext(queue, { isToday: true, parkDay: open, nowMinutes: 720 }).state, "closed");
  assert.equal(queueContext(queue, { isToday: true, parkDay: open, nowMinutes: 1110 }).state, "outside-hours");
});

test("rozpoczętego planu nie wolno po cichu układać od rana", () => {
  assert.equal(keepStartedPlan([]), false);
  assert.equal(keepStartedPlan(["abyssus"]), true);
  assert.equal(keepStartedPlan(null), false);
});

test("zamknięty dzień z pozostawioną wysoką oceną nie przechodzi do pary ani trójki", () => {
  const days = [0, 1, 2].map((index) => ({ index, score: 95, confidence: "wysoka", dateKey: `2026-12-${13 + index}` }));
  days[1].park = { state: "closed", confirmed: true };
  const result = recommendVisitLength(days);
  assert.equal(result.dayCount, 1);
  assert.deepEqual(result.selectedIndices, [0]);
});

test("brak potwierdzenia kalendarza jest częścią wyniku oceny, nie tylko dopiskiem UI", () => {
  const result = assessThreeDayWeather({ today: "2026-12-13", numericSourceCount: 0, days: {} }, { now: new Date("2026-12-13T08:00:00Z") });
  assert.equal(result.visit.calendarConfirmed, false);
});

test("lokalny podgląd czyta te same aktualne migawki co iOS", async () => {
  const calls = [];
  await loadLiveSnapshot("park-calendar.json", { native: false, development: true, fetchImpl: async (url) => {
    calls.push(url); return { ok: true, json: async () => ({}) };
  } });
  assert.deepEqual(calls, [`${PUBLIC_APP_URL}park-calendar.json`]);
});

test("maksymalny wzrost i wiek muszą obejmować cały wybrany przedział", () => {
  const child = { role: "child", height: 130, age: 8 };
  assert.equal(evaluateMemberEligibility({ restrictions: { maxHeight: 130, minHeightWithGuardian: 100 } }, child, { hasGuardian: true }).eligible, false);
  assert.equal(evaluateMemberEligibility({ restrictions: { minAgeWithGuardian: 4, maxAgeWithGuardian: 10 } }, child, { hasGuardian: true }).eligible, false);
  assert.equal(evaluateMemberEligibility({ restrictions: { maxHeight: 139, minHeightWithGuardian: 100 } }, child, { hasGuardian: true }).eligible, true);
  assert.equal(evaluateMemberEligibility({ restrictions: { maxHeight: 200, soloHeight: 140 } }, { role: "adult", age: 18, height: 196 }).eligible, false);
});
