import { test, expect } from "@playwright/test";

/**
 * Direct API endpoint tests — hit the endpoints without loading a page.
 * These verify the server-side API handlers independently of the UI.
 */
test.describe("API endpoints", () => {
  // ─── /api/predictions ───────────────────────────────────────────────────

  test.describe("GET /api/predictions", () => {
    test("returns predictions for a valid bus stop", async ({ request }) => {
      const res = await request.get("/api/predictions", {
        params: { stopId: "11010" },
      });

      expect(res.status()).toBe(200);
      const body = await res.json();
      expect(Array.isArray(body)).toBe(true);

      // If there are predictions, verify the shape
      if (body.length > 0) {
        const prediction = body[0];
        expect(prediction).toHaveProperty("routeId");
        expect(prediction).toHaveProperty("stopId");
        expect(prediction).toHaveProperty("destinations");
        expect(Array.isArray(prediction.destinations)).toBe(true);
      }
    });

    test("returns predictions for a rail child stop", async ({ request }) => {
      // 80214 is a child stop of Union Station (80214S)
      const res = await request.get("/api/predictions", {
        params: { stopId: "80214" },
      });

      expect(res.status()).toBe(200);
      const body = await res.json();
      expect(Array.isArray(body)).toBe(true);
    });

    test("supports comma-separated stop IDs", async ({ request }) => {
      const res = await request.get("/api/predictions", {
        params: { stopId: "80214,80409" },
      });

      expect(res.status()).toBe(200);
      const body = await res.json();
      expect(Array.isArray(body)).toBe(true);
    });

    test("returns 400 when stopId is missing", async ({ request }) => {
      const res = await request.get("/api/predictions");

      expect(res.status()).toBe(400);
    });

    test("reports the serving process identity header", async ({ request }) => {
      // X-Server-Id lets screen sign pages detect a deploy or server
      // restart and force a page reload (see src/pages/screens/[signId].astro).
      // It just needs to exist and stay stable for the life of the process.
      const res = await request.get("/api/predictions", {
        params: { stopId: "11010" },
      });

      expect(res.status()).toBe(200);
      const serverId = res.headers()["x-server-id"];
      expect(serverId).toBeTruthy();

      // Stable within the process — two requests must agree.
      const res2 = await request.get("/api/predictions", {
        params: { stopId: "11010" },
      });
      expect(res2.headers()["x-server-id"]).toBe(serverId);
    });
  });

  // ─── /api/alerts ────────────────────────────────────────────────────────

  test.describe("GET /api/alerts", () => {
    test("returns alerts for a valid stop + route (bus)", async ({
      request,
    }) => {
      const res = await request.get("/api/alerts", {
        params: {
          stopId: "11010",
          routeId: "222",
        },
      });

      expect(res.status()).toBe(200);
      const body = await res.json();
      expect(Array.isArray(body)).toBe(true);

      // If there are alerts, verify the shape
      if (body.length > 0) {
        const alert = body[0];
        expect(alert).toHaveProperty("headerText");
        expect(alert).toHaveProperty("descriptionText");
        expect(alert).toHaveProperty("informedEntities");
        expect(Array.isArray(alert.informedEntities)).toBe(true);
      }
    });

    test("returns alerts for a rail stop", async ({ request }) => {
      const res = await request.get("/api/alerts", {
        params: {
          stopId: "80214S",
          routeId: "801",
        },
      });

      expect(res.status()).toBe(200);
      const body = await res.json();
      expect(Array.isArray(body)).toBe(true);
    });

    test("returns an array when given a nonexistent stop ID", async ({
      request,
    }) => {
      // The endpoint always queries both agencies, so system-wide alerts
      // (those with agencyId set on an informedEntity) may appear even when
      // no stop-specific alerts match. We only assert the response is an array.
      const res = await request.get("/api/alerts", {
        params: {
          stopId: "NONEXISTENT",
        },
      });

      expect(res.status()).toBe(200);
      const body = await res.json();
      expect(Array.isArray(body)).toBe(true);
    });

    test("does not require an agency parameter", async ({ request }) => {
      // The alerts API always fetches from both lametro and lametro-rail
      // internally — an agency query param is not needed and not validated.
      const res = await request.get("/api/alerts", {
        params: { stopId: "11010" },
      });

      expect(res.status()).toBe(200);
      const body = await res.json();
      expect(Array.isArray(body)).toBe(true);
    });
  });
});
