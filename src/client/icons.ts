/**
 * Inline SVG icons (Lucide-style, 24px grid) used instead of emoji so every
 * platform draws the same glyph in the surrounding text colour. Sized in em
 * unless a size is given, so the host element's font-size controls them.
 */

import { el } from "./dom.js";

function svg(body: string, filled = false, size = "1em"): string {
	const paint = filled
		? 'fill="currentColor" stroke="none"'
		: 'fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"';
	return `<svg class="icon" viewBox="0 0 24 24" width="${size}" height="${size}" ${paint} aria-hidden="true">${body}</svg>`;
}

/** Composer mic button: idle microphone and the red recording dot. */
export const MIC_ICON = svg(
	'<rect x="9" y="2" width="6" height="13" rx="3"/><path d="M19 10v2a7 7 0 0 1-14 0v-2M12 19v3"/>',
	false,
	"20",
);
export const CANCEL_ICON = svg('<path d="M6 6l12 12M18 6L6 18"/>', false, "20");
export const REC_ICON =
	'<svg class="icon" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><circle cx="12" cy="12" r="7" fill="#ef4444"/></svg>';

/** Composer + menu icons: attach file, take photo, record video, Relay voice waveform, live camera. */
export const PAPERCLIP_ICON = svg(
	'<path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/>',
	false,
	"18",
);
export const CAMERA_ICON = svg(
	'<path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/>',
	false,
	"18",
);
export const VIDEO_RECORD_ICON = svg(
	'<path d="m16 13 5.223 3.482a.5.5 0 0 0 .777-.416V7.87a.5.5 0 0 0-.752-.432L16 10.5"/><rect x="2" y="6" width="14" height="12" rx="2"/><circle cx="9" cy="12" r="2" fill="currentColor" stroke="none"/>',
	false,
	"18",
);
export const RELAY_ICON = svg('<path d="M4 10v4M8 7v10M12 4v16M16 7v10M20 10v4"/>', false, "18");
export const LIVE_CAMERA_ICON = svg(
	'<path d="m16 13 5.223 3.482a.5.5 0 0 0 .777-.416V7.87a.5.5 0 0 0-.752-.432L16 10.5"/><rect x="2" y="6" width="14" height="12" rx="2"/>',
	false,
	"18",
);

/** Header Voice mode cycle (Off → V auto-send → V+ auto-send & speak replies). */
export const VOICE_MODE_OFF_ICON = svg(
	'<line x1="2" y1="2" x2="22" y2="22"/><path d="M18.89 13.23A7.12 7.12 0 0 0 19 12v-2"/><path d="M5 10v2a7 7 0 0 0 12 5"/><path d="M15 9.34V5a3 3 0 0 0-5.68-1.33"/><path d="M9 9v3a3 3 0 0 0 5.12 2.12"/><line x1="12" y1="19" x2="12" y2="22"/>',
	false,
	"18",
);
export const VOICE_MODE_SEND_ICON = svg(
	'<rect x="5" y="3" width="6" height="11" rx="3"/><path d="M14 10v1a6 6 0 0 1-12 0v-1"/><line x1="8" y1="17" x2="8" y2="21"/><path d="M19 15V5M15.5 8.5 19 5l3.5 3.5"/>',
	false,
	"18",
);
export const VOICE_MODE_REPLY_ICON = svg(
	'<rect x="5" y="3" width="6" height="11" rx="3"/><path d="M14 10v1a6 6 0 0 1-12 0v-1"/><line x1="8" y1="17" x2="8" y2="21"/><path d="M16.5 8.5a4.5 4.5 0 0 1 0 6"/><path d="M19.5 6a8.5 8.5 0 0 1 0 11"/>',
	false,
	"18",
);

/** Composer expand / collapse toggle for long multi-line drafts. */
export const EXPAND_ICON = svg(
	'<polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/>',
	false,
	"15",
);
export const COLLAPSE_ICON = svg(
	'<polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/><line x1="14" y1="10" x2="21" y2="3"/><line x1="3" y1="21" x2="10" y2="14"/>',
	false,
	"15",
);

/**
 * Composer primary actions: send (up arrow) and, while the agent is streaming,
 * steer (right arrow — the instruction is queued for the next turn).
 *
 * These are SVG rather than the "↑" / "⇢" / "■" text glyphs they replace.
 * Text ink is placed on the font baseline, not the line box's centre, so those
 * glyphs rendered visibly below the middle of the round buttons and by a
 * different amount per glyph (measured on Android/Roboto: ~2px for "■",
 * ~2px for "↑", ~3.5px for "⇢"). A 24/24 SVG in a flex-centred button is
 * geometrically centred on every platform. Sized to match MIC_ICON.
 */
