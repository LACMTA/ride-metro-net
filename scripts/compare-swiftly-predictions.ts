import Database from "better-sqlite3";
import { DB_PATH } from "../src/lib/gtfsConfig";
import type { RoutePredictions } from "../src/pages/api/predictions";

/**
 * Diagnostic: compares this app's `/api/predictions` output against
 * Swiftly's own predictions REST endpoint
 * (`https://api.goswift.ly/real-time/{agency}/predictions`) — the engine
 * behind Swiftly's dashboard and rider products — joined per trip.
 *
 * Expected, benign divergence:
 * - Prediction-value drift of up to one poll interval: the poller ingests
 *   Swiftly's GTFS-RT feed on a 30-second cron, while Swiftly's REST
 *   endpoint computes on demand. Countdowns are recomputed client-side
 *   from absolute timestamps, so only the underlying estimate can lag.
 * - Coverage differences: Swiftly returns up to 5 predictions per
 *   direction; this API defaults to the same 5, and screen signs pin 3.
 *   Either side may briefly include a trip the other hasn't surfaced yet —
 *   these appear as MISSING rows (Swiftly-only) or in the only-in-ours
 *   table (ours-only, classified per row), not time divergence.
 *
 * Systematic one-sided deltas of minutes at a stop usually mean an
 * arrival/departure disagreement — e.g. the fixed bug where this API
 * preferred the GTFS-RT arrival timestamp while Swiftly displays the
 * departure at stops with scheduled dwell.
 *
 * Usage:
 *   npx tsx scripts/compare-swiftly-predictions.ts [baseURL] [agency:route:stop ...]
 *
 * `baseURL` (any argument starting with `http`) defaults to the dev server
 * at http://localhost:4321. Without pair arguments, this compares the
 * union-station-east-tower sign's route-stop pairs; pass
 * `agency:route:stop` arguments (e.g. `lametro:40:30000`) to compare
 * specific pairs instead.
 *
 * Read-only: fetches both endpoints, reads the local SQLite database
 * (best-effort row enrichment), and prints tables. Writes nothing.
 */

/** One route-stop pair to compare, scoped to a Swiftly agency key. */
interface Pair {
  agency: string;
  route: string;
  stop: string;
}

/** Minimal shape of Swiftly's `/real-time/{agency}/predictions` response. */
interface SwiftlyPredictionsResponse {
  data?: {
    predictionsData?: {
      stopId: string;
      destinations?: {
        directionId: string;
        predictions?: {
          time: number;
          tripId: string;
          departure?: boolean;
        }[];
      }[];
    }[];
  };
}

/** Default pairs: the union-station-east-tower sign's route-stop rows. */
const DEFAULT_PAIRS: Pair[] = [
  { agency: "lametro-rail", route: "801", stop: "80409" },
  { agency: "lametro-rail", route: "802", stop: "80214" },
  { agency: "lametro-rail", route: "805", stop: "80214" },
  { agency: "lametro", route: "910", stop: "3300" },
  { agency: "lametro", route: "910", stop: "3301" },
  { agency: "lametro", route: "28", stop: "683" },
  { agency: "lametro", route: "33", stop: "30000" },
  { agency: "lametro", route: "40", stop: "30000" },
  { agency: "lametro", route: "40", stop: "652" },
  { agency: "lametro", route: "40", stop: "683" },
  { agency: "lametro", route: "70", stop: "3103" },
  { agency: "lametro", route: "70", stop: "683" },
  { agency: "lametro", route: "74", stop: "3103" },
  { agency: "lametro", route: "74", stop: "683" },
  { agency: "lametro", route: "78", stop: "3103" },
  { agency: "lametro", route: "78", stop: "683" },
  { agency: "lametro", route: "487", stop: "3300" },
  { agency: "lametro", route: "487", stop: "3301" },
];

// Ensure .env is available when running outside of Astro (same pattern as
// src/lib/agencies.ts).
try {
  process.loadEnvFile();
} catch {
  // No `.env` file present — fall back to the environment.
}

const API_KEY = process.env.API_KEY;
if (!API_KEY) throw new Error("Swiftly API_KEY not defined!");

const args = process.argv.slice(2);
const baseUrlArg = args.find((arg) => arg.startsWith("http"));
const pairArgs = args.filter(
  (arg) => arg.includes(":") && !arg.startsWith("http"),
);
const BASE_URL = baseUrlArg ?? "http://localhost:4321";
const PAIRS: Pair[] =
  pairArgs.length > 0
    ? pairArgs.map((arg) => {
        const [agency, route, stop] = arg.split(":");
        return { agency, route, stop };
      })
    : DEFAULT_PAIRS;

