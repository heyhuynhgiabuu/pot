// A stand-in pi-env daemon for test/sandbox/boot-heartbeat.test.ts: it stays silent like a booting VM, answers each
// ping from the client with a pre-sync newline (as the launcher's heartbeat does) when run with `--heartbeat`, and
// after `--ready-after N` pings writes the sync line and answers `hello`. Frames follow pi-env docs/protocol.md.
//   node fake-pi-env.ts [--heartbeat] --ready-after N serve --token <hex>

const REQUEST = 1;
const RESULT = 2;
const PING = 6;

const args = process.argv.slice(2);
const heartbeat = args.includes("--heartbeat");
const readyAfter = Number(args[args.indexOf("--ready-after") + 1]);
const token = args[args.indexOf("--token") + 1] ?? "";

let buffered = Buffer.alloc(0);
let helloId: number | undefined;
let pings = 0;

process.stdin.on("data", (chunk: Buffer) => {
	buffered = Buffer.concat([buffered, chunk]);
	while (buffered.length >= 4 && buffered.length >= 4 + buffered.readUInt32BE(0)) {
		const length = buffered.readUInt32BE(0);
		const type = buffered.readUInt8(4);
		const id = buffered.readUInt32BE(5);
		const jsonLength = buffered.readUInt32BE(9);
		const json = JSON.parse(buffered.subarray(13, 13 + jsonLength).toString("utf8")) as {
			op?: string;
		};
		buffered = buffered.subarray(4 + length);
		if (type === REQUEST && json.op === "hello") helloId = id;
		if (type === PING) onPing();
	}
});

function onPing(): void {
	pings++;
	if (pings === readyAfter && helloId !== undefined) {
		process.stdout.write(`PI-ENV ${token}\n`);
		process.stdout.write(frame(RESULT, helloId, { protocol: 1, os: "linux", arch: "x86_64" }));
	} else if (heartbeat) {
		process.stdout.write("\n");
	}
	// Tells the test this ping was handled; stdout is written first, so the test waits a moment after this line.
	process.stderr.write(`ping ${pings}\n`);
}

function frame(type: number, id: number, json: object): Buffer {
	const body = Buffer.from(JSON.stringify(json), "utf8");
	const header = Buffer.alloc(13);
	header.writeUInt32BE(9 + body.length, 0);
	header.writeUInt8(type, 4);
	header.writeUInt32BE(id, 5);
	header.writeUInt32BE(body.length, 9);
	return Buffer.concat([header, body]);
}
