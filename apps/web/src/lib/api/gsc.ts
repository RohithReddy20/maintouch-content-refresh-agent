/** Google Search Console: status, data-source mode, OAuth connect, live sync (apps/api/src/routes/gsc.ts). */
import type { GscSource } from "@maintouch/shared";
import { get, post } from "./http";
import type { GscAuthorize, GscModeResult, GscStatus, GscSyncStarted } from "./types/gsc";

export type * from "./types/gsc";

export const getGscStatus = (ws: string, signal?: AbortSignal) => get<GscStatus>(`/workspaces/${ws}/gsc/status`, undefined, signal);

export const disconnectGsc = (ws: string, connectionVersion: number) =>
  post<{ status: GscStatus; schedulePending: boolean }>(`/workspaces/${ws}/gsc/disconnect`, { connectionVersion, confirmed: true });

/** Switches the source the prioritizer reads; live_oauth without a token is allowed (raises a critical alert). */
export const setGscMode = (ws: string, mode: GscSource) => post<GscModeResult>(`/workspaces/${ws}/gsc/mode`, { mode });

/** Google consent URL to navigate to. 503 `not_configured` when the server has no Google OAuth client. */
export const gscAuthorizeUrl = (ws: string, signal?: AbortSignal) =>
  get<GscAuthorize>(`/workspaces/${ws}/gsc/oauth/authorize`, undefined, signal);

/** 202. 409 `gsc_not_connected` before a token is stored; 503 without a worker. */
export const syncGsc = (ws: string) => post<GscSyncStarted>(`/workspaces/${ws}/gsc/sync`);