/** One joined comparison row. */
interface Row {
  route: string;
  stop: string;
  directionId: string;
  tripId: string;
  /** Swiftly's absolute predicted time (departure-based at dwelled stops). */
  swiftlyTime: number;
  departure: boolean;
  /** Our absolute predicted time, or null when the trip is missing from ours. */
  ourTime: number | null;
}

/** A prediction from our API, kept for the only-in-ours analysis. */
interface OurPrediction {
  tripId: string;
  route: string;
  stopId: string;
  directionId: string;
  rawHeadsign: string;
  time: number;
}

/**
 * Classification for an only-in-ours row — a prediction our API serves
 * for one of the compared pairs that Swiftly's REST endpoint does not
 * list. See `classifyOnlyInOurs` for the heuristics.
 */
type OnlyInOursBucket =
  | "terminating-arrival"
  | "beyond-swiftly-horizon"
  | "dropped-trip";

const now = Math.floor(Date.now() / 1000);

// 1. Our predictions — one request for every stop in the pairs, at the
//    API's default limit (5, matching Swiftly).
const stopIds = [...new Set(PAIRS.map((pair) => pair.stop))];
const ourUrl = `${BASE_URL}/api/predictions?stopId=${stopIds.join(",")}`;
let ourPredictions: RoutePredictions[];
try {
  const res = await fetch(ourUrl);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  ourPredictions = (await res.json()) as RoutePredictions[];
} catch (err) {
  throw new Error(
    `Could not fetch our predictions from ${ourUrl} — is the dev server running? (${err instanceof Error ? err.message : String(err)})`,
  );
}

// Resolve each pair's (possibly bare) route number to the full GTFS route
// ID from our API response. Swiftly's REST endpoint rejects some bare
// route numbers while a release-suffixed ID is active (e.g. "910" → HTTP
// 400 "Route 910 not valid", while "910-13201" resolves), so query with
// the full ID whenever our feed provides one.
const fullRouteIdByPrefix = new Map<string, string>();
for (const routePred of ourPredictions) {
  const prefix = routePred.routeId.split("-")[0];
  if (!fullRouteIdByPrefix.has(prefix)) {
    fullRouteIdByPrefix.set(prefix, routePred.routeId);
  }
}

// Destination-level (stop-scoped) lookup: (tripId, stopId) → prediction,
// restricted to the pairs being compared — the route-level `stopId` on
// each entry is only the first stop seen for that route, and our bulk
// request covers every route at these stops, not just the pairs.
const pairKeySet = new Set(PAIRS.map((pair) => `${pair.route}|${pair.stop}`));
const ours = new Map<string, OurPrediction>();
for (const routePred of ourPredictions) {
  const prefix = routePred.routeId.split("-")[0];
  for (const dest of routePred.destinations) {
    if (!pairKeySet.has(`${prefix}|${dest.stopId}`)) continue;
    for (const pred of dest.predictions) {
      ours.set(`${pred.tripId}|${dest.stopId}`, {
        tripId: pred.tripId,
        route: prefix,
        stopId: dest.stopId,
        directionId: dest.directionId,
        rawHeadsign: dest.rawHeadsign,
        time: pred.time,
      });
    }
  }
}

// Per-direction predictions on our side, used to rank only-in-ours rows
// against the number Swiftly returned for the same direction.
const oursByDir = new Map<string, OurPrediction[]>();
for (const our of ours.values()) {
  const key = `${our.route}@${our.stopId} d${our.directionId}`;
  const list = oursByDir.get(key) ?? [];
  list.push(our);
  oursByDir.set(key, list);
}

// 2. Swiftly's predictions per pair, fetched in parallel.
const rows: Row[] = [];
const errors: string[] = [];
const erroredPairs = new Set<string>();
await Promise.all(
  PAIRS.map(async (pair) => {
    const routeParam = fullRouteIdByPrefix.get(pair.route) ?? pair.route;
    const url = `https://api.goswift.ly/real-time/${pair.agency}/predictions?route=${encodeURIComponent(routeParam)}&stop=${pair.stop}`;
    try {
      const res = await fetch(url, {
        headers: { Authorization: API_KEY },
      });
      if (!res.ok) {
        errors.push(`${pair.route}@${pair.stop}: HTTP ${res.status}`);
        erroredPairs.add(`${pair.route}@${pair.stop}`);
        return;
      }
      const json = (await res.json()) as SwiftlyPredictionsResponse;
      for (const pd of json.data?.predictionsData ?? []) {
        for (const dest of pd.destinations ?? []) {
          for (const pred of dest.predictions ?? []) {
            rows.push({
              route: pair.route,
              stop: pd.stopId,
              directionId: dest.directionId,
              tripId: pred.tripId,
              swiftlyTime: pred.time,
              departure: pred.departure === true,
              ourTime: ours.get(`${pred.tripId}|${pd.stopId}`)?.time ?? null,
            });
          }
        }
      }
    } catch (err) {
      errors.push(
        `${pair.route}@${pair.stop}: ${err instanceof Error ? err.message : String(err)}`,
      );
      erroredPairs.add(`${pair.route}@${pair.stop}`);
    }
  }),
);

