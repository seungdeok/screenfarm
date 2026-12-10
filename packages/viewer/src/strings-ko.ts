import type { Strings } from "./strings-en.js";

/** Every string the viewer shows, in Korean. */
export const ko: Strings = {
	lang: "ko",

	connecting: "서버에 연결하는 중…",
	queued: (position) => `빈 화면을 기다리는 중이에요 (${position}번째 차례)`,
	booting: "화면을 켜는 중이에요",
	working: "AI가 진행 중이에요",
	needsHelp: "AI에게 도움이 필요해요",
	personWorking: "사람이 조작 중이에요",
	noReason: "AI가 무엇이 필요한지 알려 주지 않았어요.",
	completed: "끝났어요",
	failed: "실패했어요",
	cancelled: "취소됐어요",
	ended_by_human: "사람이 끝냈어요",

	endRun: "작업 끝내기",
	confirmEnd:
		"작업을 끝낼까요? 이 작업의 화면이 모두 멈추고, AI는 더 이어서 할 수 없어요.",

	textLabel: "화면에 보낼 글자를 입력하세요:",
	send: "보내기",

	screen: "화면",
	screenN: (n) => `화면 ${n}`,
	waitingForScreen: "화면을 기다리는 중…",
	starting: "켜는 중…",
	loadingScreen: "화면을 불러오는 중…",
	ended: "작업이 끝났어요.",
	takeOverHint: "화면을 누르거나 입력하면 AI가 멈추고 기다려요.",
	helpHint: "화면을 누르거나 입력해서 도와주세요.",
	agentWaits: "AI는 새로 지시를 받을 때까지 기다려요.",
	tapHint: "화면을 누르면 그 자리가 클릭돼요. 글자는 위 입력칸에 쓰세요.",
	keyboardHint:
		"입력하는 내용은 이 화면으로 가요. 멈추려면 Ctrl+Esc를 누르세요. 한글·일본어·중국어는 첫 번째 Enter로 글자가 완성되고, 두 번째 Enter가 화면으로 가요.",

	incompleteLink: "링크 일부가 빠졌어요. 받은 링크 전체를 그대로 여세요.",
	cantReach: "서버에 연결할 수 없어요. 다시 연결하는 중…",
	invalidLink: "더 이상 쓸 수 없는 링크예요. 새 링크를 받으세요.",
	replaced:
		"이 링크를 다른 탭이나 브라우저에서 열었어요. 여기서 쓰려면 페이지를 새로고침하세요.",
	lost: "서버와 연결이 끊겼어요. 페이지를 새로고침해서 다시 시도하세요.",
	inUse: (name) =>
		`${name} 님이 이 화면을 쓰고 있어요. 나중에 페이지를 새로고침해 보세요.`,
	released:
		"이 화면을 다른 사람에게 넘겼어요. 다시 열려면 페이지를 새로고침하세요.",
	inUseNoName:
		"다른 사람이 이 화면을 쓰고 있어요. 나중에 페이지를 새로고침해 보세요.",
	inputBusy:
		"화면 반응이 느려서 입력한 내용 일부가 전달되지 않았어요. 잠시 뒤에 다시 해 보세요.",
	somethingWrong: "문제가 생겼어요. 다시 해 보세요.",
};
