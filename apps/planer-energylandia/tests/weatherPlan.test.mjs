import test from "node:test";
import assert from "node:assert/strict";
import { assessThreeDayWeather, recommendVisitLength } from "../src/weatherPlan.js";
import { RAIN_ALERT_STATE } from "../src/rainAlert.js";

function day(dateKey, score, confidence = "wysoka", index = 0) {
  return { index, dateKey, recommendation: { score, confidence } };
}

function dryHours(dateKey) {
  return Array.from({ length: 10 }, (_, index) => ({
    day: dateKey,
    hour: 10 + index,
    precipitation: 0,
    precipProbability: 10,
    thunderProbability: 0,
    gust: 20,
    temperature: 22,
    providerClasses: [0, 0, 0],
  }));
}

function officialCalendar(days, checkedAt = "2026-07-13T07:00:00.000Z") {
  return {
    schemaVersion: 1,
    source: {
      label: "Oficjalny kalendarz Energylandii",
      url: "https://energylandia.pl/kalendarz/",
      checkedAt,
      status: "fresh",
      timezone: "Europe/Warsaw",
      range: { from: "2026-07-13", to: "2026-07-15" },
    },
    days: Object.fromEntries(Object.entries(days).map(([date, value]) => [date, {
      date,
      status: "open",
      opensAt: "10:00",
      closesAt: "20:00",
      title: "",
      shows: [],
      ...value,
    }])),
  };
}

test("trzy kompletne, dobre dni uzasadniają pobyt trzydniowy", () => {
  const result = recommendVisitLength([
    day("2026-07-13", 84, "wysoka", 0),
    day("2026-07-14", 78, "wysoka", 1),
    day("2026-07-15", 75, "średnia", 2),
  ]);

  assert.equal(result.dayCount, 3);
  assert.equal(result.status, "recommended");
  assert.deepEqual(result.selectedIndices, [0, 1, 2]);
  assert.match(result.summary, /79\/100/);
  assert.ok(result.reasons.some((reason) => reason.includes("Najsłabszy")));
});

test("wybiera najlepszą parę kolejnych dni, a nie dwa dowolne dobre dni", () => {
  const result = recommendVisitLength([
    day("2026-07-13", 91, "wysoka", 0),
    day("2026-07-14", 32, "wysoka", 1),
    day("2026-07-15", 88, "wysoka", 2),
  ]);

  assert.equal(result.dayCount, 1);
  assert.deepEqual(result.selectedIndices, [0]);
  assert.match(result.reasons[1], /Żadna para kolejnych dni/);
});

test("dwa dobre kolejne dni mogą wygrać przy braku trzeciego, ale werdykt jest warunkowy", () => {
  const result = recommendVisitLength([
    day("2026-07-13", 82, "wysoka", 0),
    day("2026-07-14", 76, "średnia", 1),
    day("2026-07-15", null, "niska", 2),
  ]);

  assert.equal(result.dayCount, 2);
  assert.equal(result.status, "conditional");
  assert.deepEqual(result.selectedDateKeys, ["2026-07-13", "2026-07-14"]);
  assert.ok(result.warnings.some((warning) => warning.includes("Brakuje")));
});

test("niska pewność blokuje wielodniową rekomendację nawet przy dobrym wyniku", () => {
  const result = recommendVisitLength([
    day("2026-07-13", 69, "niska", 0),
    day("2026-07-14", 69, "niska", 1),
    day("2026-07-15", 69, "niska", 2),
  ]);

  assert.equal(result.dayCount, 1);
  assert.equal(result.status, "conditional");
  assert.equal(result.confidence, "niska");
  assert.ok(result.warnings.some((warning) => warning.includes("Niska pewność")));
});

test("przy trzech złych dniach najwyżej jeden dzień jest jawnie oznaczony jako ryzykowny", () => {
  const result = recommendVisitLength([
    day("2026-07-13", 22, "wysoka", 0),
    day("2026-07-14", 37, "wysoka", 1),
    day("2026-07-15", 29, "wysoka", 2),
  ]);

  assert.equal(result.dayCount, 1);
  assert.equal(result.status, "avoid");
  assert.deepEqual(result.selectedIndices, [1]);
  assert.match(result.headline, /Nie rezerwuj/);
});