rows.sort(
  (a, b) =>
    a.route.localeCompare(b.route) ||
    a.stop.localeCompare(b.stop) ||
    a.directionId.localeCompare(b.directionId) ||
    a.swiftlyTime - b.swiftlyTime,
);

// 3. Print the joined table. The ETA columns are informational (both sides
//    are computed from a single `now` captured before the fetches); the
//    `delta` column compares absolute predicted times, so it is immune to
//    fetch-time skew.
console.log(
  `\nComparing ${PAIRS.length} route-stop pairs at ${new Date().toISOString()}`,
);
console.log(`Ours:  ${ourUrl}\n`);
console.log(
  [
    "route".padEnd(7),
    "stop".padEnd(7),
    "dir".padEnd(5),
    "tripId".padEnd(26),
    "swiftly".padStart(8),
    "dep".padStart(5),
    "ours".padStart(8),
    "delta(s)".padStart(10),
  ].join(" "),
);
for (const row of rows) {
  const delta = row.ourTime === null ? null : row.swiftlyTime - row.ourTime;
  console.log(
    [
      row.route.padEnd(7),
      row.stop.padEnd(7),
      row.directionId.padEnd(5),
      row.tripId.padEnd(26),
      `${row.swiftlyTime - now}s`.padStart(8),
      (row.departure ? "Y" : "-").padStart(5),
      row.ourTime === null
        ? "MISSING".padStart(8)
        : `${row.ourTime - now}s`.padStart(8),
      delta === null ? "-".padStart(10) : String(delta).padStart(10),
    ].join(" "),
  );
}

// 3b. Only-in-ours rows: predictions our API serves for the compared
//     pairs that Swiftly's REST endpoint does not list. Each row is
//     classified so the count in the summary is self-explanatory.
const restKeys = new Set(rows.map((row) => `${row.tripId}|${row.stop}`));
const restByDir = new Map<string, number>();
for (const row of rows) {
  const key = `${row.route}@${row.stop} d${row.directionId}`;
  restByDir.set(key, (restByDir.get(key) ?? 0) + 1);
}

/**
 * Classifies an only-in-ours row:
 * - `terminating-arrival`: Swiftly returned no predictions at all for
 *   this route@stop+direction — e.g. rail trains *ending* at the
 *   platform, which their REST endpoint never lists. The screen's
 *   direction filters hide these as well; only the raw API surface
 *   differs.
 * - `beyond-swiftly-horizon`: the row ranks deeper than the number of
 *   predictions Swiftly returned for its direction — this API's limit=5
 *   default keeps farther-out trips than Swiftly's ~3-per-direction
 *   horizon (screen signs pin 3, so they never display these either).
 * - `dropped-trip`: none of the above — Swiftly no longer lists a trip
 *   it presumably predicted before (feed drop, cancellation, or
 *   completion between our poll and the REST fetch). These linger in
 *   our API until the realtime TTL + grace expire; this is the
 *   actionable bucket.
 */
function classifyOnlyInOurs(entry: OurPrediction): OnlyInOursBucket {
  const key = `${entry.route}@${entry.stopId} d${entry.directionId}`;
  const restCount = restByDir.get(key) ?? 0;
  if (restCount === 0) return "terminating-arrival";
  const sorted = [...(oursByDir.get(key) ?? [])].sort(
    (a, b) => a.time - b.time,
  );
  if (sorted.indexOf(entry) + 1 > restCount) return "beyond-swiftly-horizon";
  return "dropped-trip";
}

const onlyInOurs: {
  entry: OurPrediction;
  bucket: OnlyInOursBucket | "swiftly-unavailable";
}[] = [];
for (const [key, entry] of ours) {
  if (restKeys.has(key)) continue;
  onlyInOurs.push({
    entry,
    bucket: erroredPairs.has(`${entry.route}@${entry.stopId}`)
      ? "swiftly-unavailable"
      : classifyOnlyInOurs(entry),
  });
}
onlyInOurs.sort(
  (a, b) =>
    a.entry.route.localeCompare(b.entry.route) ||
    a.entry.stopId.localeCompare(b.entry.stopId) ||
    a.entry.directionId.localeCompare(b.entry.directionId) ||
    a.entry.time - b.entry.time,
);

