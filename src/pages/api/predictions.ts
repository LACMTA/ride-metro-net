export const prerender = false;

import { randomUUID } from "node:crypto";
import { getGtfsDb } from "../../lib/gtfsConfig";
import { prodCacheHeader } from "../../lib/prodCacheHeader";

/**
 * Grace period (in seconds) after a predicted boarding time (departure when
 * the feed provides one, else arrival) has passed before the prediction is
 * excluded from API responses. This prevents stale "0 minute" predictions
 * from lingering in the UI between polls. Tune this value to adjust how
 * long arrivals remain visible after their predicted time.
 */
const PREDICTION_EXPIRY_GRACE_SECONDS = 30;

/**
 * Default maximum number of predictions to return per route per direction
 * per stop. The soonest arrivals across all headsigns in a direction at one
 * stop are kept. Matches Swiftly's own predictions API, which returns up to
 * five per direction; callers may override via the `limit` query parameter
 * (screen signs pin a smaller limit since their fixed-width rows only fit
 * three countdowns).
 */
const DEFAULT_PREDICTIONS_LIMIT = 5;

/**
 * Identity of the server process answering this request — generated once
 * per Node process, so every deploy or service restart produces a new
 * value. Sent as the `X-Server-Id` response header: long-running screen
 * sign pages remember which identity they first saw during a page load and
 * force a page reload when it changes, remotely refreshing signs after a
 * deploy or restart without anyone visiting them.
 */
const SERVER_INSTANCE_ID = randomUUID();

export type RoutePredictions = {
  destinations: {
    directionId: string;
    /**
     * Display text: the raw headsign with its "Line - " prefix stripped
     * (e.g. "Avalon Station"). Identical between split-line sub-lines that
     * share a destination — filter by `rawHeadsign` instead.
     */
    headsign: string;
    /**
     * The full GTFS `stop_headsign` (e.g. "48 - Avalon Station").
     * Destinations are grouped by this, so split-line sub-lines that share
     * display text ("48 - Melrose - Vine" vs "10 - Melrose - Vine") stay
     * separate — clients filter sign rows' headsign filters against it.
     * Empty when the trip's stop_times row has no headsign.
     */
    rawHeadsign: string;
    /**
     * The GTFS stop ID these predictions are recorded against. Destinations
     * are never merged across stops, so multi-stop requests can attribute
     * every arrival to the exact stop it serves.
     */
    stopId: string;
    predictions: Prediction[];
  }[];
  routeId: string;
  routeName: string;
  routeShortName: string;
  stopCode: number;
  stopId: string;
  stopName: string;
};

export type Prediction = {
  min: number;
  sec: number;
  /**
   * Absolute Unix epoch seconds of the predicted *boarding* time — the
   * GTFS-RT departure timestamp when the feed provides one (matching
   * Swiftly's prediction products, which display departures at stops with
   * scheduled dwell), else the arrival timestamp.
   */
  time: number;
  tripId: string;
  vehicleId: string;
};

interface PredictionRow {
  stop_id: string;
  route_id: string;
  trip_id: string;
  direction_id: number | null;
  arrival_timestamp: string | null;
  departure_timestamp: string | null;
  vehicle_id: string | null;
  route_short_name: string | null;
  route_long_name: string | null;
  stop_code: number | null;
  stop_name: string | null;
  raw_headsign: string | null;
}

/**
 * GET /api/predictions
 *
 * Predictions report the departure timestamp when the realtime feed
 * provides one (the time riders can board — matching Swiftly's own
 * prediction products, which display departures at stops with scheduled
 * dwell) and the arrival timestamp otherwise. Preferencing arrival made
 * dwelled vehicles display several minutes earlier than Swiftly.
 *
 * @param {string} stopId - Comma-separated list of stop IDs to fetch predictions for.
 *   For parent stations, pass the child stop IDs. Results are aggregated into a single array.
 * @param {number} [limit] - Maximum number of predictions to return per route per direction per stop.
 *   The soonest arrivals across all headsigns in a direction at one stop are kept. Defaults to 5,
 *   matching Swiftly's predictions API (screen signs pin 3 — their fixed-width rows fit three).
 * @returns {RoutePredictions[]} Aggregated array of predictions across all requested stops.
 *   Destinations are grouped per direction + raw headsign per stop (never merged
 *   across stops), so each arrival is attributable to its exact stop — and
 *   split-line sub-lines sharing display text stay distinguishable.
 */
