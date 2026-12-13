import { atom } from "nanostores";
import type { RoutePredictions } from "../pages/api/predictions";

export const routePredictions = atom<RoutePredictions[]>([]);

/** Tracks the loading/error state of the predictions API request. */
export const predictionsRequestStatus = atom<"loading" | "success" | "error">(
  "loading",
);

/**
 * Identity of the server process that answered the latest successful
 * predictions poll (the `X-Server-Id` header). Screen sign pages watch for
 * it to change — a new deploy or a server restart — and force a page
 * reload so signs pick up fresh HTML/JS without anyone visiting them.
 */
export const serverInstanceId = atom<string | null>(null);
