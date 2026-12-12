/** A browser preference, not a filter on Pi's catalogue or model routing. */
const STORAGE_KEY = "acb-hidden-models-v1";

export interface HiddenModel {
	provider: string;
	id: string;
	name?: string;
}

type ModelIdentity = Pick<HiddenModel, "provider" | "id">;

export function modelKey({ provider, id }: ModelIdentity): string {
	return JSON.stringify([provider, id]);
}

export function readHiddenModels(): Map<string, HiddenModel> {
	const hidden = new Map<string, HiddenModel>();
	try {
		const saved: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
		if (!Array.isArray(saved)) return hidden;
		for (const m of saved) {
			if (!m || typeof m.id !== "string" || typeof m.provider !== "string") continue;
			const model: HiddenModel = { provider: m.provider, id: m.id };
			if (typeof m.name === "string") model.name = m.name;
			hidden.set(modelKey(model), model);
		}
	} catch {
		// Missing, invalid or blocked browser storage must not hide the catalogue.
	}
	return hidden;
}

export function saveHiddenModels(hidden: ReadonlyMap<string, HiddenModel>): boolean {
	try {
		if (hidden.size) localStorage.setItem(STORAGE_KEY, JSON.stringify([...hidden.values()]));
		else localStorage.removeItem(STORAGE_KEY);
		return true;
	} catch {
		return false;
	}
}

export function visibleModels<T extends ModelIdentity>(models: readonly T[]): T[] {
	const hidden = readHiddenModels();
	return models.filter((model) => !hidden.has(modelKey(model)));
}
