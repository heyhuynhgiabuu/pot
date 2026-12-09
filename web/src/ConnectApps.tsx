// The Connect apps dialog (docs/connectors-design.md slice 5a; Grok Bot's Connect Apps, S9/S33): opened by the pill at the
// bottom of the sidebar. Views and state live under web/src/connect-apps/; this entry keeps the public exports stable.
export { ConnectedIconStack } from "./ConnectedIcons.tsx";
export { AddForm } from "./connect-apps/AddForm.tsx";
export { AppDetail, appPresetView } from "./connect-apps/AppDetail.tsx";
export { ListView, PresetRows, SearchView } from "./connect-apps/CatalogViews.tsx";
export { ConnectAppsDialog } from "./connect-apps/ConnectAppsDialog.tsx";
export { ManageView } from "./connect-apps/ManageView.tsx";
export {
	CredentialForm,
	DetailView,
	type ToolsBot,
	ToolsCard,
} from "./connect-apps/ServerDetail.tsx";
export {
	CONNECT_INTRO,
	ConnectedSummary,
	type ConnectView,
	LoadFailure,
	ServerRow,
	ServerStateLine,
} from "./connect-apps/shared.tsx";
