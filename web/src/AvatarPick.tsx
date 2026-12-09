// The avatar picker pieces shared by the New bot dialog (docs/design.md §12) and the info pane's avatar editor
// (docs/info-pane-plan.md): a group of radios drawn as pictures, and the pair of them — the shape grid and the 12 colour swatches.
import type { ReactNode } from "react";
import {
	AVATAR_PALETTE,
	AVATAR_SHAPES,
	type AvatarShape,
	SHAPE_NAMES,
	type StoredAvatar,
} from "./avatar.ts";
import { Blob } from "./glyphs.tsx";

/**
 * A group of radios drawn as pictures (one tab stop, the arrows move the choice: the browser's own radios): the shape grid
 * and the colour swatches. `label` names the group for a screen reader; each option has its plain name as hidden text.
 * `group` makes the radios' `name` unique per place (two pickers on one page must not share a radio group); `value`
 * undefined = nothing is checked.
 */
export function Picker<T extends string | number>(props: {
	label: string;
	group: string;
	className: string;
	value: T | undefined;
	options: readonly { value: T; name: string; node: ReactNode }[];
	onChange: (value: T) => void;
}) {
	const { label, group, className, value, options, onChange } = props;
	return (
		<fieldset className={`pick-group ${className}`}>
			<legend className="sr-only">{label}</legend>
			{options.map((option) => (
				<label className="pick" key={option.value} title={option.name}>
					<input
						type="radio"
						className="sr-only"
						name={`${group}-${label.toLowerCase()}`}
						checked={option.value === value}
						onChange={() => onChange(option.value)}
					/>
					<span className="pick-face">{option.node}</span>
					<span className="sr-only">{option.name}</span>
				</label>
			))}
		</fieldset>
	);
}

/**
 * The shape grid and the colour swatches. `avatar` is the current pick; undefined (a bot still on its derived look) checks
 * nothing and draws the grid in `base`'s colour. A pick calls `onChange` with the whole new `{shape, color}`.
 */
export function AvatarPickers(props: {
	group: string;
	avatar: StoredAvatar | undefined;
	base: StoredAvatar;
	hideShapes?: boolean;
	onChange: (avatar: StoredAvatar) => void;
}) {
	const { group, avatar, base, hideShapes = false, onChange } = props;
	const current = avatar ?? base;
	return (
		<>
			{hideShapes ? null : (
				<Picker<AvatarShape>
					label="Shape"
					group={group}
					className="shapes"
					value={avatar?.shape}
					options={AVATAR_SHAPES.map((shape) => ({
						value: shape,
						name: SHAPE_NAMES[shape],
						node: <Blob avatar={{ shape, color: current.color }} size={40} />,
					}))}
					onChange={(shape) => onChange({ ...current, shape })}
				/>
			)}
			<Picker<number>
				label="Colour"
				group={group}
				className="swatches"
				value={avatar?.color}
				options={AVATAR_PALETTE.map((colour, index) => ({
					value: index,
					name: colour.name,
					node: (
						<svg className="swatch" viewBox="0 0 20 20" width={20} height={20} aria-hidden="true">
							<circle className="blob-body" cx="10" cy="10" r="9.5" fill={colour.hex} />
						</svg>
					),
				}))}
				onChange={(color) => onChange({ ...current, color })}
			/>
		</>
	);
}
