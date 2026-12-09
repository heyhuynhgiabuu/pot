// App Packs list & collapsible import form inside Connect Apps -> Manage (docs/app-packs-and-extensions-design.md Slice 4).
// Matches Grok Bot's Manage grid (.connect-rows.manage, .connect-row-card, .connector-icon.big) and AddForm's .connect-card pattern.
import { type FormEvent, useCallback, useEffect, useId, useState } from "react";
import { Alert } from "../Alert.tsx";
import { UnauthorizedError } from "../api.ts";
import { Icon } from "../icons.tsx";
import { AppPackIcon } from "./AppPackIcon.tsx";
import { type AppPackListItem, appPacksApi } from "./app-packs-api.ts";

function driverLabel(driver: AppPackListItem["driver"]): string {
	if (driver === "mcp") return "MCP";
	if (driver === "http-declarative") return "REST";
	return "Script";
}

function packState(pack: AppPackListItem): { text: string; tone: string } {
	if (pack.integrity === "invalid") return { text: "Invalid", tone: "needs-credential" };
	if (pack.integrity === "needs-review") return { text: "Needs review", tone: "needs-credential" };
	if (pack.authKind !== "none" && !pack.hasCredential)
		return { text: "Needs key", tone: "needs-credential" };
	return { text: "Ready", tone: "connected" };
}

function formatOrigins(origins: readonly string[]): string {
	if (origins.length === 0) return "no origins";
	return origins
		.map((origin) => {
			try {
				return new URL(origin).host;
			} catch {
				return origin;
			}
		})
		.join(", ");
}

