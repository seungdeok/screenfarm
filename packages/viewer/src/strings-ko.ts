import type { Strings } from "./strings-en.js";

/** Every string the viewer shows, in Korean. */
export const ko: Strings = {
	lang: "ko",

	connecting: "서버에 연결하는 중…",
	queued: (position) => `빈 화면을 기다리는 중이에요 (${position}번째 차례)`,
	booting: "화면을 켜는 중이에요",
	working: "에이전트가 일하는 중이에요",
	needsHelp: "에이전트에게 도움이 필요해요",
	noReason: "에이전트가 무엇이 필요한지 알려 주지 않았어요.",
	completed: "끝났어요",
	failed: "실패했어요",
	cancelled: "취소됐어요",
	ended_by_human: "사람이 끝냈어요",
	handedBack: "에이전트에게 조작을 돌려줬어요. 이 탭은 닫아도 돼요.",
	watchOnly: "이 링크로는 보기만 할 수 있어요. 도우려면 조작 링크를 여세요.",

	take: "조작하기",
	giveBack: "에이전트에게 돌려주기",
	done: "다 했어요",
	textLabel: "화면에 보낼 글자를 입력하세요:",
	send: "보내기",

	screen: "화면",
	screenN: (n) => `화면 ${n}`,
	waitingForScreen: "화면을 기다리는 중…",
	starting: "켜는 중…",
	loadingScreen: "화면을 불러오는 중…",
	ended: "작업이 끝났어요.",
	watching: (n) => `${n}명이 보는 중`,
	youInControl: "내가 조작하는 중",
	someoneElseInControl: "다른 사람이 조작하는 중",
	personInControl: "사람이 직접 조작하는 중",
	tapHint: "화면을 누르면 그 자리가 클릭돼요. 글자는 위 입력칸에 쓰세요.",
	keyboardHint:
		"입력하는 내용은 이 화면으로 가요. 멈추려면 Ctrl+Esc를 누르세요. 한글·일본어·중국어는 첫 번째 Enter로 글자가 완성되고, 두 번째 Enter가 화면으로 가요.",
	takeFirst: "이 화면을 쓰려면 먼저 '조작하기'를 누르세요.",
	backNow: "지금 에이전트에게 조작이 넘어가요.",
	seconds: (n) => `${n}초 뒤에 에이전트에게 조작이 넘어가요.`,
	minutes: (n) => `${n}분 뒤에 에이전트에게 조작이 넘어가요.`,

	incompleteLink: "링크 일부가 빠졌어요. 받은 링크 전체를 그대로 여세요.",
	cantReach: "서버에 연결할 수 없어요. 다시 연결하는 중…",
	invalidLink: "더 이상 쓸 수 없는 링크예요. 새 링크를 받으세요.",
	replaced:
		"이 링크를 다른 탭이나 브라우저에서 열었어요. 여기서 쓰려면 페이지를 새로고침하세요.",
	lost: "서버와 연결이 끊겼어요. 페이지를 새로고침해서 다시 시도하세요.",
	controlLost:
		"조작이 에이전트에게 넘어갔어요. 계속하려면 '조작하기'를 다시 누르세요.",
	someoneHasScreen: "다른 사람이 이 화면을 조작하고 있어요.",
	inputBusy:
		"화면 반응이 느려서 입력한 내용 일부가 전달되지 않았어요. 잠시 뒤에 다시 해 보세요.",
	somethingWrong: "문제가 생겼어요. 다시 해 보세요.",
	stillInUse: "다른 사람이 아직 화면을 쓰고 있어요. 끝날 때까지 기다려 주세요.",
	cantHandBack: "에이전트에게 조작을 돌려주지 못했어요. 다시 해 보세요.",
};
