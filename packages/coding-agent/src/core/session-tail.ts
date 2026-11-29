import { open } from "node:fs/promises";

/** Read the last complete JSONL entry ID without loading the session history. */
export async function readSessionTailId(filePath: string, size: number): Promise<string | undefined> {
	const file = await open(filePath, "r");
	try {
		let end = size;
		let foundTerminator = false;
		let chunks: Buffer[] = [];
		while (end > 0) {
			const start = Math.max(0, end - 8192);
			const buffer = Buffer.allocUnsafe(end - start);
			const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
			if (bytesRead !== buffer.length) return undefined;

			let lineEnd = buffer.length;
			for (let i = buffer.length - 1; i >= 0; i--) {
				if (buffer[i] !== 10) continue;
				if (foundTerminator) {
					chunks.push(buffer.subarray(i + 1, lineEnd));
					const id = readEntryId(Buffer.concat(chunks.reverse()).toString("utf8"));
					if (id) return id;
					chunks = [];
				}
				foundTerminator = true;
				lineEnd = i;
			}
			if (foundTerminator) chunks.push(buffer.subarray(0, lineEnd));
			end = start;
		}
		return readEntryId(Buffer.concat(chunks.reverse()).toString("utf8"));
	} finally {
		await file.close();
	}
}

function readEntryId(line: string): string | undefined {
	try {
		// Session files may contain an incomplete or malformed line while another process appends.
		const entry: unknown = JSON.parse(line);
		if (
			entry &&
			typeof entry === "object" &&
			"type" in entry &&
			entry.type !== "session" &&
			"id" in entry &&
			typeof entry.id === "string"
		) {
			return entry.id;
		}
	} catch {
		// Continue backwards to the last complete entry.
	}
	return undefined;
}
