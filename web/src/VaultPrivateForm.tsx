// Vault V2: write-only forms for payment cards and contact info.
import { type ReactNode, useEffect, useRef, useState } from "react";
import { cleanCard, cleanContact } from "../../src/shared/vault-private-fields.ts";
import { Alert } from "./Alert.tsx";
import { api, UnauthorizedError } from "./api.ts";
import { Icon } from "./icons.tsx";

/** A card or contact form. Only its display label uses a plain-text input. */
export function VaultPrivateForm(props: {
	kind: "card" | "contact";
	onSaved: () => void;
	onCancel: () => void;
	onUnauthorized: () => void;
}) {
	const card = props.kind === "card";
	const label = card ? "card" : "contact info";
	const form = useRef<HTMLFormElement>(null);
	const [sending, setSending] = useState(false);
	const [error, setError] = useState("");
	useEffect(() => form.current?.querySelector("input")?.focus(), []);
	const save = async (data: FormData) => {
		setError("");
		setSending(true);
		const field = (name: string) => String(data.get(name) ?? "");
		const entries = (name: string) =>
			data
				.getAll(name)
				.map(String)
				.filter((value) => value.trim());
		try {
			if (card) {
				await api.addVaultCard(
					cleanCard({
						number: field("number"),
						expiry: field("expiry"),
						securityCode: field("securityCode"),
						name: field("name"),
						nickname: field("nickname"),
						billingAddress: field("billingAddress"),
						hints: field("hints"),
					}),
				);
			} else {
				await api.addVaultContact(
					cleanContact({
						fullName: field("fullName"),
						address1: field("address1"),
						address2: field("address2"),
						city: field("city"),
						state: field("state"),
						zip: field("zip"),
						country: field("country"),
						phones: entries("phone"),
						emails: entries("email"),
						label: field("label"),
						hints: field("hints"),
					}),
				);
			}
			form.current?.reset();
			props.onSaved();
		} catch (cause) {
			if (cause instanceof UnauthorizedError) props.onUnauthorized();
			else setError(cause instanceof Error ? cause.message : "Try again.");
		} finally {
			setSending(false);
		}
	};
	return (
		<form
			ref={form}
			className="vault-form"
			aria-label={`New ${label}`}
			autoComplete="off"
			onSubmit={(event) => {
				event.preventDefault();
				if (!sending) void save(new FormData(event.currentTarget));
			}}
		>
			<h3>New {label}</h3>
			{card ? <CardFields /> : <ContactFields />}
			<Field name="hints" label="Hints" placeholder="When would you use this?" maxLength={500} />
			<p className="vault-note">
				<Icon name="info" size={14} />
				{card
					? "Bots can see only the nickname and last four digits."
					: "Your contact details are hidden in the Vault list."}
			</p>
			{error ? <Alert message={`Couldn't save ${label}.`} details={error} live /> : null}
			<div className="vault-actions">
				<button type="button" disabled={sending} onClick={props.onCancel}>
					Cancel
				</button>
				<button type="submit" className="primary" disabled={sending}>
					Save {label}
				</button>
			</div>
		</form>
	);
}

function CardFields() {
	return (
		<>
			<Field name="number" label="Card number" required inputMode="numeric" maxLength={32} />
			<div className="vault-fields-pair">
				<Field name="expiry" label="Expiry" required placeholder="MM/YY" maxLength={12} />
				<Field name="securityCode" label="Security code" inputMode="numeric" maxLength={4} />
			</div>
			<Field name="name" label="Name on card" />
			<Field name="nickname" label="Nickname" visible />
			<Field name="billingAddress" label="Billing address" maxLength={500} />
		</>
	);
}

function ContactFields() {
	return (
		<>
			<Field name="fullName" label="Full name" required />
			<Field name="address1" label="Address" />
			<Field name="address2" label="Address line 2" />
			<div className="vault-fields-pair">
				<Field name="city" label="City" />
				<Field name="state" label="State or region" />
				<Field name="zip" label="ZIP or postal code" />
				<Field name="country" label="Country" />
			</div>
			<RepeatedField name="phone" label="Phone" inputMode="tel" />
			<RepeatedField name="email" label="Email address" inputMode="email" />
			<Field name="label" label="Label" visible />
		</>
	);
}

function RepeatedField(props: { name: string; label: string; inputMode: "tel" | "email" }) {
	const [extra, setExtra] = useState<number[]>([]);
	const next = useRef(1);
	const added = useRef(false);
	const group = useRef<HTMLDivElement>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: focus the new row after it renders
	useEffect(() => {
		if (!added.current) return;
		added.current = false;
		const inputs = group.current?.querySelectorAll("input");
		inputs?.[inputs.length - 1]?.focus();
	}, [extra.length]);
	return (
		<div ref={group} className="vault-repeat">
			<Field {...props} />
			{extra.map((key, at) => (
				<div className="vault-entry" key={key}>
					<Field {...props} label={`${props.label} ${at + 2}`} />
					<button
						type="button"
						aria-label={`Remove ${props.label.toLowerCase()} ${at + 2}`}
						onClick={() => setExtra(extra.filter((old) => old !== key))}
					>
						Remove
					</button>
				</div>
			))}
			<button
				type="button"
				className="vault-add-website"
				disabled={extra.length >= 9}
				onClick={() => {
					added.current = true;
					setExtra([...extra, next.current++]);
				}}
			>
				<Icon name="plus" size={14} /> Add {props.label.toLowerCase()}
			</button>
		</div>
	);
}

function Field(props: {
	name: string;
	label: ReactNode;
	required?: boolean;
	visible?: boolean;
	inputMode?: "numeric" | "tel" | "email";
	placeholder?: string;
	maxLength?: number;
}) {
	return (
		<label className="vault-field">
			<span className="vault-field-label">
				{props.label} {!props.required ? <span className="quiet">(Optional)</span> : null}
			</span>
			<input
				type={props.visible ? "text" : "password"}
				name={props.name}
				inputMode={props.inputMode}
				required={props.required}
				maxLength={props.maxLength ?? 256}
				placeholder={props.placeholder}
				autoComplete={props.visible ? "off" : "new-password"}
			/>
		</label>
	);
}
