import { describe, expect, it } from "vitest";
import { en, ko, pickStrings } from "../src/strings.js";

describe("strings", () => {
	it("has the same keys, of the same kind, in every language", () => {
		const shape = (t: object) =>
			Object.entries(t)
				.map(([key, value]) => `${key}:${typeof value}`)
				.sort();
		expect(shape(ko)).toEqual(shape(en));
	});

	it("has no empty string", () => {
		for (const t of [en, ko]) {
			for (const [key, value] of Object.entries(t)) {
				const text =
					typeof value === "function"
						? (value as (n: unknown) => string)(2)
						: value;
				expect(text, key).not.toBe("");
			}
		}
	});

	it.each([
		[["ko-KR", "en-US"], ko],
		[["ko"], ko],
		[["KO-kr"], ko],
		[["en-US", "ko-KR"], en],
		[["ja-JP", "ko-KR"], ko],
		[["ja-JP"], en],
		[["kok-IN"], en],
		[[], en],
	])("%j picks the right language", (languages, want) => {
		expect(pickStrings(languages)).toBe(want);
	});

	it("reads counts naturally", () => {
		expect(en.queued(1)).toBe("Waiting for a free screen (1st in line)");
		expect(en.queued(12)).toBe("Waiting for a free screen (12th in line)");
		expect(ko.queued(3)).toBe("빈 화면을 기다리는 중이에요 (3번째 차례)");
		expect(en.inUse("alice")).toBe(
			"alice is using this screen. Reload the page to try again later.",
		);
		expect(ko.inUse("앨리스")).toBe(
			"앨리스 님이 이 화면을 쓰고 있어요. 나중에 페이지를 새로고침해 보세요.",
		);
	});
});
