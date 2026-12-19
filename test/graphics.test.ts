import { describe, expect, test } from "bun:test";
import { inflateSync } from "node:zlib";
import {
	DEFAULT_CELL,
	GRAPHICS_ENV,
	MAX_COLORS,
	createCanvas,
	detectGraphics,
	drawCircle,
	drawDisc,
	drawLine,
	drawRect,
	encodeImage,
	encodeIterm2,
	encodeKitty,
	encodeSixel,
	fillRect,
	graphicsEnabled,
	parseCellSize,
	parseDa1,
	parseKittyReply,
	plotBlend,
	quantizeColor,
	rgba,
	setPixel,
	toRaster,
} from "../src/graphics";
import type { Canvas, RasterImage } from "../src/graphics";

const ESC = "\x1b";
const ST = "\x1b\\";
const BEL = "\x07";

/** A solid single-colour image of the given size. */
function solid(width: number, height: number, rgb: [number, number, number] = [255, 0, 0]): RasterImage {
	return { width, height, palette: [rgb], pixels: new Uint8Array(width * height) };
}

/** Split a sixel DCS stream into its parts. */
function sixelParts(payload: string) {
	const headEnd = payload.indexOf("q");
	const st = payload.lastIndexOf(ST);
	return {
		head: payload.slice(0, headEnd + 1),
		body: payload.slice(headEnd + 1, st),
		terminator: payload.slice(st),
	};
}

