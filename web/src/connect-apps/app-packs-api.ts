// Browser client for App Packs management (docs/app-packs-and-extensions-design.md Slice 4): imported only by lazy ConnectApps chunks.
import { apiCall } from "../api.ts";

export type AppPackListItem = {
	id: string;
	version: string;
	label: string;
	description: string;
	driver: "mcp" | "http-declarative" | "http-script";
	source: "bundled" | "custom";
	integrity: "bundled" | "approved" | "needs-review" | "invalid";
	hash: string;
	approvedHash?: string;
	error?: string;
	origins: string[];
	authKind: string;
	toolCount: number;
	hasCredential: boolean;
};

export type AppPackDetailResponse = {
	app: AppPackListItem;
	manifest?: Record<string, unknown>;
	skillText?: string;
	handlerCode?: string;
};

/** App Packs management API (loaded lazily with ConnectApps). */
export const appPacksApi = {
	list: (): Promise<{ apps: AppPackListItem[] }> => apiCall("GET", "/api/apps"),
	detail: (id: string): Promise<AppPackDetailResponse> =>
		apiCall("GET", `/api/apps/${encodeURIComponent(id)}`),
	importPack: (body: {
		manifest: string;
		skillText?: string;
		handlerCode?: string;
		approve?: boolean;
	}): Promise<{ app: AppPackListItem }> => apiCall("POST", "/api/apps/import", body),
	approve: (id: string, hash: string): Promise<{ app: AppPackListItem }> =>
		apiCall("POST", `/api/apps/${encodeURIComponent(id)}/approve`, { hash }),
	revoke: (id: string): Promise<{ app: AppPackListItem | null }> =>
		apiCall("POST", `/api/apps/${encodeURIComponent(id)}/revoke`, {}),
	remove: (id: string): Promise<{ removed: string }> =>
		apiCall("DELETE", `/api/apps/${encodeURIComponent(id)}`),
	reload: (): Promise<{ apps: AppPackListItem[] }> => apiCall("POST", "/api/apps/reload", {}),
};
