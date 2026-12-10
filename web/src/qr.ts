// Re-export the shared ISO/IEC 18004 QR encoder for the web UI.
export {
	encodeQr,
	MAX_QR_BYTES,
	QrCapacityError,
	type QrMatrix,
	type QrSvgPath,
	qrSvgPath,
	qrTerminal,
} from "../../src/shared/qr.ts";