test("zupełny brak danych nie udaje rekomendacji jednego dnia", () => {
  const result = recommendVisitLength([
    day("2026-07-13", null, "niska", 0),
    day("2026-07-14", null, "niska", 1),
    day("2026-07-15", null, "niska", 2),
  ]);

  assert.equal(result.dayCount, null);
  assert.equal(result.status, "insufficient-data");
  assert.equal(result.score, null);
  assert.match(result.summary, /Nie kupuj/);
});

test("dzień zamknięty w oficjalnym kalendarzu nie może wejść do rekomendacji wizyty", () => {
  const result = recommendVisitLength([
    { ...day("2026-07-13", null, "wysoka", 0), park: { state: "closed", confirmed: true } },
    day("2026-07-14", 83, "wysoka", 1),
    day("2026-07-15", 77, "wysoka", 2),
  ]);

  assert.equal(result.dayCount, 2);
  assert.deepEqual(result.selectedDateKeys, ["2026-07-14", "2026-07-15"]);
  assert.ok(result.warnings.some((warning) => warning.includes("zamknięcie parku")));
  assert.equal(result.warnings.some((warning) => warning.includes("Brakuje uczciwej oceny")), false);
});

test("trzy oficjalnie zamknięte dni dostają jasny werdykt zamiast fałszywego braku pogody", () => {
  const result = recommendVisitLength([
    { ...day("2026-07-13", null, "wysoka", 0), park: { state: "closed", confirmed: true } },
    { ...day("2026-07-14", null, "wysoka", 1), park: { state: "closed", confirmed: true } },
    { ...day("2026-07-15", null, "wysoka", 2), park: { state: "closed", confirmed: true } },
  ]);

  assert.equal(result.dayCount, null);
  assert.equal(result.status, "park-closed");
  assert.equal(result.confidence, "wysoka");
  assert.match(result.headline, /zamknięty/);
});

test("nocny nowcast pozostaje ostrzeżeniem na teraz, nie werdyktem na południe", () => {
  const now = new Date("2026-07-13T01:00:00Z");
  const today = "2026-07-13";
  const weather = { today, days: { [today]: dryHours(today) }, numericSourceCount: 3, icm: {},
    antistorm: { m: "Wadowice", p_o: 34, t_o: 20, a_o: 1, p_b: 0, t_b: 255, a_b: 0, s: 0, updatedAt: now.toISOString() } };
  const result = assessThreeDayWeather(weather, { now });
  assert.equal(result.rainAlert.state, RAIN_ALERT_STATE.LEAVE_NOW);
  assert.equal(result.days[0].recommendation.score,
    assessThreeDayWeather({ ...weather, antistorm: null }, { now }).days[0].recommendation.score);
});

test("pełna ocena oddziela alarm Antistorm od prognozy dnia i wybiera bezpieczniejszy ciąg", () => {
  const now = new Date("2026-07-13T08:30:00.000Z");
  const weather = {
    today: "2026-07-13",
    tomorrow: "2026-07-14",
    dayAfterTomorrow: "2026-07-15",
    days: {
      "2026-07-13": dryHours("2026-07-13"),
      "2026-07-14": dryHours("2026-07-14"),
      "2026-07-15": dryHours("2026-07-15"),
    },
    icm: { updatedAt: "2026-07-13T02:00:00.000Z" },
    numericSourceCount: 3,
    antistorm: {
      m: "Wadowice",
      p_o: 34,
      t_o: 20,
      a_o: 1,
      p_b: 0,
      t_b: 255,
      a_b: 0,
      s: 0,
      updatedAt: "2026-07-13T08:25:00.000Z",
    },
  };

  const result = assessThreeDayWeather(weather, { now });

  assert.equal(result.days.length, 3);
  assert.equal(result.days[0].recommendation.antistormStatus, "czerwony");
  assert.equal(result.rainAlert.state, RAIN_ALERT_STATE.LEAVE_NOW);
  assert.equal(result.rainAlert.etaMinutes, 20);
  assert.equal(result.visit.dayCount, 2);
  assert.deepEqual(result.visit.selectedIndices, [1, 2]);
});

