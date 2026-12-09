// Settings › Computer: this server's state, Secure access, and the closed Run trace fold (docs/tech-layer-design.md Slice 3).
import { Suspense, useEffect, useState } from "react";
import { Alert } from "./Alert.tsx";
import { api, type SecureAccessInfo, type ServerInfo, UnauthorizedError } from "./api.ts";
import { tr } from "./i18n.ts";
import { LazyBoundary, lazyScreen } from "./LazyBoundary.tsx";
import { useLoad } from "./Panels.tsx";
import { SecureAccessGroup } from "./SecureAccessCard.tsx";
import { SettingGroup, SettingRow } from "./SettingRows.tsx";
import { type TraceConfig, traceApi } from "./trace-api.ts";
import { traceSummaryStatus } from "./trace-words.ts";

const loadTracePanel = () => import("./TracePanel.tsx");
const [TracePanel, resetTracePanel] = lazyScreen(() => loadTracePanel().then((m) => m.TracePanel));
const prefetchTracePanel = (): void => void loadTracePanel().catch(() => {});

function RunTraceFold(props: { onUnauthorized: () => void; initial?: TraceConfig }) {
	const { onUnauthorized, initial } = props;
	const [open, setOpen] = useState(false);
	const [config, setConfig] = useState<TraceConfig | undefined>(initial);

	useEffect(() => {
		if (initial) return;
		let alive = true;
		void traceApi
			.config()
			.then((data) => {
				if (alive) setConfig(data);
			})
			.catch((cause: unknown) => {
				if (alive && cause instanceof UnauthorizedError) onUnauthorized();
			});
		return () => {
			alive = false;
		};
	}, [initial, onUnauthorized]);

	const status = traceSummaryStatus(config);
	return (
		<details
			id="run-trace"
			className="card trace-fold"
			open={open}
			onToggle={(event) => {
				const nowOpen = event.currentTarget.open;
				setOpen(nowOpen);
				if (nowOpen && !initial) {
					void traceApi
						.config()
						.then((data) => setConfig(data))
						.catch((cause: unknown) => {
							if (cause instanceof UnauthorizedError) onUnauthorized();
						});
				}
			}}
		>
			{/* biome-ignore lint/a11y/noStaticElementInteractions: native <summary> is interactive; pointer/focus only prefetches the lazy chunk. */}
			<summary
				className="trace-summary"
				onPointerEnter={prefetchTracePanel}
				onFocus={prefetchTracePanel}
			>
				<span>{tr("Run trace")}</span>
				{status ? <span className="trace-status-pill">{status}</span> : null}
			</summary>
			{open ? (
				<LazyBoundary
					title="Run trace"
					active={open}
					onClose={() => setOpen(false)}
					onReset={resetTracePanel}
				>
					<Suspense fallback={<p className="hint trace-loading">{tr("Loading…")}</p>}>
						<TracePanel
							config={config}
							onConfigChange={setConfig}
							onUnauthorized={onUnauthorized}
						/>
					</Suspense>
				</LazyBoundary>
			) : null}
		</details>
	);
}

/** This app's server, Secure access, and Run trace; initial values are only for server-rendered checks. */
export function ComputerPage(props: {
	onUnauthorized: () => void;
	initial?: { server: ServerInfo; secureAccess?: SecureAccessInfo; traceConfig?: TraceConfig };
}) {
	const state = useLoad(api.server, props.onUnauthorized);
	const server = state.data ?? props.initial?.server;
	return (
		<>
			<SettingGroup id="computer-server" title={tr("This server")}>
				{state.error ? (
					<Alert message={state.error} action={{ label: tr("Retry"), onClick: state.reload }} />
				) : null}
				{!server && !state.error ? <div className="skeleton line perm-skeleton" /> : null}
				{server ? (
					<>
						<SettingRow label={tr("Online")}>
							<span className="server-online-dot" aria-hidden="true" />
						</SettingRow>
						<SettingRow label={tr("Address")}>
							<span className="server-address">{server.address}</span>
						</SettingRow>
						<SettingRow label={tr("Version")}>
							<span className="hint">{server.version}</span>
						</SettingRow>
					</>
				) : null}
			</SettingGroup>
			<SecureAccessGroup
				onUnauthorized={props.onUnauthorized}
				forcedReply={props.initial?.secureAccess}
			/>
			<RunTraceFold onUnauthorized={props.onUnauthorized} initial={props.initial?.traceConfig} />
		</>
	);
}