export const SEND_ICON = svg('<path d="M12 19V5M5 12l7-7 7 7"/>', false, "20");
export const STEER_ICON = svg('<path d="M5 12h14M12 5l7 7-7 7"/>', false, "20");
export const COMPOSER_STOP_ICON = svg(
	'<rect x="6" y="6" width="12" height="12" rx="2"/>',
	true,
	"20",
);

/** Speak buttons: immediate speaker, plus the long / medium / short variants. */
export const SPEAK_ICON = svg(
	'<path d="M11 5 6 9H2v6h4l5 4z"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07M19.07 4.93a10 10 0 0 1 0 14.14"/>',
);
export const LONG_ICON = svg('<path d="M2 10v3M6 6v11M10 3v18M14 8v7M18 5v13M22 10v3"/>');
export const MEDIUM_ICON = svg(
	'<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M16 13H8M16 17H8"/>',
);
export const SHORT_ICON = svg(
	'<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
);

/** Transport controls (filled). */
export const STOP_ICON = svg('<rect x="6" y="6" width="12" height="12" rx="2"/>', true);
export const PAUSE_ICON = svg(
	'<rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/>',
	true,
);
export const PLAY_ICON = svg(
	'<path d="M7 4.5v15a1 1 0 0 0 1.5.86l12-7.5a1 1 0 0 0 0-1.72l-12-7.5A1 1 0 0 0 7 4.5z"/>',
	true,
);

/** Voice bar: skip back/forward by a few seconds (circular arrow with the amount inside). */
export const SKIP_BACK_ICON = svg(
	'<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><text x="12" y="15.5" text-anchor="middle" font-size="8" font-weight="700" fill="currentColor" stroke="none">10</text>',
	false,
	"22",
);
export const SKIP_FWD_ICON = svg(
	'<path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/><text x="12" y="15.5" text-anchor="middle" font-size="8" font-weight="700" fill="currentColor" stroke="none">10</text>',
	false,
	"22",
);

/** Badges and chips. */
export const CLOCK_ICON = svg('<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>');
export const SHRINK_ICON = svg('<path d="m7 20 5-5 5 5M7 4l5 5 5-5"/>');

/** Conversation and project actions. */
const STAR_PATH =
	'<path d="m12 2 3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01z"/>';
export const STAR_ICON = svg(STAR_PATH);
export const STAR_FILLED_ICON = svg(STAR_PATH, true);
export const PENCIL_ICON = svg('<path d="M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5z"/>');
export const EYE_OFF_ICON = svg(
	'<path d="M10.7 5.1A11 11 0 0 1 12 5c6.4 0 10 7 10 7a16 16 0 0 1-2.1 2.8M6.7 6.7A17 17 0 0 0 2 12s3.6 7 10 7a10 10 0 0 0 5.3-1.7M10 10a3 3 0 0 0 4 4M3 3l18 18"/>',
);
export const TRASH_ICON = svg(
	'<path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M10 11v6M14 11v6"/>',
);
export const FOLDER_ICON = svg(
	'<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2z"/>',
);
export const PACKAGE_ICON = svg(
	'<path d="m7.5 4.27 9 5.15M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><path d="m3.3 7 8.7 5 8.7-5M12 22V12"/>',
);
export const REORDER_ICON = svg(
	'<path d="m21 16-4 4-4-4"/><path d="M17 20V4"/><path d="m3 8 4-4 4 4"/><path d="M7 4v16"/>',
);
export const GRIP_ICON = svg(
	'<circle cx="9" cy="5" r="1.4"/><circle cx="15" cy="5" r="1.4"/><circle cx="9" cy="12" r="1.4"/><circle cx="15" cy="12" r="1.4"/><circle cx="9" cy="19" r="1.4"/><circle cx="15" cy="19" r="1.4"/>',
	true,
);
export const ARROW_UP_ICON = svg('<path d="M12 19V5M5 12l7-7 7 7"/>');
export const ARROW_DOWN_ICON = svg('<path d="M12 5v14M19 12l-7 7-7-7"/>');

/** An icon as a standalone element, for use among other children. */
export function iconEl(icon: string): HTMLSpanElement {
	return el("span", { class: "icon-wrap", html: icon, "aria-hidden": "true" });
}