/** The band-data stream with all control sub-sequences removed. */
function sixelDataChars(body: string): string {
	return body
		.replace(/#\d+(;\d+)*/g, "")
		.replace(/"\d+(;\d+)*/g, "")
		.replace(/!\d+/g, "")
		.replace(/[$-]/g, "");
}

/** Every base64 chunk of a kitty sequence, with its control keys. */
function kittyChunks(payload: string): Array<{ keys: string; data: string }> {
	const out: Array<{ keys: string; data: string }> = [];
	let i = 0;
	while (i < payload.length) {
		const start = payload.indexOf(`${ESC}_G`, i);
		if (start < 0) break;
		const end = payload.indexOf(ST, start);
		const inner = payload.slice(start + 3, end);
		const semi = inner.indexOf(";");
		out.push({ keys: inner.slice(0, semi), data: inner.slice(semi + 1) });
		i = end + 2;
	}
	return out;
}

describe("parseDa1", () => {
	test("Windows Terminal's measured DA1 reply advertises sixel", () => {
		const reply = `${ESC}[?61;4;6;7;14;21;22;23;24;28;32;42;52c`;
		const parsed = parseDa1(reply);
		expect(parsed.sixel).toBe(true);
		expect(parsed.attributes).toEqual([61, 4, 6, 7, 14, 21, 22, 23, 24, 28, 32, 42, 52]);
	});

	test("a reply without attribute 4 is not sixel", () => {
		expect(parseDa1(`${ESC}[?1;2c`)).toEqual({ sixel: false, attributes: [1, 2] });
		expect(parseDa1(`${ESC}[?61;6;7c`).sixel).toBe(false);
	});

	test("tolerates a missing '?' and trailing junk", () => {
		expect(parseDa1(`${ESC}[61;4;6c`).sixel).toBe(true);
		expect(parseDa1(`${ESC}[?61;4c trailing junk`).sixel).toBe(true);
	});

	test("empty, undefined and garbage inputs are not sixel", () => {
		expect(parseDa1("")).toEqual({ sixel: false, attributes: [] });
		expect(parseDa1(undefined)).toEqual({ sixel: false, attributes: [] });
		expect(parseDa1("garbage")).toEqual({ sixel: false, attributes: [] });
		expect(parseDa1(`${ESC}[?c`)).toEqual({ sixel: false, attributes: [] });
	});
});

describe("parseCellSize", () => {
	test("parses the window's CSI 16t reply (row;height;width)", () => {
		expect(parseCellSize(`${ESC}[6;20;10t`)).toEqual({ widthPx: 10, heightPx: 20 });
		expect(parseCellSize(`${ESC}[8;30;15t`)).toEqual({ widthPx: 15, heightPx: 30 });
	});

	test("zero dimensions, garbage and empty replies are null", () => {
		expect(parseCellSize(`${ESC}[6;0;0t`)).toBeNull();
		expect(parseCellSize(`${ESC}[6;20;0t`)).toBeNull();
		expect(parseCellSize("garbage")).toBeNull();
		expect(parseCellSize("")).toBeNull();
		expect(parseCellSize(undefined)).toBeNull();
	});
});

describe("parseKittyReply", () => {
	test("APC reply with OK is a success", () => {
		expect(parseKittyReply(`${ESC}_Gi=1;OK${ST}`)).toEqual({ ok: true });
	});

	test("an error message is not OK, and junk is not OK", () => {
		expect(parseKittyReply(`${ESC}_Gi=1;ENOENT:no such file${ST}`)).toEqual({ ok: false });
		expect(parseKittyReply(`${ESC}_Gi=1${ST}`)).toEqual({ ok: false });
		expect(parseKittyReply("")).toEqual({ ok: false });
		expect(parseKittyReply(undefined)).toEqual({ ok: false });
		expect(parseKittyReply(`${ESC}[?61;4c`)).toEqual({ ok: false });
	});
});

describe("graphicsEnabled", () => {
	test("tri-state from the env var", () => {
		expect(GRAPHICS_ENV).toBe("INCEPTION_GRAPHICS");
		expect(graphicsEnabled({})).toBe("auto");
		expect(graphicsEnabled({ INCEPTION_GRAPHICS: "0" })).toBe("off");
		expect(graphicsEnabled({ INCEPTION_GRAPHICS: "off" })).toBe("off");
		expect(graphicsEnabled({ INCEPTION_GRAPHICS: "no" })).toBe("off");
		expect(graphicsEnabled({ INCEPTION_GRAPHICS: "none" })).toBe("off");
		expect(graphicsEnabled({ INCEPTION_GRAPHICS: "false" })).toBe("off");
		expect(graphicsEnabled({ INCEPTION_GRAPHICS: "1" })).toBe("force");
		expect(graphicsEnabled({ INCEPTION_GRAPHICS: "on" })).toBe("force");
		expect(graphicsEnabled({ INCEPTION_GRAPHICS: "yes" })).toBe("force");
		expect(graphicsEnabled({ INCEPTION_GRAPHICS: "true" })).toBe("force");
		expect(graphicsEnabled({ INCEPTION_GRAPHICS: "force" })).toBe("force");
		expect(graphicsEnabled({ INCEPTION_GRAPHICS: " ON " })).toBe("force");
		expect(graphicsEnabled({ INCEPTION_GRAPHICS: "maybe" })).toBe("auto");
	});
});

describe("detectGraphics", () => {
	const DA1_SIXEL = `${ESC}[?61;4;6;7;14;21;22;23;24;28;32;42;52c`;
	const DA1_NOSIXEL = `${ESC}[?61;6;7;14c`;
	const CELL = `${ESC}[6;20;10t`;
	const WT = { WT_SESSION: "3f2b1c4e-0000-0000-0000-000000000000", TERM_PROGRAM: "Windows Terminal" };

	test("Windows Terminal: DA1 attribute 4 selects sixel, with the cell size", () => {
		const cap = detectGraphics(WT, DA1_SIXEL, CELL, "");
		expect(cap.protocol).toBe("sixel");
		expect(cap.cell).toEqual({ widthPx: 10, heightPx: 20 });
		expect(cap.reason).toContain("attribute 4");
	});

	test("conhost-attached shell: DA1 without attribute 4 but WT_SESSION set is still sixel", () => {
		const cap = detectGraphics({ WT_SESSION: "abc" }, DA1_NOSIXEL, "", "");
		expect(cap.protocol).toBe("sixel");
		expect(cap.reason).toContain("WT_SESSION");
		expect(cap.cell).toBeNull();
	});

	test("Windows Terminal with no DA1 reply at all is sixel", () => {
		expect(detectGraphics({ TERM_PROGRAM: "Windows Terminal" }, "", "", "").protocol).toBe("sixel");
	});

	test("a DA1 without attribute 4 and no known terminal is none", () => {
		const cap = detectGraphics({ TERM: "dumb" }, DA1_NOSIXEL, "", "");
		expect(cap.protocol).toBe("none");
		expect(cap.reason).toContain("attribute 4");
	});

	test("a sixel-capable TERM wins when there is no DA1 reply", () => {
		for (const term of ["xterm-256color", "xterm", "mlterm", "foot", "contour", "wezterm", "konsole", "st"]) {
			expect(detectGraphics({ TERM: term }, "", "", "").protocol).toBe("sixel");
		}
		// …but a DA1 reply that says "no sixel" overrides the TERM hint.
		expect(detectGraphics({ TERM: "foot" }, DA1_NOSIXEL, "", "").protocol).toBe("none");
	});

	test("kitty: env var, TERM, TERM_PROGRAM and a positive query reply", () => {
		expect(detectGraphics({ KITTY_WINDOW_ID: "1" }, "", "", "").protocol).toBe("kitty");
		expect(detectGraphics({ TERM: "xterm-kitty" }, "", "", "").protocol).toBe("kitty");
		expect(detectGraphics({ TERM_PROGRAM: "ghostty" }, "", "", "").protocol).toBe("kitty");
		expect(detectGraphics({ TERM_PROGRAM: "kitty" }, "", "", "").protocol).toBe("kitty");
		expect(detectGraphics({}, "", "", `${ESC}_Gi=1;OK${ST}`).protocol).toBe("kitty");
		// kitty outranks sixel even when the DA1 advertises attribute 4.
		expect(detectGraphics({ KITTY_WINDOW_ID: "1" }, DA1_SIXEL, CELL, "").protocol).toBe("kitty");
	});

	test("iTerm2 is the last resort", () => {
		expect(detectGraphics({ TERM_PROGRAM: "iTerm.app" }, "", "", "").protocol).toBe("iterm2");
		expect(detectGraphics({ LC_TERMINAL: "iTerm2" }, "", "", "").protocol).toBe("iterm2");
	});

	test("junk replies and a bare env select none", () => {
		expect(detectGraphics({ TERM: "dumb" }, "junk", "junk", "junk").protocol).toBe("none");
		expect(detectGraphics({}, "", "", "").protocol).toBe("none");
	});

	test("INCEPTION_GRAPHICS=0 forces off even on Windows Terminal", () => {
		const cap = detectGraphics({ ...WT, INCEPTION_GRAPHICS: "0" }, DA1_SIXEL, CELL, "");
		expect(cap.protocol).toBe("none");
		expect(cap.reason).toContain("INCEPTION_GRAPHICS");
	});

	test("INCEPTION_GRAPHICS=1 forces on with a sixel + default-cell fallback", () => {
		const cap = detectGraphics({ INCEPTION_GRAPHICS: "1", TERM: "dumb" }, "junk", "", "");
		expect(cap.protocol).toBe("sixel");
		expect(cap.cell).toEqual({ ...DEFAULT_CELL });
		// Forced on but a protocol was detectable: the real protocol still wins.
		expect(detectGraphics({ INCEPTION_GRAPHICS: "1", KITTY_WINDOW_ID: "1" }, "", "", "").protocol).toBe("kitty");
		expect(detectGraphics({ INCEPTION_GRAPHICS: "1" }, DA1_SIXEL, CELL, "").cell).toEqual({
			widthPx: 10,
			heightPx: 20,
		});
	});
});

describe("encodeSixel", () => {
	test("1-pixel image, byte-exact", () => {
		const out = encodeSixel(solid(1, 1, [255, 0, 0]));
		// #0: red at 100 percent; the single column has bit 0 set → 0x3F+1 = '@'.
		expect(out).toBe(`${ESC}P0;1;0q"1;1;1;1#0;2;100;0;0#0@${ST}`);
	});

	test("2x6 all one colour collapses to one band with one colour", () => {
		const out = encodeSixel(solid(2, 6, [0, 255, 0]));
		// All six rows are set → value 63 → '~' in both columns. Two identical
		// chars do not earn a run (!2~ is longer), so they stay literal.
		expect(out).toBe(`${ESC}P0;1;0q"1;1;2;6#0;2;0;100;0#0~~${ST}`);
	});

	test("long runs use !Pn repeat notation once it saves bytes", () => {
		const out = encodeSixel(solid(10, 6, [255, 255, 255]));
		expect(out).toBe(`${ESC}P0;1;0q"1;1;10;6#0;2;100;100;100#0!10~${ST}`);
		// Pn < 4 must stay literal: '!3~' would be 4 bytes, the same as '~~~'.
		expect(encodeSixel(solid(3, 6, [255, 255, 255]))).toBe(`${ESC}P0;1;0q"1;1;3;6#0;2;100;100;100#0~~~${ST}`);
	});

	test("a 3-band image has exactly 2 '-' separators and never a trailing '-'", () => {
		const out = encodeSixel(solid(2, 18, [255, 255, 255]));
		const { body, terminator } = sixelParts(out);
		expect((body.match(/-/g) ?? []).length).toBe(2);
		expect(body.endsWith("-")).toBe(false);
		expect(out).toBe(`${ESC}P0;1;0q"1;1;2;18#0;2;100;100;100#0~~-#0~~-#0~~${ST}`);
		expect(terminator).toBe(ST);
	});

	test("each palette entry gets its own #Pc;2;r;g;b definition", () => {
		const img: RasterImage = {
			width: 2,
			height: 1,
			palette: [
				[255, 0, 0],
				[0, 0, 255],
			],
			pixels: [0, 1],
		};
		const out = encodeSixel(img);
		expect((out.match(/#\d+;2;\d+;\d+;\d+/g) ?? []).length).toBe(2);
		expect(out).toContain("#0;2;100;0;0");
		expect(out).toContain("#1;2;0;0;100");
		// Two colours in one band: '$' returns to x=0, and the zero column of
		// colour 1 before its painted column is kept ('?' = 0x3F = value 0).
		expect(sixelParts(out).body).toBe('"1;1;2;1#0;2;100;0;0#1;2;0;0;100#0@$#1?@');
	});

	test("percent conversion is 255→100, 0→0, 128→50", () => {
		const img: RasterImage = {
			width: 3,
			height: 1,
			palette: [
				[255, 0, 0],
				[0, 0, 0],
				[128, 128, 128],
			],
			pixels: [0, 1, 2],
		};
		const out = encodeSixel(img);
		expect(out).toContain("#0;2;100;0;0");
		expect(out).toContain("#1;2;0;0;0");
		expect(out).toContain("#2;2;50;50;50");
	});

	test("ST terminates exactly once, at the very end, and every data char is in 0x3F..0x7E", () => {
		const canvas = createCanvas(24, 20);
		drawLine(canvas, 0, 0, 23, 19, rgba(200, 60, 20));
		drawCircle(canvas, 12, 10, 7, rgba(20, 200, 120));
		const out = encodeSixel(toRaster(canvas));

		expect(out.endsWith(ST)).toBe(true);
		expect(out.split(ST).length - 1).toBe(1); // one ST only, and no ESC inside
		expect(out.startsWith(`${ESC}P0;1;0q`)).toBe(true);

		const { body } = sixelParts(out);
		expect(body.includes(ESC)).toBe(false);
		expect(body.startsWith(`"1;1;24;20`)).toBe(true);
		const data = sixelDataChars(body);
		expect(data.length).toBeGreaterThan(0);
		for (const ch of data) {
			const code = ch.charCodeAt(0);
			expect(code).toBeGreaterThanOrEqual(0x3f);
			expect(code).toBeLessThanOrEqual(0x7e);
		}
	});

	test("the last band's data is trimmed to its last painted column", () => {
		// 5 columns wide, only column 1 painted in the last band.
		const img: RasterImage = {
			width: 5,
			height: 7,
			palette: [
				[0, 0, 0],
				[255, 255, 255],
			],
			pixels: new Uint8Array(5 * 7), // band 0: all palette 0, band 1: row 6 palette 1 at x=1
		};
		img.pixels[6 * 5 + 1] = 1;
		const { body } = sixelParts(encodeSixel(img));
		// band 0: one run of colour 0 across all 5 columns (value 63 = '~').
		expect(body).toContain("#0!5~");
		// band 1: colour 0 is absent, colour 1 runs to column 1 only.
		// The band-1 run covers columns 0..1 only (a zero column then the
		// painted one) — columns 2..4 are trimmed away entirely.
		expect(body.endsWith("#1?@")).toBe(true);
	});

	test("an image with no pixels still emits a valid minimal sequence", () => {
		const out = encodeSixel({ width: 0, height: 0, palette: [], pixels: [] });
		expect(out).toBe(`${ESC}P0;1;0q"1;1;0;0${ST}`);
		expect(out.endsWith(ST)).toBe(true);
	});

	test("palette size is capped at 256 entries", () => {
		const palette: Array<[number, number, number]> = [];
		for (let i = 0; i < 300; i++) palette.push([i % 256, 0, 0]);
		const img: RasterImage = { width: 1, height: 1, palette, pixels: [0] };
		const defs = (encodeSixel(img).match(/#\d+;2;/g) ?? []).length;
		expect(defs).toBe(MAX_COLORS);
	});
});

describe("encodeKitty", () => {
	test("a small image is a single chunk that carries every control key", () => {
		const img: RasterImage = { width: 2, height: 2, palette: [[1, 2, 3]], pixels: [0, 0, 0, 0] };
		const out = encodeKitty(img);
		const chunks = kittyChunks(out);
		expect(chunks.length).toBe(1);
		expect(chunks[0]!.keys).toBe("a=T,f=24,s=2,v=2,m=0");
		expect(out.startsWith(`${ESC}_Ga=T,f=24,s=2,v=2,m=0;`)).toBe(true);
		expect(out.endsWith(ST)).toBe(true);
		expect(out.split(ST).length - 1).toBe(1);
	});

	test("the base64 payload decodes to exactly width*height*3 RGB bytes", () => {
		const img: RasterImage = {
			width: 3,
			height: 2,
			palette: [
				[10, 20, 30],
				[40, 50, 60],
			],
			pixels: [0, 1, 0, 1, 1, 0],
		};
		const chunks = kittyChunks(encodeKitty(img));
		const raw = Buffer.from(
			chunks.map((c) => c.data).join(""),
			"base64",
		);
		expect(raw.length).toBe(3 * 2 * 3);
		expect(Array.from(raw)).toEqual([10, 20, 30, 40, 50, 60, 10, 20, 30, 40, 50, 60, 40, 50, 60, 10, 20, 30]);
	});

	test("a payload over 4096 base64 bytes is chunked: m=1 on all but the last, keys only on the first", () => {
		const img = solid(64, 64, [9, 8, 7]); // 64*64*3 = 12288 raw → 16384 base64
		const out = encodeKitty(img);
		const chunks = kittyChunks(out);
		expect(chunks.length).toBe(4);
		for (const c of chunks) expect(c.data.length).toBeLessThanOrEqual(4096);
		for (const c of chunks) expect(c.data.length % 4).toBe(0);
		expect(chunks[0]!.keys).toBe("a=T,f=24,s=64,v=64,m=1");
		for (let i = 1; i < chunks.length - 1; i++) expect(chunks[i]!.keys).toBe("m=1");
		expect(chunks[chunks.length - 1]!.keys).toBe("m=0");

		const raw = Buffer.from(
			chunks.map((c) => c.data).join(""),
			"base64",
		);
		expect(raw.length).toBe(64 * 64 * 3);
		expect(raw[0]).toBe(9);
		expect(raw[raw.length - 1]).toBe(7);
	});

	test("an empty image still yields one well-formed sequence", () => {
		const out = encodeKitty({ width: 0, height: 0, palette: [], pixels: [] });
		expect(out).toBe(`${ESC}_Ga=T,f=24,s=0,v=0,m=0;${ST}`);
	});
});

describe("encodeIterm2", () => {
	test("OSC 1337 envelope with a PNG payload, BEL-terminated", () => {
		const out = encodeIterm2(solid(4, 3, [255, 0, 0]));
		expect(out.startsWith(`${ESC}]1337;File=inline=1;width=4px;height=3px;preserveAspectRatio=0:`)).toBe(true);
		expect(out.endsWith(BEL)).toBe(true);
		expect(out.split(BEL).length - 1).toBe(1);
	});

	test("the base64 payload is a PNG with the right signature and IHDR dimensions", () => {
		const out = encodeIterm2(solid(7, 5, [10, 20, 30]));
		const marker = "preserveAspectRatio=0:";
		const b64 = out.slice(out.indexOf(marker) + marker.length, -1);
		const png = Buffer.from(b64, "base64");
		expect(Array.from(png.subarray(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
		expect(png.subarray(12, 16).toString("latin1")).toBe("IHDR");
		expect(png.readUInt32BE(16)).toBe(7);
		expect(png.readUInt32BE(20)).toBe(5);
	});

	test("the PNG's IDAT inflates to filter-byte-0 scanlines of palette indices", () => {
		const img: RasterImage = {
			width: 2,
			height: 2,
			palette: [
				[1, 1, 1],
				[2, 2, 2],
			],
			pixels: [1, 0, 0, 1],
		};
		const out = encodeIterm2(img);
		const marker = "preserveAspectRatio=0:";
		const png = Buffer.from(out.slice(out.indexOf(marker) + marker.length, -1), "base64");

		// Walk the chunks and pull out IDAT.
		let off = 8;
		let idat = Buffer.alloc(0);
		let sawPlte = false;
		while (off < png.length) {
			const len = png.readUInt32BE(off);
			const type = png.subarray(off + 4, off + 8).toString("latin1");
			const data = png.subarray(off + 8, off + 8 + len);
			if (type === "PLTE") sawPlte = true;
			if (type === "IDAT") idat = Buffer.concat([idat, data]);
			off += 12 + len;
		}
		expect(sawPlte).toBe(true);
		const raw = inflateSync(idat);
		// 2 rows × (1 filter byte + 2 pixels)
		expect(Array.from(raw)).toEqual([0, 1, 0, 0, 0, 1]);
	});
});

describe("encodeImage dispatcher", () => {
	test("routes to the right encoder and returns '' for none", () => {
		const img = solid(2, 2, [7, 7, 7]);
		expect(encodeImage(img, "sixel")).toBe(encodeSixel(img));
		expect(encodeImage(img, "kitty")).toBe(encodeKitty(img));
		expect(encodeImage(img, "iterm2")).toBe(encodeIterm2(img));
		expect(encodeImage(img, "none")).toBe("");
	});
});

describe("rasterizer", () => {
	test("a line from (0,0) to (9,4) has a pixel in every x column", () => {
		const canvas = createCanvas(20, 12);
		drawLine(canvas, 0, 0, 9, 4, rgba(255, 255, 255));
		for (let x = 0; x <= 9; x++) {
			let touched = false;
			for (let y = 0; y < canvas.height; y++) {
				if (canvas.pixels[y * canvas.width + x]! >>> 24 > 0) touched = true;
			}
			expect(touched).toBe(true);
		}
	});

	test("a 0..45 degree sweep never leaves a gap", () => {
		for (let deg = 0; deg <= 45; deg++) {
			const canvas = createCanvas(48, 48);
			const rad = (deg * Math.PI) / 180;
			const x1 = Math.round(30 * Math.cos(rad));
			const y1 = Math.round(30 * Math.sin(rad));
			drawLine(canvas, 0, 0, x1, y1, rgba(255, 255, 255));
			for (let x = 0; x <= x1; x++) {
				let touched = false;
				for (let y = 0; y < canvas.height; y++) {
					if (canvas.pixels[y * canvas.width + x]! >>> 24 > 0) touched = true;
				}
				expect(touched).toBe(true);
			}
		}
	});

	test("a steep line is solid in every y row", () => {
		const canvas = createCanvas(16, 16);
		drawLine(canvas, 1, 0, 5, 15, rgba(255, 255, 255));
		for (let y = 0; y < 16; y++) {
			let touched = false;
			for (let x = 0; x < canvas.width; x++) {
				if (canvas.pixels[y * canvas.width + x]! >>> 24 > 0) touched = true;
			}
			expect(touched).toBe(true);
		}
	});

	test("a vertical 1px line is solid and a horizontal 1px line is solid", () => {
		const v = createCanvas(10, 10);
		drawLine(v, 3, 0, 3, 9, rgba(255, 255, 255));
		for (let y = 0; y < 10; y++) expect(v.pixels[y * 10 + 3]! >>> 24 > 0).toBe(true);

		const h = createCanvas(10, 10);
		drawLine(h, 0, 5, 9, 5, rgba(255, 255, 255));
		for (let x = 0; x < 10; x++) expect(h.pixels[5 * 10 + x]! >>> 24 > 0).toBe(true);
	});

	test("the anti-aliased line never produces an opaque-edge staircase: intermediate coverage exists", () => {
		const canvas = createCanvas(32, 32);
		drawLine(canvas, 0, 0, 31, 11, rgba(255, 255, 255));
		const alphas = new Set<number>();
		for (let i = 0; i < canvas.pixels.length; i++) {
			const a = canvas.pixels[i]! >>> 24;
			if (a > 0) alphas.add(a);
		}
		// A hard (non anti-aliased) line would only produce 255.
		expect(alphas.size).toBeGreaterThan(1);
	});

	test("setPixel replaces, plotBlend composites source-over", () => {
		const canvas = createCanvas(4, 4);
		setPixel(canvas, 1, 1, rgba(255, 0, 0));
		expect(canvas.pixels[1 * 4 + 1]).toBe(rgba(255, 0, 0));
		// Half-covered white over opaque red → pinkish, alpha stays opaque.
		plotBlend(canvas, 1, 1, rgba(255, 255, 255), 0.5);
		const px = canvas.pixels[1 * 4 + 1]!;
		expect(px >>> 24).toBe(255);
		expect((px >>> 16) & 0xff).toBe(255);
		expect((px >>> 8) & 0xff).toBe(128);
		expect(px & 0xff).toBe(128);
	});

	test("setPixel and plotBlend ignore out-of-bounds writes", () => {
		const canvas = createCanvas(3, 3);
		setPixel(canvas, -1, 0, rgba(255, 255, 255));
		setPixel(canvas, 3, 3, rgba(255, 255, 255));
		plotBlend(canvas, 9, 9, rgba(255, 255, 255));
		expect(Array.from(canvas.pixels).every((p) => p === 0)).toBe(true);
	});

	test("fillRect, drawRect, drawDisc and drawCircle paint inside the canvas", () => {
		const canvas = createCanvas(20, 20);
		fillRect(canvas, 2, 2, 4, 3, rgba(0, 255, 0));
		expect(canvas.pixels[2 * 20 + 2]! >>> 24 > 0).toBe(true);
		expect(canvas.pixels[4 * 20 + 5]! >>> 24 > 0).toBe(true);
		expect(canvas.pixels[5 * 20 + 2]).toBe(0); // bottom edge is exclusive

		const outline = createCanvas(20, 20);
		drawRect(outline, 1, 1, 6, 6, rgba(0, 0, 255));
		expect(outline.pixels[1 * 20 + 1]! >>> 24 > 0).toBe(true); // corner
		expect(outline.pixels[3 * 20 + 3]).toBe(0); // hollow centre

		const disc = createCanvas(24, 24);
		drawDisc(disc, 12, 12, 6, rgba(255, 255, 255));
		expect(disc.pixels[12 * 24 + 12]! >>> 24 > 0).toBe(true); // centre filled
		const hole = createCanvas(24, 24);
		drawCircle(hole, 12, 12, 6, rgba(255, 255, 255));
		expect(hole.pixels[12 * 24 + 12]).toBe(0); // ring, not disc
		let ringHit = false;
		for (let x = 0; x < 24; x++) if (hole.pixels[12 * 24 + x]! >>> 24 > 0) ringHit = true;
		expect(ringHit).toBe(true);
	});

	test("drawing stays inside the canvas bounds", () => {
		const canvas = createCanvas(8, 8);
		drawLine(canvas, -20, -3, 40, 50, rgba(255, 255, 255));
		drawCircle(canvas, -5, -5, 12, rgba(255, 255, 255));
		expect(canvas.pixels.length).toBe(64);
	});
});

describe("toRaster", () => {
	test("returns at most 256 colours and resolves every pixel to a real entry", () => {
		const canvas = createCanvas(40, 40);
		fillRect(canvas, 0, 0, 40, 40, rgba(8, 8, 16));
		drawLine(canvas, 0, 0, 39, 39, rgba(255, 255, 255));
		drawCircle(canvas, 20, 20, 12, rgba(80, 200, 255));
		const raster = toRaster(canvas);
		expect(raster.width).toBe(40);
		expect(raster.height).toBe(40);
		expect(raster.pixels.length).toBe(1600);
		expect(raster.palette.length).toBeLessThanOrEqual(256);
		expect(raster.palette.length).toBeGreaterThan(1);
		for (const p of raster.pixels) expect(p).toBeLessThan(raster.palette.length);
	});

	test("quantises deterministically when the canvas has more than 256 colours", () => {
		const canvas = createCanvas(400, 1);
		for (let i = 0; i < 400; i++) setPixel(canvas, i, 0, rgba(i % 256, (i * 7) % 256, (i * 13) % 256));
		const a = toRaster(canvas);
		const b = toRaster(canvas);
		expect(a.palette.length).toBeLessThanOrEqual(256);
		expect(a.palette).toEqual(b.palette);
		expect(Array.from(a.pixels)).toEqual(Array.from(b.pixels));
	});

	test("transparent canvas pixels composite to black", () => {
		const canvas = createCanvas(2, 1);
		setPixel(canvas, 1, 0, rgba(255, 255, 255));
		const raster = toRaster(canvas);
		expect(raster.palette[0]).toEqual([0, 0, 0]);
		expect(raster.pixels[0]).toBe(0);
		expect(raster.palette[raster.pixels[1]!]).toEqual([255, 255, 255]);
	});

	test("an empty canvas still produces a usable raster", () => {
		const raster = toRaster(createCanvas(0, 0));
		expect(raster.width).toBe(0);
		expect(raster.height).toBe(0);
		expect(raster.palette.length).toBe(1);
		expect(encodeSixel(raster).endsWith(ST)).toBe(true);
	});

	test("quantizeColor maps a colour to the 6×6×6 cube or the grey ramp", () => {
		expect(quantizeColor(rgba(0, 0, 0))).toBe(rgba(0, 0, 0));
		expect(quantizeColor(rgba(255, 255, 255))).toBe(rgba(255, 255, 255));
		// A near-cube colour snaps to the cube corner and keeps its alpha.
		const q = quantizeColor(rgba(250, 3, 250));
		expect(q >>> 24).toBe(255);
		expect((q >>> 16) & 0xff).toBe(255);
		expect(q & 0xff).toBe(255);
		// Mid grey snaps onto the grey ramp.
		const g = quantizeColor(rgba(128, 128, 128));
		expect((g >>> 16) & 0xff).toBe((g >>> 8) & 0xff);
		expect(g & 0xff).toBe((g >>> 16) & 0xff);
	});
});

// ---------------------------------------------------------------------------
// Regression coverage for the Gfx-Audit findings (Gfx-Fix2)
// ---------------------------------------------------------------------------

/** Independent bit-at-a-time CRC32 (no lookup table, so it cannot share a bug). */
function crc32Ref(bytes: Uint8Array): number {
	let c = 0xffffffff;
	for (let i = 0; i < bytes.length; i++) {
		c = (c ^ bytes[i]!) >>> 0;
		for (let k = 0; k < 8; k++) c = c & 1 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
	}
	return (c ^ 0xffffffff) >>> 0;
}

/** Independent Adler32 (RFC 1950 trailer). */
function adler32Ref(bytes: Uint8Array): number {
	let a = 1;
	let b = 0;
	for (let i = 0; i < bytes.length; i++) {
		a = (a + bytes[i]!) % 65521;
		b = (b + a) % 65521;
	}
	return ((b << 16) | a) >>> 0;
}

/** The PNG payload inside an OSC 1337 envelope. */
function itermPng(out: string): Buffer {
	const marker = "preserveAspectRatio=0:";
	return Buffer.from(out.slice(out.indexOf(marker) + marker.length, -1), "base64");
}

type PngChunk = { type: string; data: Buffer; crc: number; crcOk: boolean };

/** Walk a PNG into chunks, re-deriving every declared CRC independently. */
function pngChunks(png: Buffer): PngChunk[] {
	const out: PngChunk[] = [];
	let off = 8;
	while (off + 12 <= png.length) {
		const len = png.readUInt32BE(off);
		const type = png.subarray(off + 4, off + 8).toString("latin1");
		const data = png.subarray(off + 8, off + 8 + len);
		const crc = png.readUInt32BE(off + 8 + len);
		const want = crc32Ref(Buffer.concat([png.subarray(off + 4, off + 8), data]));
		out.push({ type, data, crc, crcOk: crc === want });
		off += 12 + len;
	}
	expect(off).toBe(png.length); // chunks tile the file exactly
	return out;
}

/** Split a zlib stream's stored deflate blocks; asserts the block headers. */
function storedBlocks(z: Buffer): Array<{ final: boolean; len: number; data: Buffer }> {
	expect(z.length).toBeGreaterThan(6);
	expect(z[0]! & 0x0f).toBe(8); // CM = deflate
	expect(z[0]! >> 4).toBeLessThanOrEqual(7); // CINFO
	expect(((z[0]! << 8) | z[1]!) % 31).toBe(0); // FCHECK
	expect(z[1]! & 0x20).toBe(0); // no FDICT
	const blocks: Array<{ final: boolean; len: number; data: Buffer }> = [];
	let off = 2;
	for (;;) {
		const head = z[off]!;
		expect(head & 0x06).toBe(0); // BTYPE = 00 (stored)
		const len = z.readUInt16LE(off + 1);
		const nlen = z.readUInt16LE(off + 3);
		expect(nlen).toBe(~len & 0xffff);
		blocks.push({ final: (head & 1) === 1, len, data: z.subarray(off + 5, off + 5 + len) });
		off += 5 + len;
		if ((head & 1) === 1) break;
	}
	expect(off + 4).toBe(z.length); // exactly the 4-byte Adler32 trailer follows
	return blocks;
}

describe("PNG container (iTerm2 payload)", () => {
	test("chunk CRCs, PLTE length, zlib header and Adler32 all check out byte-for-byte", () => {
		const img: RasterImage = {
			width: 3,
			height: 2,
			palette: [
				[255, 0, 0],
				[0, 255, 0],
			],
			pixels: [1, 0, 1, 0, 1, 0],
		};
		const png = itermPng(encodeIterm2(img));
		expect(Array.from(png.subarray(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

		const chunks = pngChunks(png);
		expect(chunks.map((c) => c.type)).toEqual(["IHDR", "PLTE", "IDAT", "IEND"]);
		for (const c of chunks) expect(c.crcOk).toBe(true);
		expect(chunks[3]!.crc).toBe(0xae426082); // the canonical IEND CRC

		const ihdr = chunks[0]!.data;
		expect(ihdr.length).toBe(13);
		expect(ihdr.readUInt32BE(0)).toBe(3);
		expect(ihdr.readUInt32BE(4)).toBe(2);
		expect(ihdr[8]).toBe(8); // bit depth
		expect(ihdr[9]).toBe(3); // colour type: indexed
		expect(ihdr[10]).toBe(0);
		expect(ihdr[11]).toBe(0);
		expect(ihdr[12]).toBe(0);

		// PLTE is always the full 256-entry palette, zero-padded.
		const plte = chunks[1]!.data;
		expect(plte.length).toBe(768);
		expect(Array.from(plte.subarray(0, 6))).toEqual([255, 0, 0, 0, 255, 0]);
		expect(Array.from(plte.subarray(6)).every((v) => v === 0)).toBe(true);

		const z = chunks[2]!.data;
		expect(z[0]).toBe(0x78);
		expect(z[1]).toBe(0x01);
		const blocks = storedBlocks(z);
		expect(blocks.length).toBe(1);
		expect(blocks[0]!.final).toBe(true);
		expect(blocks[0]!.len).toBe(2 * (3 + 1));
		const raw = blocks[0]!.data;
		expect(Array.from(raw)).toEqual([0, 1, 0, 1, 0, 0, 1, 0]);
		expect(Array.from(inflateSync(z))).toEqual(Array.from(raw));
		expect(z.subarray(z.length - 4).readUInt32BE(0)).toBe(adler32Ref(raw));
	});

	test("stored blocks split at exactly 65535 bytes with NLEN = ~LEN", () => {
		const img = solid(255, 300, [1, 2, 3]); // raw = 300 * 256 = 76800 bytes
		const idat = pngChunks(itermPng(encodeIterm2(img))).find((c) => c.type === "IDAT")!;
		const blocks = storedBlocks(idat.data);
		expect(blocks.map((b) => b.len)).toEqual([65535, 76800 - 65535]);
		expect(blocks.map((b) => b.final)).toEqual([false, true]);
		const raw = Buffer.concat(blocks.map((b) => b.data));
		expect(raw.length).toBe(76800);
		expect(raw[0]).toBe(0); // filter byte 0 on the first scanline
		expect(inflateSync(idat.data).length).toBe(76800);
		expect(idat.data.subarray(idat.data.length - 4).readUInt32BE(0)).toBe(adler32Ref(raw));
	});

	test("a raw length of exactly 65535 stays one block, with no empty trailing block", () => {
		const img = solid(256, 255, [9, 9, 9]); // raw = 255 * 257 = 65535
		const idat = pngChunks(itermPng(encodeIterm2(img))).find((c) => c.type === "IDAT")!;
		const blocks = storedBlocks(idat.data);
		expect(blocks.length).toBe(1);
		expect(blocks[0]!.len).toBe(65535);
		expect(blocks[0]!.final).toBe(true);
	});

	test("a zero dimension never reaches IHDR: the envelope is empty instead", () => {
		// W3C PNG: width/height "Zero is an invalid value".
		expect(encodeIterm2({ width: 0, height: 0, palette: [], pixels: [] })).toBe("");
		expect(encodeIterm2(toRaster(createCanvas(0, 0)))).toBe("");
		expect(encodeIterm2({ width: 0, height: 4, palette: [[1, 2, 3]], pixels: [] })).toBe("");
		// sixel and kitty stay benign and still emit their minimal envelope.
		expect(encodeSixel({ width: 0, height: 0, palette: [], pixels: [] })).toBe(`${ESC}P0;1;0q"1;1;0;0${ST}`);
		expect(encodeKitty({ width: 0, height: 0, palette: [], pixels: [] })).toBe(`${ESC}_Ga=T,f=24,s=0,v=0,m=0;${ST}`);
	});
});

describe("encodeKitty chunkSize", () => {
	test("chunkSize sets the chunk boundary and is sanitised to a multiple of 4", () => {
		const img = solid(8, 8, [5, 6, 7]); // 64*3 = 192 raw -> 256 base64 chars
		const chunks = kittyChunks(encodeKitty(img, { chunkSize: 64 }));
		expect(chunks.map((c) => c.data.length)).toEqual([64, 64, 64, 64]);
		expect(chunks[0]!.keys).toBe("a=T,f=24,s=8,v=8,m=1");
		expect(chunks[3]!.keys).toBe("m=0");
		expect(Buffer.from(chunks.map((c) => c.data).join(""), "base64").length).toBe(192);

		const tiny = kittyChunks(encodeKitty(img, { chunkSize: 1 }));
		expect(tiny.length).toBe(64);
		for (const c of tiny) expect(c.data.length).toBe(4);
		// A chunkSize that is not a multiple of 4 is rounded down to one.
		expect(kittyChunks(encodeKitty(img, { chunkSize: 70 })).map((c) => c.data.length)).toEqual([
			68, 68, 68, 52,
		]);
		// Anything unusable falls back to the 4096 default (single chunk here).
		for (const bad of [0, -5, NaN, Infinity]) {
			expect(kittyChunks(encodeKitty(img, { chunkSize: bad })).map((c) => c.data.length)).toEqual([256]);
		}
	});
});

describe("detectGraphics: deny-list, normalisation and precedence", () => {
	const DA1_SIXEL = `${ESC}[?61;4;6;7;14;21;22;23;24;28;32;42;52c`;

	test("the no-DA1 path denies sixel for alacritty, Apple_Terminal, vscode and mintty", () => {
		for (const program of ["alacritty", "Apple_Terminal", "vscode", "mintty"]) {
			const cap = detectGraphics({ TERM_PROGRAM: program, TERM: "xterm-256color" }, "", "", "");
			expect(cap.protocol).toBe("none");
		}
		// The deny-list only applies where there is no DA1 evidence: a real
		// sixel reply still wins.
		expect(detectGraphics({ TERM_PROGRAM: "mintty", TERM: "xterm-256color" }, DA1_SIXEL, "", "").protocol).toBe(
			"sixel",
		);
	});

	test("TERM_PROGRAM / TERM are compared trimmed and case-insensitively", () => {
		expect(detectGraphics({ TERM_PROGRAM: "  WINDOWS TERMINAL " }, "", "", "").protocol).toBe("sixel");
		expect(detectGraphics({ TERM_PROGRAM: "Windows_Terminal" }, "", "", "").protocol).toBe("sixel");
		expect(detectGraphics({ TERM_PROGRAM: "WindowsTerminal" }, "", "", "").protocol).toBe("sixel");
		expect(detectGraphics({ TERM_PROGRAM: "GHOSTTY" }, "", "", "").protocol).toBe("kitty");
		expect(detectGraphics({ TERM_PROGRAM: "  Kitty  " }, "", "", "").protocol).toBe("kitty");
		expect(detectGraphics({ TERM_PROGRAM: "ITERM.APP" }, "", "", "").protocol).toBe("iterm2");
		expect(detectGraphics({ LC_TERMINAL: "ITERM2" }, "", "", "").protocol).toBe("iterm2");
		expect(detectGraphics({ TERM: "  XTERM-256COLOR " }, "", "", "").protocol).toBe("sixel");
	});

	test("iTerm2 outranks the sixel TERM fallback when there is no DA1 reply", () => {
		const cap = detectGraphics({ TERM_PROGRAM: "iTerm.app", TERM: "xterm-256color" }, "", "", "");
		expect(cap.protocol).toBe("iterm2");
		expect(cap.reason).toContain("TERM_PROGRAM=iTerm.app");
		expect(detectGraphics({ LC_TERMINAL: "iTerm2", TERM: "xterm-256color" }, "", "", "").protocol).toBe("iterm2");
		// It still wins when the DA1 reply has no sixel bit.
		expect(
			detectGraphics({ TERM_PROGRAM: "iTerm.app", TERM: "xterm-256color" }, `${ESC}[?61;6;7c`, "", "").protocol,
		).toBe("iterm2");
		// …but an explicit DA1 attribute 4 (checked earlier) still selects sixel.
		expect(detectGraphics({ TERM_PROGRAM: "iTerm.app" }, DA1_SIXEL, "", "").protocol).toBe("sixel");
	});
});

describe("probe parsing tolerates our own echoed query", () => {
	test("parseDa1 skips the echoed ESC[c and keeps the real reply", () => {
		expect(parseDa1(`${ESC}[c${ESC}[?61;4c`)).toEqual({ sixel: true, attributes: [61, 4] });
		expect(parseDa1(`${ESC}[c${ESC}[?61;4;6;7c${ESC}[c`)).toEqual({ sixel: true, attributes: [61, 4, 6, 7] });
		// 8-bit CSI (0x9B) spelling is accepted too.
		expect(parseDa1("\x9b?61;4c")).toEqual({ sixel: true, attributes: [61, 4] });
		expect(parseDa1(`${ESC}[c`)).toEqual({ sixel: false, attributes: [] }); // echo only
		// A real "no sixel" reply still vetoes, even behind an echo.
		expect(parseDa1(`${ESC}[c${ESC}[?1;0c`).sixel).toBe(false);
	});

	test("parseKittyReply scans every APC, ignoring the echoed a=q query", () => {
		expect(parseKittyReply(`${ESC}_Ga=q,i=1;${ST}${ESC}_Gi=1;OK${ST}`)).toEqual({ ok: true });
		expect(parseKittyReply(`${ESC}_Ga=q,i=1;${ST}${ESC}_Gi=1;OKSTATE${ST}`)).toEqual({ ok: true });
		expect(parseKittyReply(`${ESC}_Ga=q,i=1;${ST}`)).toEqual({ ok: false }); // echo only
		expect(parseKittyReply(`${ESC}_Ga=q,i=1;${ST}${ESC}_Gi=1;ENOENT${ST}`)).toEqual({ ok: false });
	});
});

describe("drawLine endpoint coverage", () => {
	const W = rgba(255, 255, 255);

	test("a horizontal line has full-intensity endpoints, not alpha 128", () => {
		const c = createCanvas(8, 4);
		drawLine(c, 1, 1, 6, 1, W);
		const row: number[] = [];
		for (let x = 0; x < 8; x++) row.push(c.pixels[1 * 8 + x]! >>> 24);
		expect(row).toEqual([0, 255, 255, 255, 255, 255, 255, 0]);
	});

	test("a vertical line has full-intensity endpoints too", () => {
		const c = createCanvas(4, 8);
		drawLine(c, 2, 1, 2, 6, W);
		const col: number[] = [];
		for (let y = 0; y < 8; y++) col.push(c.pixels[y * 4 + 2]! >>> 24);
		expect(col).toEqual([0, 255, 255, 255, 255, 255, 255, 0]);
	});

	test("a zero-length line is ONE fully opaque pixel", () => {
		const c = createCanvas(8, 8);
		drawLine(c, 4, 4, 4, 4, W);
		expect(c.pixels[4 * 8 + 4]! >>> 24).toBe(255);
		let lit = 0;
		for (const p of c.pixels) if (p >>> 24 > 0) lit++;
		expect(lit).toBe(1);
	});

	test("a one-pixel 45-degree step reaches full opacity at both ends", () => {
		const c = createCanvas(8, 8);
		drawLine(c, 2, 2, 3, 3, W);
		expect(c.pixels[2 * 8 + 2]! >>> 24).toBe(255);
		expect(c.pixels[3 * 8 + 3]! >>> 24).toBe(255);
	});

	test("every drawRect corner is 255, not 192", () => {
		const c = createCanvas(20, 20);
		drawRect(c, 3, 3, 8, 5, W);
		for (const [x, y] of [
			[3, 3],
			[10, 3],
			[3, 7],
			[10, 7],
		] as Array<[number, number]>) {
			expect(c.pixels[y * 20 + x]! >>> 24).toBe(255);
		}
	});
});

describe("plotBlend / setPixel / fillRect boundary semantics", () => {
	const WHITE = rgba(255, 255, 255);

	test("NaN coverage is a no-op for both an opaque and a transparent destination", () => {
		const opaque = createCanvas(2, 1);
		setPixel(opaque, 0, 0, rgba(0, 255, 0));
		plotBlend(opaque, 0, 0, WHITE, NaN);
		expect(opaque.pixels[0]).toBe(0xff00ff00); // NOT annihilated to 0x00000000

		const clear = createCanvas(2, 1);
		plotBlend(clear, 0, 0, WHITE, NaN);
		expect(clear.pixels[0]).toBe(0);
	});

	test("blending onto a TRANSPARENT destination yields the source at the scaled alpha", () => {
		const c = createCanvas(2, 1);
		plotBlend(c, 0, 0, rgba(0, 255, 0), 1);
		expect(c.pixels[0]).toBe(0xff00ff00);
		const half = createCanvas(2, 1);
		plotBlend(half, 0, 0, WHITE, 0.5);
		expect(half.pixels[0]).toBe(0x80ffffff);
		expect(half.pixels[0]! >>> 24).toBe(128);
	});

	test("a colour with alpha 0 is a no-op in setPixel, plotBlend AND fillRect", () => {
		const c = createCanvas(2, 2);
		fillRect(c, 0, 0, 2, 2, WHITE);
		setPixel(c, 0, 0, 0x00ff0000);
		expect(c.pixels[0]).toBe(0xffffffff);
		fillRect(c, 0, 0, 1, 1, 0x00ff0000);
		expect(c.pixels[0]).toBe(0xffffffff);
		plotBlend(c, 0, 0, 0x00ff0000, 1);
		expect(c.pixels[0]).toBe(0xffffffff);
	});

	test("a negative coordinate in (-0.5, 0) does not wrap onto pixel 0", () => {
		for (const x of [-0.4, -0.4999, -1e-7, -0.5]) {
			const c = createCanvas(4, 1);
			setPixel(c, x, 0, rgba(255, 0, 0));
			expect(c.pixels[0]).toBe(0);
			plotBlend(c, x, 0, rgba(255, 0, 0), 1);
			expect(c.pixels[0]).toBe(0);
			fillRect(c, x, 0, 2, 1, rgba(255, 0, 0)); // fillRect starts at x=0
			expect(c.pixels[0]).toBe(0xffff0000);
		}
	});

	test("rgba() alpha goes through the same clamp as RGB: NaN is transparent, Infinity opaque", () => {
		// NaN alpha is NOT grandfathered into 0xffffffff any more: it goes through
		// clamp255 exactly like the RGB channels, and clamp255(non-finite) is 0 —
		// the same answer rgba(Infinity, 255, 255, 1) gives for its red channel.
		expect(rgba(255, 255, 255, NaN) >>> 24).toBe(0);
		expect(rgba(255, 255, 255, Infinity) >>> 24).toBe(0);
		expect(rgba(Infinity, 255, 255, 1) >>> 24).toBe(255);
		expect(rgba(255, 255, 255, 1) >>> 24).toBe(255);
		expect(rgba(255, 255, 255, -1) >>> 24).toBe(0);
		// …and because alpha 0 is a no-op everywhere, a NaN alpha can no longer
		// erase a pixel through setPixel or fillRect.
		const c = createCanvas(1, 1);
		fillRect(c, 0, 0, 1, 1, WHITE);
		setPixel(c, 0, 0, rgba(255, 255, 255, NaN));
		expect(c.pixels[0]).toBe(0xffffffff);
		fillRect(c, 0, 0, 1, 1, rgba(255, 255, 255, NaN));
		expect(c.pixels[0]).toBe(0xffffffff);
	});
});

describe("total functions on absurd input", () => {
	test("non-finite and absurd dimensions degrade to 0x0, never a throw", () => {
		for (const bad of [Infinity, NaN, -Infinity, -1, 1e5, 3e9]) {
			expect(createCanvas(bad, 1).width).toBe(0);
			expect(createCanvas(1, bad).height).toBe(0);
			expect(toRaster({ width: bad, height: 1, pixels: new Uint32Array(0) } as unknown as Canvas).width).toBe(0);
		}
		expect(createCanvas(1e5, 1e5).pixels.length).toBe(0);
		// The encoders stay total as well.
		expect(() => encodeSixel({ width: Infinity, height: Infinity, palette: [[0, 0, 0]], pixels: [0] })).not.toThrow();
		expect(() => encodeKitty({ width: Infinity, height: 1, palette: [[0, 0, 0]], pixels: [0] })).not.toThrow();
		expect(() => encodeIterm2({ width: Infinity, height: 1, palette: [[0, 0, 0]], pixels: [0] })).not.toThrow();
		expect(encodeSixel({ width: Infinity, height: 1, palette: [[0, 0, 0]], pixels: [0] })).not.toContain("Infinity");
		expect(encodeKitty({ width: Infinity, height: 1, palette: [[0, 0, 0]], pixels: [0] })).toBe(
			`${ESC}_Ga=T,f=24,s=0,v=0,m=0;${ST}`,
		);
		expect(encodeIterm2({ width: Infinity, height: 1, palette: [[0, 0, 0]], pixels: [0] })).toBe("");
	});

	test("drawLine with an absurd endpoint returns immediately and stays inside the canvas", () => {
		const c = createCanvas(20, 20);
		const t = performance.now();
		drawLine(c, 0, 0, 1e8, 0, rgba(255, 255, 255));
		drawLine(c, 0, 0, 1e12, 1e12, rgba(255, 255, 255));
		drawLine(c, -1e9, 5, 1e9, 5, rgba(255, 255, 255));
		expect(performance.now() - t).toBeLessThan(250);
		expect(c.pixels.length).toBe(400);
	});
});

describe("palette indices above 255", () => {
	const palette: Array<[number, number, number]> = [];
	for (let i = 0; i < 300; i++) palette.push([i % 256, 0, 0]);

	test("every sink clamps the INDEX to 255 instead of wrapping or emitting #299", () => {
		const img: RasterImage = { width: 2, height: 1, palette, pixels: [0, 299] };
		const six = encodeSixel(img);
		expect(six).not.toContain("#299");
		expect(six).not.toContain(";2;100;0;0#299");
		// 256 colour definitions, indexed 0..255.
		const defs = new Set((six.match(/#\d+;2;\d+;\d+;\d+/g) ?? []).map((d) => Number(d.slice(1, d.indexOf(";")))));
		expect(defs.size).toBe(MAX_COLORS);
		expect(Math.max(...defs)).toBe(MAX_COLORS - 1);
		// Every register the band data selects is one that was actually defined —
		// the defect was an undefined #299 register.
		const band = six.slice(six.indexOf('"1;1;2;1')).replace(/#\d+;2;\d+;\d+;\d+/g, "");
		const used = (band.match(/#(\d+)/g) ?? []).map((r) => Number(r.slice(1)));
		expect(used.length).toBeGreaterThan(0);
		expect(Math.max(...used)).toBe(MAX_COLORS - 1); // clamped index 299 → 255
		for (const r of used) expect(defs.has(r)).toBe(true);

		// The PNG path must write the clamped index, not index & 0xff (43).
		const idat = pngChunks(itermPng(encodeIterm2(img))).find((c) => c.type === "IDAT")!;
		const raw = storedBlocks(idat.data)[0]!.data;
		expect(Array.from(raw)).toEqual([0, 0, 255]);
	});

	test("a negative or NaN index still resolves to palette entry 0", () => {
		const img: RasterImage = { width: 3, height: 1, palette, pixels: [-5, NaN, 0] };
		const raw = storedBlocks(pngChunks(itermPng(encodeIterm2(img))).find((c) => c.type === "IDAT")!.data)[0]!.data;
		expect(Array.from(raw)).toEqual([0, 0, 0, 0]);
	});
});

describe("quantisation guarantees", () => {
	test("quantizeColor has at most 256 distinct outputs over a wide sweep", () => {
		const seen = new Set<number>();
		for (let r = 0; r < 256; r += 5) {
			for (let g = 0; g < 256; g += 5) {
				for (let b = 0; b < 256; b += 5) seen.add(quantizeColor((0xff << 24) | (r << 16) | (g << 8) | b) & 0xffffff);
			}
		}
		expect(seen.size).toBeLessThanOrEqual(MAX_COLORS);
		// An exhaustive R x B sweep with the three extreme greens stays in budget too.
		const rb = new Set<number>();
		for (const g of [0, 128, 255]) {
			for (let r = 0; r < 256; r++) {
				for (let b = 0; b < 256; b++) {
					rb.add(quantizeColor((0xff << 24) | (r << 16) | (g << 8) | b) & 0xffffff);
				}
			}
		}
		expect(rb.size).toBeLessThanOrEqual(MAX_COLORS);
		// Alpha is never touched by the quantiser.
		expect(quantizeColor((0x40 << 24) | 0x19197f) >>> 24).toBe(0x40);
	});

	test("quantisation error is bounded (lossy, but within the documented 43.3 euclid)", () => {
		let maxEuclid = 0;
		let maxChannel = 0;
		for (let r = 0; r < 256; r += 3) {
			for (let g = 0; g < 256; g += 3) {
				for (let b = 0; b < 256; b += 3) {
					const q = quantizeColor((0xff << 24) | (r << 16) | (g << 8) | b);
					const qr = (q >>> 16) & 0xff;
					const qg = (q >>> 8) & 0xff;
					const qb = q & 0xff;
					maxEuclid = Math.max(maxEuclid, Math.hypot(r - qr, g - qg, b - qb));
					maxChannel = Math.max(maxChannel, Math.abs(r - qr), Math.abs(g - qg), Math.abs(b - qb));
				}
			}
		}
		expect(maxEuclid).toBeLessThanOrEqual(44);
		expect(maxChannel).toBeLessThanOrEqual(37);
		// The documented worst case is reproduced exactly.
		expect(quantizeColor(rgba(0x19, 0x19, 0x7f)) & 0xffffff).toBe(0x000066);
		expect(quantizeColor(rgba(0x19, 0x4b, 0x4d)) & 0xffffff).toBe(0x3e3e3e);
	});
});
