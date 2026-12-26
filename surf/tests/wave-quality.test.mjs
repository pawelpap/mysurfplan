import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { scoreConditions, lessonWindow, interpolateHour } from "../lib/conditions/model.mjs";
import { bestDayWindow } from "../lib/conditions/day-window.mjs";
import { filterSpots } from "../lib/conditions/presentation.mjs";
import { trialCalibration } from "../scripts/small-wave-trial.mjs";
import { directionTrial } from "../scripts/sao-pedro-direction-trial.mjs";

const spots = JSON.parse(fs.readFileSync(
  new URL("./fixtures/small-wave-baseline-20260917.json", import.meta.url),
));
const configs = Object.fromEntries(spots.map(({ slug, calibration_config }) =>
  [slug, directionTrial(trialCalibration(calibration_config, slug), slug)]));
const bico = configs["sao-pedro-bico"], bafureira = configs["sao-pedro-bafureira"];
const day = "2026-12-27", hour = 3600000;

// São Pedro, Lisbon time. Forecast retrieved 26 December at 15:30 UTC.
const morning = {
  time: Date.parse(day + "T09:00Z"),
  swellHeight: 0.94, swellPeriod: 15.5, swellDirection: 286,
  secondarySwellHeight: 0.9, secondarySwellPeriod: 11.4, secondarySwellDirection: 282,
  tertiarySwellHeight: 0.36, tertiarySwellPeriod: 7.25, tertiarySwellDirection: 201,
  windWaveHeight: 0.8, windWaveDirection: 336, weatherCode: 2,
  windSpeed: 23.4, windDirection: 1, windGusts: 50, tide: { ratio: 0.207 },
};
const afternoon = {
  time: Date.parse(day + "T15:00Z"),
  swellHeight: 1.42, swellPeriod: 16.1, swellDirection: 287,
  secondarySwellHeight: 0.24, secondarySwellPeriod: 6.75, secondarySwellDirection: 203,
  windWaveHeight: 1.12, windWaveDirection: 330, weatherCode: 2,
  windSpeed: 23.1, windDirection: 355, windGusts: 52.2, tide: { ratio: 0.72 },
};

test("opposite tide preferences remain visible through the same raw gust cap", () => {
  for (const [sample, config, expected] of [
    [morning, bico, 92], [morning, bafureira, 48],
    [afternoon, bico, 65], [afternoon, bafureira, 92],
  ]) {
    const h = scoreConditions(sample, config);
    assert.equal(h.wave.score, expected);
    assert.equal(h.score, 25);
    assert.equal(h.level, "Instructor review");
    assert.equal(h.review.gust, sample.windGusts);
    assert.equal(h.review.gustLimit, 45);
    assert(h.reasons.includes("Stronger wind may affect the lesson."));
    assert.equal(h.windType, "Offshore");
  }
  for (const config of [bico, bafureira]) {
    const north = scoreConditions(morning, config);
    for (const windDirection of [90, 270]) {
      const side = scoreConditions({ ...morning, windDirection }, config);
      assert.equal(side.windType, "Cross-shore");
      assert(side.wave.score < north.wave.score);
      assert.deepEqual(side.review, north.review);
    }
  }
});

