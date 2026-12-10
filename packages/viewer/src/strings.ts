import { en, type Strings } from "./strings-en.js";
import { ko } from "./strings-ko.js";

export { en, ko, type Strings };

const TABLES: Record<string, Strings> = { en, ko };

/**
 * The strings for the browser's languages (`navigator.languages`): the first
 * language the viewer has wins, English when it has none of them.
 */
export function pickStrings(languages: readonly string[]): Strings {
	for (const language of languages) {
		const table = TABLES[language.toLowerCase().split("-")[0] ?? ""];
		if (table) return table;
	}
	return en;
}
