// Error boundary around lazy-loaded screens (Settings, ConnectApps): a failed chunk import (stale hash after rebuild,
// 401, offline) shows an accessible dialog with manual "Reload page" and "Close" instead of unmounting the app or auto-reloading.
import { Component, type ComponentType, createElement, lazy, type ReactNode } from "react";
import { tr } from "./i18n.ts";
import { Icon } from "./icons.tsx";
import { Modal } from "./Modal.tsx";

/** Reset callback returned by `lazyScreen`, optionally exposing a monotonic reset generation. */
export type LazyReset = (() => void) & { generation?: () => number };

/** Wrap `React.lazy` with an explicit `reset()` so a failed chunk load hits the error boundary cleanly and can be retried after Close. */
export function lazyScreen<P extends object>(
	load: () => Promise<ComponentType<P>>,
): [ComponentType<P>, LazyReset] {
	let failed = false;
	let gen = 0;
	const make = () =>
		lazy(() => {
			let pending: Promise<ComponentType<P>>;
			try {
				pending = load();
			} catch (error) {
				failed = true;
				throw error;
			}
			return pending.then(
				(defaultExport) => {
					failed = false;
					return { default: defaultExport };
				},
				(error) => {
					failed = true;
					throw error;
				},
			);
		});
	let current = make();
	const render = (props: P) => createElement(current, props);
	const reset: LazyReset = () => {
		if (!failed) return;
		failed = false;
		gen += 1;
		current = make();
	};
	reset.generation = () => gen;
	return [render, reset];
}

type Props = {
	title: string;
	active: boolean;
	onClose: () => void;
	/** Drops a failed lazy import, so the next open retries even when the screen was left without Close (Back, hash change). */
	onReset?: LazyReset;
	onReload?: () => void;
	children: ReactNode;
};

type State = {
	error: Error | undefined;
	prevActive: boolean;
};

export class LazyBoundary extends Component<Props, State> {
	override state: State = { error: undefined, prevActive: this.props.active };
	private mountGen = this.props.onReset?.generation?.();

	static getDerivedStateFromError(error: Error): Partial<State> {
		return { error };
	}

	static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
		if (props.active === state.prevActive) return null;
		return {
			prevActive: props.active,
			error: props.active ? state.error : undefined,
		};
	}

	override componentDidMount(): void {
		const currentGen = this.props.onReset?.generation?.();
		if (
			this.state.error &&
			this.props.active &&
			this.mountGen !== undefined &&
			currentGen !== undefined &&
			currentGen !== this.mountGen
		) {
			this.mountGen = currentGen;
			this.setState({ error: undefined });
		}
	}

	override componentDidUpdate(_prevProps: Props, prevState: State): void {
		if (prevState.error && !this.props.active) this.props.onReset?.();
	}

	override componentWillUnmount(): void {
		if (this.state.error) this.props.onReset?.();
	}

	private handleClose = (): void => {
		this.setState({ error: undefined });
		this.props.onClose();
	};

	private handleReload = (): void => {
		if (this.props.onReload) this.props.onReload();
		else window.location.reload();
	};

	override render(): ReactNode {
		if (this.props.active && this.state.error) {
			const slug = this.props.title.toLowerCase().replace(/[^a-z0-9]+/g, "-");
			const titleId = `lazy-error-${slug}-title`;
			const descId = `lazy-error-${slug}-desc`;
			return (
				<Modal
					labelledBy={titleId}
					describedBy={descId}
					onClose={this.handleClose}
					dismissOnBackdrop
				>
					<div className="modal-head">
						<h2 id={titleId}>{tr("Couldn't open {title}", { title: tr(this.props.title) })}</h2>
					</div>
					<div className="alert" role="alert" id={descId}>
						<span className="alert-icon">
							<Icon name="alert" />
						</span>
						<div className="alert-body">
							<p>
								{tr(
									"{title} couldn't load — the app may have updated or you may be offline. Reload the page to try again, or close this message to keep your place.",
									{ title: tr(this.props.title) },
								)}
							</p>
						</div>
					</div>
					<div className="modal-actions">
						<button type="button" className="ghost" onClick={this.handleClose}>
							{tr("Close")}
						</button>
						<button type="button" className="primary" onClick={this.handleReload}>
							{tr("Reload page")}
						</button>
					</div>
				</Modal>
			);
		}
		return this.props.children;
	}
}