export function AppPacksSection(props: {
	onOpenPack: (id: string) => void;
	onUnauthorized: () => void;
}) {
	const { onOpenPack, onUnauthorized } = props;
	const [apps, setApps] = useState<readonly AppPackListItem[]>([]);
	const [loading, setLoading] = useState(true);
	const [reloading, setReloading] = useState(false);
	const [statusMessage, setStatusMessage] = useState<string | null>(null);
	const [errorMessage, setErrorMessage] = useState<string | null>(null);

	const [importOpen, setImportOpen] = useState(false);
	const [manifestText, setManifestText] = useState("");
	const [skillText, setSkillText] = useState("");
	const [handlerText, setHandlerText] = useState("");
	const [approveOnImport, setApproveOnImport] = useState(false);
	const [importing, setImporting] = useState(false);

	const manifestId = useId();
	const skillId = useId();
	const handlerId = useId();
	const approveId = useId();
	const importHintId = useId();

	const refresh = useCallback(
		async (reload = false) => {
			setErrorMessage(null);
			if (reload) setReloading(true);
			try {
				const res = reload ? await appPacksApi.reload() : await appPacksApi.list();
				setApps(res.apps);
				if (reload) setStatusMessage("App packs reloaded.");
			} catch (cause) {
				if (cause instanceof UnauthorizedError) {
					onUnauthorized();
					return;
				}
				setErrorMessage(cause instanceof Error ? cause.message : String(cause));
			} finally {
				setLoading(false);
				setReloading(false);
			}
		},
		[onUnauthorized],
	);

	useEffect(() => {
		void refresh(false);
	}, [refresh]);

	const handleImport = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		setErrorMessage(null);
		setStatusMessage(null);
		if (manifestText.trim() === "") {
			setErrorMessage("Paste a valid app.json manifest before importing.");
			return;
		}
		setImporting(true);
		try {
			const res = await appPacksApi.importPack({
				manifest: manifestText,
				...(skillText.trim() !== "" ? { skillText } : {}),
				...(handlerText.trim() !== "" ? { handlerCode: handlerText } : {}),
				approve: approveOnImport,
			});
			setManifestText("");
			setSkillText("");
			setHandlerText("");
			setApproveOnImport(false);
			setImportOpen(false);
			setStatusMessage(
				`Imported ${res.app.label}. Click it to review, add a key, or enable its tools.`,
			);
			await refresh(false);
		} catch (cause) {
			if (cause instanceof UnauthorizedError) {
				onUnauthorized();
				return;
			}
			setErrorMessage(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setImporting(false);
		}
	};

	// Non-MCP built-ins (e.g. GitHub REST) and all custom packs live here.
	const visiblePacks = apps.filter((pack) => pack.source === "custom" || pack.driver !== "mcp");

	return (
		<section className="connect-app-packs" aria-labelledby="connect-app-packs-heading">
			<div className="connect-section-head">
				<h4 className="connect-section" id="connect-app-packs-heading">
					App packs
				</h4>
				<button
					type="button"
					className="ghost"
					disabled={loading || reloading}
					onClick={() => void refresh(true)}
				>
					{reloading ? "Reloading..." : "Reload"}
				</button>
			</div>

			{errorMessage ? <Alert message={errorMessage} live /> : null}
			{statusMessage ? (
				<p className="quiet" role="status">
					{statusMessage}
				</p>
			) : null}

			{loading ? (
				<p className="quiet">Loading app packs...</p>
			) : visiblePacks.length === 0 ? (
				<p className="quiet">No app packs installed yet.</p>
			) : (
				<ul className="connect-rows manage" aria-labelledby="connect-app-packs-heading">
					{visiblePacks.map((pack) => {
						const state = packState(pack);
						const subline = pack.error
							? pack.error
							: `${formatOrigins(pack.origins)} · ${pack.toolCount} tool${pack.toolCount === 1 ? "" : "s"} · ${driverLabel(pack.driver)}`;
						return (
							<li className="connect-row has-state" key={pack.id} data-pack-id={pack.id}>
								<AppPackIcon id={pack.id} size="big" />
								<span className="connect-row-text">
									<button
										type="button"
										className="connect-row-card"
										aria-label={`${pack.label}, ${state.text}`}
										onClick={() => onOpenPack(pack.id)}
									>
										<span className="connect-row-name">{pack.label}</span>
									</button>
									<span className="connect-row-sub">{subline}</span>
								</span>
								<span className="connect-row-end">
									<span className={`connect-state ${state.tone}`}>{state.text}</span>
								</span>
							</li>
						);
					})}
				</ul>
			)}

			{!importOpen ? (
				<div className="connect-add">
					<button
						type="button"
						className="ghost"
						onClick={() => {
							setErrorMessage(null);
							setStatusMessage(null);
							setImportOpen(true);
						}}
					>
						<Icon name="plus" size={14} />
						<span>Import custom app pack</span>
					</button>
				</div>
			) : (
				<form
					className="connect-card connect-import-form"
					onSubmit={(event) => void handleImport(event)}
					aria-labelledby="connect-app-packs-heading"
				>
					<h4>Import custom app pack</h4>
					<p className="quiet" id={importHintId}>
						Paste an app.json manifest (and optional SKILL.md or handler.js for scripted packs).
					</p>
					<div className="field">
						<label htmlFor={manifestId}>app.json</label>
						<textarea
							id={manifestId}
							name="manifest"
							rows={6}
							required
							spellCheck={false}
							autoCapitalize="none"
							autoCorrect="off"
							aria-describedby={importHintId}
							placeholder={'{"schemaVersion": 1, "id": "my-api", ...}'}
							value={manifestText}
							onChange={(event) => setManifestText(event.target.value)}
						/>
					</div>
					<div className="field">
						<label htmlFor={skillId}>SKILL.md (optional)</label>
						<textarea
							id={skillId}
							name="skillText"
							rows={3}
							value={skillText}
							onChange={(event) => setSkillText(event.target.value)}
						/>
					</div>
					<div className="field">
						<label htmlFor={handlerId}>handler.js (http-script only)</label>
						<textarea
							id={handlerId}
							name="handlerCode"
							rows={4}
							spellCheck={false}
							autoCapitalize="none"
							autoCorrect="off"
							value={handlerText}
							onChange={(event) => setHandlerText(event.target.value)}
						/>
					</div>
					<div className="field connect-pack-check">
						<label className="radio" htmlFor={approveId}>
							<input
								id={approveId}
								name="approve"
								type="checkbox"
								checked={approveOnImport}
								onChange={(event) => setApproveOnImport(event.target.checked)}
							/>
							<span>Approve immediately</span>
						</label>
					</div>
					<div className="card-actions">
						<button type="submit" className="primary" disabled={importing}>
							{importing ? "Importing..." : "Import"}
						</button>
						<button
							type="button"
							className="ghost"
							disabled={importing}
							onClick={() => {
								setImportOpen(false);
								setErrorMessage(null);
							}}
						>
							Cancel
						</button>
					</div>
				</form>
			)}
		</section>
	);
}
