/** 1st, 2nd, 3rd, 4th, … 11th, 12th, 13th, … 21st. */
function ordinal(n: number): string {
	const teen = n % 100 >= 11 && n % 100 <= 13;
	const suffix = teen ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th");
	return `${n}${suffix}`;
}

/** Every string the viewer shows, in English. Other languages have the same keys. */
export const en = {
	/** The page's `lang`. */
	lang: "en",

	// Run status.
	connecting: "Connecting to the server…",
	queued: (position: number) =>
		`Waiting for a free screen (${ordinal(position)} in line)`,
	booting: "Starting the screen",
	working: "The agent is working",
	needsHelp: "The agent needs help",
	personWorking: "A person is working",
	noReason: "The agent didn't say what it needs.",
	completed: "Finished",
	failed: "Failed",
	cancelled: "Cancelled",
	ended_by_human: "Ended by a person",

	// Ending the run.
	endRun: "End the run",
	confirmEnd:
		"End the run? Every screen of it stops, and the agent can't carry on.",

	// The text field, on touch screens only.
	textLabel: "Type text to send to the screen:",
	send: "Send",

	// A screen.
	screen: "Screen",
	screenN: (n: number) => `Screen ${n}`,
	waitingForScreen: "Waiting for a screen…",
	starting: "Starting…",
	loadingScreen: "Loading the screen…",
	ended: "This run has ended.",
	takeOverHint:
		"If you click or type on the screen, the agent stops and waits for you.",
	helpHint: "Click or type on the screen to help.",
	agentWaits: "The agent waits until it gets a new instruction.",
	tapHint: "Tap the screen to click on it. To type, use the field above.",
	keyboardHint:
		"Your typing goes to this screen. Press Ctrl+Esc to stop. In Korean, Japanese or Chinese, the first Enter finishes the word and a second Enter goes to the screen.",

	// Notices.
	incompleteLink: "This link is incomplete. Open the full link you were given.",
	cantReach: "Can't reach the server. Trying again…",
	invalidLink: "This link doesn't work any more. Ask for a new one.",
	replaced:
		"This link was opened in another tab or browser. Reload this page to use it here.",
	lost: "Lost the connection to the server. Reload the page to try again.",
	inUse: (name: string) =>
		`${name} is using this screen. Reload the page to try again later.`,
	released:
		"This screen was handed to someone else. Reload the page to try to open it again.",
	inUseNoName:
		"Someone else is using this screen. Reload the page to try again later.",
	inputBusy:
		"The screen is slow to respond, so some of what you typed didn't arrive. Wait a moment and try again.",
	somethingWrong: "Something went wrong. Try again.",
};

export type Strings = typeof en;
