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
	noReason: "The agent didn't say what it needs.",
	completed: "Finished",
	failed: "Failed",
	cancelled: "Cancelled",
	ended_by_human: "Ended by a person",
	handedBack: "Control is back with the agent. You can close this tab.",
	watchOnly: "This link can only watch. To help, open the control link.",

	// Buttons and the text field.
	take: "Take control",
	giveBack: "Give back to agent",
	done: "Done",
	textLabel: "Type text to send to the screen:",
	send: "Send",

	// A screen.
	screen: "Screen",
	screenN: (n: number) => `Screen ${n}`,
	waitingForScreen: "Waiting for a screen…",
	starting: "Starting…",
	loadingScreen: "Loading the screen…",
	ended: "This run has ended.",
	watching: (n: number) => `${n} watching`,
	youInControl: "You are in control",
	someoneElseInControl: "Someone else is in control",
	personInControl: "A person is in control",
	tapHint: "Tap the screen to click on it. To type, use the field above.",
	keyboardHint:
		"Your typing goes to this screen. Press Ctrl+Esc to stop. In Korean, Japanese or Chinese, the first Enter finishes the word and a second Enter goes to the screen.",
	takeFirst: "To use this screen, press Take control first.",
	backNow: "Control is going back to the agent now.",
	seconds: (n: number) =>
		`Control goes back to the agent in ${n} second${n === 1 ? "" : "s"}.`,
	minutes: (n: number) =>
		`Control goes back to the agent in ${n} minute${n === 1 ? "" : "s"}.`,

	// Notices.
	incompleteLink: "This link is incomplete. Open the full link you were given.",
	cantReach: "Can't reach the server. Trying again…",
	invalidLink: "This link doesn't work any more. Ask for a new one.",
	replaced:
		"This link was opened in another tab or browser. Reload this page to use it here.",
	lost: "Lost the connection to the server. Reload the page to try again.",
	controlLost:
		"Control went back to the agent. Take control again to continue.",
	someoneHasScreen: "Someone else has control of this screen.",
	inputBusy:
		"The screen is slow to respond, so some of what you typed didn't arrive. Wait a moment and try again.",
	somethingWrong: "Something went wrong. Try again.",
	stillInUse: "Someone else is still using a screen. Wait until they're done.",
	cantHandBack: "Couldn't hand control back to the agent. Try again.",
};

export type Strings = typeof en;