// Best-effort enrichment from the local GTFS database: how long ago the
// poller last wrote the row (`age` — a value that keeps growing for
// dropped trips), the stop's position within the trip (LAST-STOP marks
// terminating arrivals), and the GTFS-RT schedule relationship. Skipped
// entirely when the local database file is unavailable (e.g. comparing
// against a deployed base URL from a machine without ./data/data.db).
interface Enrichment {
  age: number;
  stopSequence: number;
  maxSequence: number | null;
  scheduleRelationship: string | null;
}
let enrichmentDb: Database.Database | null = null;
let enrich: ((tripId: string, stopId: string) => Enrichment | null) | null =
  null;
try {
  enrichmentDb = new Database(DB_PATH, { readonly: true });
  const stmt = enrichmentDb.prepare(`
    SELECT
      :now - stu.created_timestamp AS age,
      stu.stop_sequence AS stopSequence,
      stu.schedule_relationship AS scheduleRelationship,
      (SELECT MAX(st.stop_sequence) FROM stop_times st
        WHERE st.trip_id = stu.trip_id) AS maxSequence
    FROM stop_time_updates stu
    WHERE stu.trip_id = :tripId
      AND stu.stop_id = :stopId
      AND stu.expiration_timestamp > :now
    ORDER BY stu.created_timestamp DESC
    LIMIT 1
  `);
  enrich = (tripId, stopId) => {
    const row = stmt.get({ tripId, stopId, now }) as Enrichment | undefined;
    return row ?? null;
  };
} catch {
  enrich = null;
}

if (onlyInOurs.length === 0) {
  console.log("\nOnly in ours: none.");
} else {
  console.log(
    `\nOnly in ours (${onlyInOurs.length}) — served by our API, not listed by Swiftly REST:`,
  );
  console.log(
    [
      "route".padEnd(7),
      "stop".padEnd(7),
      "dir".padEnd(5),
      "tripId".padEnd(26),
      "eta".padStart(8),
      "bucket".padEnd(23),
      "age".padStart(7),
      "position".padEnd(13),
      "schedrel".padEnd(12),
      "headsign",
    ].join(" "),
  );
  for (const { entry, bucket } of onlyInOurs) {
    const info = enrich === null ? null : enrich(entry.tripId, entry.stopId);
    const position =
      info === null || info.maxSequence === null
        ? "-".padEnd(13)
        : (info.stopSequence === info.maxSequence
            ? "LAST-STOP"
            : `mid(${info.stopSequence}/${info.maxSequence})`
          ).padEnd(13);
    console.log(
      [
        entry.route.padEnd(7),
        entry.stopId.padEnd(7),
        entry.directionId.padEnd(5),
        entry.tripId.padEnd(26),
        `${entry.time - now}s`.padStart(8),
        bucket.padEnd(23),
        info === null ? "-".padStart(7) : `${info.age}s`.padStart(7),
        position,
        (info === null ? "-" : (info.scheduleRelationship ?? "-")).padEnd(12),
        entry.rawHeadsign,
      ].join(" "),
    );
  }
}

// 4. Summary.
const matched = rows.flatMap((row) =>
  row.ourTime === null ? [] : [{ row, delta: row.swiftlyTime - row.ourTime }],
);
const missingFromOurs = rows.length - matched.length;
const onlyInOursBuckets = new Map<string, number>();
for (const { bucket } of onlyInOurs) {
  onlyInOursBuckets.set(bucket, (onlyInOursBuckets.get(bucket) ?? 0) + 1);
}
let worst: { label: string; delta: number } | null = null;
for (const { row, delta } of matched) {
  if (worst === null || Math.abs(delta) > Math.abs(worst.delta)) {
    worst = { label: `${row.route}@${row.stop} ${row.tripId}`, delta };
  }
}
const beyond60 = matched.filter(({ delta }) => Math.abs(delta) > 60).length;

console.log("\nSummary");
console.log(
  `  matched trips:       ${matched.length}/${rows.length} Swiftly rows`,
);
console.log(
  `  missing from ours:   ${missingFromOurs} (cap/horizon differences)`,
);
console.log(
  `  only in ours:        ${onlyInOurs.length} total (${
    [...onlyInOursBuckets.entries()]
      .map(([bucket, count]) => `${count} ${bucket}`)
      .join(", ") || "none"
  })`,
);
console.log(
  `  hint:                "dropped-trip" rows are the actionable signal — Swiftly stopped listing them; the other buckets are scope artifacts the screen never displays`,
);
console.log(
  `  largest |delta|:     ${worst === null ? "n/a" : `${worst.delta >= 0 ? "+" : ""}${worst.delta}s (${worst.label})`}`,
);
console.log(
  `  beyond ±60s:         ${beyond60} (one poll interval of drift is expected; systematic minutes are not)`,
);
if (errors.length > 0) {
  console.log("\nFetch errors:");
  for (const error of errors) console.log(`  ${error}`);
}

enrichmentDb?.close();
