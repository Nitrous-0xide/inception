#!/usr/bin/env bun
// INCEPTION cross-platform launcher (Linux, macOS, Windows).
// Resolves the CLI source relative to this file and hands control to Bun.
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const cli = resolve(here, "..", "src", "cli.ts");

await import(cli);
