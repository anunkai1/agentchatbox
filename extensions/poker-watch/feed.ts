import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export const WATCH_LIMIT_HOURS = 2;

// One SSH connection for the whole watch. GET only; the logger stays on Server4 loopback.
// Age is calculated on Server4 (the same clock that timestamps the feed).
const poll = `
process.stdout.on('error', () => process.exit(0));
while (true) {
  try {
    const res = await fetch('http://127.0.0.1:18765/live', {signal: AbortSignal.timeout(1200)});
    if (!res.ok) throw Error('logger unavailable');
    const {tables} = await res.json();
    const now = Date.now();
    const fresh = tables.filter(t => now - t.updatedAt < 12000);
    const turns = fresh.filter(({live: l}) => l.heroTurn && l.heroInHand &&
      l.handId && l.heroCards?.length === 2 && !l.result?.winners?.length)
      .slice(0, 4).map(({key, updatedAt, live: l}) => ({
        table: key,
        id: [l.handId, l.street, l.actions.length, l.toCallCents].join(':'),
        age: now - updatedAt,
        cards: l.heroCards,
        spot: {street: l.street, position: l.heroPos, board: l.board, bigBlindCents: l.bblind,
          smallBlindCents: l.sblind,
          potCents: l.potCents, toCallCents: l.toCallCents, equityPct: l.heroEquityPct,
          hud: l.advice && {action: l.advice.action, needPct: l.advice.needPct},
          actionLine: l.actions.slice(-32).map(a => [a.street, a.pos, a.action, a.addedCents, a.toCents]),
          seats: l.seats.filter(s => s.inHand).map(s => ({position: s.pos, hero: s.isHero,
            remainingCents: s.stackCents, streetBetCents: s.streetBetCents, allIn: s.allIn,
            stats: s.stats && {hands: s.stats.hands, vpip: s.stats.vpip, pfr: s.stats.pfr},
            ...(s.timing?.botLike ? {botLike: true} : {}),
            range: s.nowRange && {airPct: s.nowRange.airPct, twoPairPlusPct: s.nowRange.twoPairPlusPct}}))}
      }));
    console.log(JSON.stringify({state: fresh.length ? 'live' : 'waiting', turns}));
  } catch {
    console.log('{"state":"unavailable","turns":[]}');
  }
  await new Promise(r => setTimeout(r, 500));
}
`;

export interface Turn {
	table: string;
	id: string;
	age: number;
	cards: [string, string];
	spot: Record<string, unknown> & {
		street?: string;
		position?: string;
		board?: string[];
		bigBlindCents?: number;
		smallBlindCents?: number;
		potCents?: number;
		toCallCents: number;
		actionLine?: Array<
			[street: string, position: string, action: string, added: number, total: number]
		>;
		// Only seats still in the hand are included.
		seats?: Array<{
			position?: string;
			hero?: boolean;
			botLike?: boolean;
			remainingCents?: number | null;
			streetBetCents?: number;
		}>;
	};
}

export interface Frame {
	state: "live" | "waiting" | "unavailable";
	turns: Turn[];
}

export type StartFeed = (
	onFrame: (frame: Frame) => void,
	onEnd: (reason: string) => void,
) => () => void;

export const startSshFeed: StartFeed = (onFrame, onEnd) => {
	const child = spawn(
		"ssh",
		[
			"-T",
			"-o",
			"BatchMode=yes",
			"-o",
			"ConnectTimeout=4",
			"-o",
			"ServerAliveInterval=5",
			"-o",
			"ServerAliveCountMax=2",
			"server4",
			`timeout ${WATCH_LIMIT_HOURS}h node --input-type=module`,
		],
		{ stdio: ["pipe", "pipe", "ignore"] },
	);
	const lines = createInterface({ input: child.stdout });
	let stopped = false;
	child.stdin.on("error", () => {}); // SSH can fail before receiving the script.
	child.stdin.end(poll);
	lines.on("line", (line) => {
		if (stopped) return;
		let frame: Frame;
		try {
			frame = JSON.parse(line);
		} catch {
			return;
		}
		if (Array.isArray(frame?.turns)) onFrame(frame);
	});
	function ended(reason: string) {
		if (stopped) return;
		stopped = true;
		lines.close();
		onEnd(reason);
	}
	child.once("error", () => ended("could not start SSH"));
	child.once("close", (code) =>
		ended(code === 124 ? `${WATCH_LIMIT_HOURS}-hour limit reached` : "Server4 feed disconnected"),
	);
	return () => {
		if (stopped) return;
		stopped = true;
		lines.close();
		child.kill();
	};
};