export async function GET(context: import("astro").APIContext) {
  const stopIdParam = context.url.searchParams.get("stopId");

  if (!stopIdParam)
    return new Response("stopId query parameter is required", { status: 400 });

  const stopIds = stopIdParam
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);

  if (stopIds.length === 0)
    return new Response("stopId query parameter is required", { status: 400 });

  // Optional `limit` query param: cap predictions per route per direction.
  const limitParam = context.url.searchParams.get("limit");
  let limit = DEFAULT_PREDICTIONS_LIMIT;
  if (limitParam !== null) {
    const parsed = Number.parseInt(limitParam, 10);
    if (Number.isNaN(parsed) || parsed < 1) {
      return new Response("limit query parameter must be a positive integer", {
        status: 400,
      });
    }
    limit = parsed;
  }

  const db = getGtfsDb();
  const placeholders = stopIds.map(() => "?").join(", ");

  const rows = db
    .prepare(
      `
      WITH deduped_stu AS (
        SELECT
          stu.*,
          ROW_NUMBER() OVER (
            PARTITION BY stu.trip_id, stu.stop_id, stu.stop_sequence
            ORDER BY stu.created_timestamp DESC
          ) AS _dedupe_rank
        FROM stop_time_updates stu
        WHERE stu.stop_id IN (${placeholders})
          AND stu.expiration_timestamp > unixepoch()
          AND (stu.arrival_timestamp IS NOT NULL OR stu.departure_timestamp IS NOT NULL)
          -- Exclude predictions whose boarding time has passed by more than
          -- the grace period, preventing stale "0 minute" predictions. The
          -- boarding time prefers the departure timestamp: at stops with
          -- scheduled dwell (timepoints, layovers) Swiftly's prediction
          -- products display the departure, and a vehicle that has arrived
          -- but is still dwelling must stay visible until it leaves.
          AND CAST(COALESCE(stu.departure_timestamp, stu.arrival_timestamp) AS INTEGER) > unixepoch() - ${PREDICTION_EXPIRY_GRACE_SECONDS}
      )
      SELECT
        stu.stop_id,
        stu.route_id,
        stu.trip_id,
        stu.direction_id,
        stu.arrival_timestamp,
        stu.departure_timestamp,
        tu.vehicle_id,
        r.route_short_name,
        r.route_long_name,
        CAST(s.stop_code AS INTEGER) AS stop_code,
        s.stop_name,
        st.stop_headsign AS raw_headsign
      FROM deduped_stu stu
      JOIN routes r ON r.route_id = stu.route_id
      JOIN stops s ON s.stop_id = stu.stop_id
      LEFT JOIN trip_updates tu ON tu.trip_id = stu.trip_id
      -- Join on the composite PK (trip_id, stop_sequence) for a point
      -- lookup instead of materializing a 3.5M-row GROUP BY subquery.
      -- This also returns the headsign for the specific stop rather
      -- than the alphabetically-first headsign across the whole trip.
      LEFT JOIN stop_times st
        ON st.trip_id = stu.trip_id
        AND st.stop_sequence = stu.stop_sequence
      WHERE stu._dedupe_rank = 1
      ORDER BY CAST(COALESCE(stu.departure_timestamp, stu.arrival_timestamp) AS INTEGER)
    `,
    )
    .all(...stopIds) as PredictionRow[];

  const nowSec = Math.floor(Date.now() / 1000);

  // Group flat rows into RoutePredictions shape, keyed by route_id.
  // Predictions across all requested stop IDs are merged into a single entry
  // per route so the client sees one unified predictions list per line, but
  // destinations are grouped per direction + raw headsign per stop (never
  // merged across stops) so each arrival stays attributable to its exact
  // stop — and split-line sub-lines that share processed display text
  // (e.g. "48 - Melrose - Vine" vs "10 - Melrose - Vine") stay separate,
  // letting sign rows filter arrivals by the raw headsign.
  const byRoute = new Map<string, RoutePredictions>();

  for (const row of rows) {
    // Boarding time: prefer the departure timestamp (see the endpoint doc
    // above) so vehicles dwelling at a timepoint count down to their
    // departure — matching Swiftly — rather than their earlier arrival.
    const boardTs = row.departure_timestamp
      ? Number(row.departure_timestamp)
      : row.arrival_timestamp
        ? Number(row.arrival_timestamp)
        : null;
    if (boardTs === null) continue;

    // Strip "Route Name - " prefix from headsign
    // e.g. "Metro A Line - Pomona Station" → "Pomona Station".
    // The raw headsign is kept too: split-line sub-lines are only
    // distinguishable by its prefix ("48 - Avalon Station").
    const rawHeadsign = row.raw_headsign ?? "";
    const dashIdx = rawHeadsign.indexOf(" - ");
    const headsign =
      dashIdx >= 0 ? rawHeadsign.slice(dashIdx + 3) : rawHeadsign;

    const { route_id: routeId } = row;
    if (!byRoute.has(routeId)) {
      byRoute.set(routeId, {
        routeId,
        routeName: row.route_long_name ?? "",
        routeShortName: row.route_short_name ?? "",
        stopCode: row.stop_code ?? 0,
        stopId: row.stop_id,
        stopName: row.stop_name ?? "",
        destinations: [],
      });
    }

    const routePred = byRoute.get(routeId)!;
    const directionId = String(row.direction_id ?? 0);

    let dest = routePred.destinations.find(
      (d) =>
        d.directionId === directionId &&
        d.rawHeadsign === rawHeadsign &&
        d.stopId === row.stop_id,
    );
    if (!dest) {
      dest = {
        directionId,
        headsign,
        rawHeadsign,
        stopId: row.stop_id,
        predictions: [],
      };
      routePred.destinations.push(dest);
    }

    const sec = boardTs - nowSec;
    dest.predictions.push({
      time: boardTs,
      sec: Math.max(0, sec),
      min: Math.max(0, Math.floor(sec / 60)),
      tripId: row.trip_id ?? "",
      vehicleId: row.vehicle_id ?? "",
    });
  }

  // Cap predictions per route per direction per stop. For each direction +
  // stop, merge all predictions across headsigns, sort by arrival time, keep
  // the soonest `limit`, then redistribute them back to their respective
  // destinations. Destinations emptied by the cap are pruned. Capping per
  // stop (not across all requested stops) means a row scoped to one stop
  // always sees its own soonest arrivals instead of losing them to another
  // stop's.
  for (const routePred of byRoute.values()) {
    const byDirectionAndStop = new Map<
      string,
      {
        directionId: string;
        headsign: string;
        rawHeadsign: string;
        stopId: string;
        predictions: Prediction[];
      }[]
    >();
    for (const dest of routePred.destinations) {
      const groupKey = `${dest.directionId}:${dest.stopId}`;
      if (!byDirectionAndStop.has(groupKey))
        byDirectionAndStop.set(groupKey, []);
      byDirectionAndStop.get(groupKey)!.push(dest);
    }

    routePred.destinations = [];
    for (const dirDests of byDirectionAndStop.values()) {
      const all: {
        time: number;
        dest: (typeof dirDests)[0];
        pred: Prediction;
      }[] = [];
      for (const dest of dirDests)
        for (const pred of dest.predictions)
          all.push({ time: pred.time, dest, pred });

      all.sort((a, b) => a.time - b.time);
      const kept = all.slice(0, limit);

      for (const dest of dirDests) {
        const preds = kept.filter((k) => k.dest === dest).map((k) => k.pred);
        if (preds.length > 0) {
          dest.predictions = preds;
          routePred.destinations.push(dest);
        }
      }
    }
  }

  return new Response(JSON.stringify([...byRoute.values()]), {
    headers: {
      "Content-Type": "application/json",
      // Keep the cache TTL short: countdowns are recomputed client-side
      // from absolute timestamps, but the prediction *values* only refresh
      // as the poller ingests new GTFS-RT snapshots — 10s bounds the added
      // staleness in production while keeping the cache benefit.
      "Cache-Control": prodCacheHeader(10, 10),
      // Which server process answered — screen sign pages force a reload
      // when it changes (a deploy or restart happened). See
      // SERVER_INSTANCE_ID above.
      "X-Server-Id": SERVER_INSTANCE_ID,
    },
  });
}