test("17 spots retain the same lesson limits, flat sea and severe triggers", () => {
  assert.equal(Object.keys(configs).length, 17);
  for (const c of Object.values(configs)) {
    const sample = { ...morning, windSpeed: 8, windGusts: 44.9 };
    const normal = scoreConditions(sample, c);
    assert.equal(normal.review, null);
    assert.deepEqual(normal.wave, { score: normal.score, tone: normal.tone, quality: normal.quality });
    for (const windGusts of [45, 45.1, 100]) {
      const h = scoreConditions({ ...sample, windGusts }, c);
      assert.deepEqual(h.wave, normal.wave);
      assert.equal(h.level, "Instructor review");
      assert.equal(h.score, Math.min(25, normal.score));
      assert.equal(h.review.gust, windGusts);
    }
    for (const [cause, patch] of [
      ["wind", { windSpeed: 90 }],
      ["surf", { swellHeight: 10, swellDirection: c.exposureByDirection.reduce((a, b) => a[1] > b[1] ? a : b, [c.shoreNormal, 0])[0] }],
      ...[95, 96, 99].map((weatherCode) => ["storm", { weatherCode }]),
    ]) {
      const h = scoreConditions({ ...sample, ...patch }, c);
      assert(h.review[cause]);
      assert(h.score <= c.severe.scoreCap);
      assert.equal(h.level, "Instructor review");
    }
    const flat = scoreConditions({ ...morning, swellHeight: 0, secondarySwellHeight: 0,
      tertiarySwellHeight: 0, windWaveHeight: 0 }, c);
    assert.equal(flat.wave.quality, "Flat / too small");
    assert.equal(flat.level, "Instructor review");
    assert(flat.wave.score <= 25);
  }
});

test("day window and filters keep review even if the peak is outside the weakest wave hour", () => {
  const hours = [59, 52, 30].map((windGusts, index) => {
    const h = { ...morning, time: morning.time + index * hour, windGusts,
      windSpeed: index ? 23.4 : 12, weatherCode: index === 1 ? 95 : 2 };
    return { ...h, ...scoreConditions(h, bico) };
  });
  const window = bestDayWindow(hours, day, "Europe/Lisbon", {
    sunrise: hours[0].time, sunset: hours[2].time,
  });
  assert.equal(window.label, "09:00–11:00");
  const { condition } = window;
  assert.equal(condition.time, hours[1].time);
  assert.equal(condition.review.gust, 59);
  assert(condition.review.storm);
  assert.equal(condition.score, 25);
  assert.equal(condition.wave.score, 92);
  const entries = [{ spot: { id: "bico" } }];
  const select = (level) => filterSpots(entries, { bico: { condition } }, { quality: "good", level });
  assert.deepEqual(select("Instructor review"), entries);
  assert.deepEqual(select("Advanced"), []);
  assert.equal(bestDayWindow([hours[0], hours[2]], day, "Europe/Lisbon", { alwaysUp: true }), null);
});

test("lesson safety includes exact endpoints, interior peaks and partial severe samples", () => {
  const start = new Date(morning.time).toISOString();
  const hours = [30, 60, 30].map((windGusts, index) =>
    ({ ...morning, time: morning.time + index * hour, windGusts }));
  const assess = (samples, duration) => lessonWindow({ hours: samples, tides: [] }, start, duration, bico);
  assert.equal(assess(hours, 29).review, null);
  for (const [duration, peak] of [[30, 45], [60, 60], [120, 60]]) {
    const w = assess(hours, duration);
    assert.equal(w.review.gust, peak);
    assert.equal(w.requiredLevel, "Instructor review");
    assert.equal(w.worst.score, 25);
    assert(w.waveWorst.wave.score > 25);
  }
  for (const [cause, patch] of [
    ["gust", { windGusts: 60 }], ["storm", { weatherCode: 95 }], ["wind", { windSpeed: 50 }],
  ]) {
    const missing = { ...hours[1], windGusts: 30, ...patch, swellHeight: null };
    const w = assess([hours[0], missing], 60);
    assert.equal(w.complete, false);
    assert.equal(w.requiredLevel, "Instructor review");
    assert(w.review[cause]);
    assert.equal(w.end.wave.score, null);
    assert.equal(w.worst, null);
    assert(w.waveWorst.wave.score > 25);
  }
  const gap = [hours[0], hours[2]];
  assert.equal(interpolateHour(gap, hours[1].time), null);
  assert.equal(interpolateHour(gap, hours[2].time).windGusts, 30);
  assert.equal(interpolateHour(hours, hours[2].time + 1), null);
  assert.equal(assess(hours, 121).complete, false);
});
