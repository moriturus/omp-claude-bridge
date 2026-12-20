import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";

const MAX_ANCHORS = 128;
const uuid = z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i);
const anchor = z.object({ sessionId: uuid, uuid, modelId: z.string().min(1).max(128) });
const index = z.object({
	transportId: z.string().min(1),
	anchors: z.array(z.tuple([z.string().regex(/^[0-9a-f]{64}$/), anchor])).max(MAX_ANCHORS),
});
type Anchor = z.infer<typeof anchor>;

export class SessionAnchors extends Map<string, Anchor> {
	private scope?: { path: string; transportId: string };

	constructor(private readonly debug: (...args: unknown[]) => void) {
		super();
	}

	bind(path: string, transportId: string, savedId: string, protectSecrets: boolean): void {
		if (!protectSecrets && this.scope?.path === path && this.scope.transportId === transportId) return;
		this.clear();
		this.scope = protectSecrets ? undefined : { path, transportId };
		try {
			if (protectSecrets) {
				rmSync(path, { force: true });
				return;
			}
			const saved = index.safeParse(JSON.parse(readFileSync(path, "utf8")));
			if (!saved.success) return;
			// A new /fresh or /clear ID must not reopen the old lineage. On a normal
			// restart OMP can restore the saved ID rather than the last rotated ID.
			if (transportId !== saved.data.transportId && transportId !== savedId) {
				rmSync(path, { force: true });
				return;
			}
			for (const [key, entry] of saved.data.anchors) this.set(key, entry);
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) this.debug("could not load Claude branch points", error);
		}
	}

	record(key: string, entry: Anchor): void {
		this.delete(key);
		this.set(key, entry);
		if (this.size > MAX_ANCHORS) {
			const oldest = this.keys().next();
			if (!oldest.done) this.delete(oldest.value);
		}
		if (!this.scope) return;
		const { path, transportId } = this.scope;
		const temp = `${path}.${randomUUID()}.tmp`;
		try {
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(temp, JSON.stringify({ transportId, anchors: [...this] }), { mode: 0o600, flag: "wx" });
			renameSync(temp, path);
		} catch (error) {
			try { rmSync(temp, { force: true }); } catch {}
			this.debug("could not save Claude branch points", error);
		}
	}
}