test("brak klucza dzisiejszego dnia nie przesuwa tomorrow do roli live nowcast", () => {
  const weather = {
    today: null,
    tomorrow: "2026-07-14",
    dayAfterTomorrow: "2026-07-15",
    days: {
      "2026-07-14": dryHours("2026-07-14"),
      "2026-07-15": dryHours("2026-07-15"),
    },
    icm: { updatedAt: "2026-07-13T02:00:00.000Z" },
    numericSourceCount: 3,
    antistorm: {
      p_o: 34,
      t_o: 20,
      a_o: 1,
      p_b: 0,
      t_b: 255,
      a_b: 0,
      s: 0,
      updatedAt: "2026-07-13T08:25:00.000Z",
    },
  };

  const result = assessThreeDayWeather(weather, { now: new Date("2026-07-13T08:30:00.000Z") });

  assert.equal(result.days.length, 3);
  assert.equal(result.days[0].dateKey, null);
  assert.equal(result.days[0].recommendation.score, null);
  assert.equal(result.days[1].recommendation.antistormStatus, "zielony");
  assert.equal(result.visit.dayCount, 2);
  assert.deepEqual(result.visit.selectedIndices, [1, 2]);
});

test("ocena pogody respektuje rzeczywiste godziny otwarcia i nie proponuje dnia zamkniętego", () => {
  const weather = {
    today: "2026-07-13",
    tomorrow: "2026-07-14",
    dayAfterTomorrow: "2026-07-15",
    days: {
      "2026-07-13": dryHours("2026-07-13"),
      "2026-07-14": dryHours("2026-07-14"),
      "2026-07-15": dryHours("2026-07-15"),
    },
    icm: { updatedAt: "2026-07-13T02:00:00.000Z" },
    numericSourceCount: 3,
  };
  const parkCalendar = officialCalendar({
    "2026-07-13": { opensAt: "11:30", closesAt: "18:30" },
    "2026-07-14": { status: "closed", opensAt: null, closesAt: null },
    "2026-07-15": { opensAt: "10:00", closesAt: "18:00" },
  });

  const result = assessThreeDayWeather(weather, {
    now: new Date("2026-07-13T07:30:00.000Z"),
    parkCalendar,
  });

  assert.equal(result.days[0].park.state, "open");
  assert.ok(result.days[0].recommendation.hours.every((hour) => hour.hour >= 12 && hour.hour < 18));
  assert.equal(result.days[1].park.state, "closed");
  assert.equal(result.days[1].recommendation.score, null);
  assert.match(result.days[1].recommendation.headline, /zamknięty/);
  assert.equal(result.visit.selectedDateKeys.includes("2026-07-14"), false);
  assert.ok(result.visit.warnings.some((warning) => warning.includes("2026-07-14")));
});

test("przestarzały oficjalny kalendarz nie udaje potwierdzenia godzin ani zamknięcia", () => {
  const weather = {
    today: "2026-07-13",
    tomorrow: "2026-07-14",
    dayAfterTomorrow: "2026-07-15",
    days: Object.fromEntries(["2026-07-13", "2026-07-14", "2026-07-15"].map((date) => [date, dryHours(date)])),
    icm: { updatedAt: "2026-07-13T02:00:00.000Z" },
    numericSourceCount: 3,
  };
  const parkCalendar = officialCalendar({
    "2026-07-13": { status: "closed", opensAt: null, closesAt: null },
    "2026-07-14": { opensAt: "11:30", closesAt: "18:30" },
  }, "2026-07-10T07:00:00.000Z");

  const result = assessThreeDayWeather(weather, {
    now: new Date("2026-07-13T07:30:00.000Z"),
    parkCalendar,
  });

  assert.equal(result.days[0].park.state, "unknown");
  assert.notEqual(result.days[0].recommendation.score, null);
  assert.equal(result.days[1].park.state, "unknown");
  assert.ok(result.days[1].recommendation.hours.some((hour) => hour.hour === 10));
});
