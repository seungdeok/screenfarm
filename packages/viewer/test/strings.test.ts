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
				const text = typeof value === "function" ? value(2) : value;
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
		expect(en.minutes(1)).toBe("Control goes back to the agent in 1 minute.");
		expect(ko.queued(3)).toBe("빈 화면을 기다리는 중이에요 (3번째 차례)");
		expect(ko.minutes(9)).toBe("9분 뒤에 에이전트에게 조작이 넘어가요.");
		expect(ko.watching(4)).toBe("4명이 보는 중");
	});
});
