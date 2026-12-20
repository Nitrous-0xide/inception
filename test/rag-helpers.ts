/**
 * Shared test doubles for test/rag.test.ts.
 *
 * Not a test file itself (no `test()` calls) — bun only treats it as a module
 * imported by rag.test.ts.
 */
import { execRecall } from "../src/tools";

/**
 * The BASE tool names, in the order `baseToolDefs(layer)` emits them, minus
 * the layer-0-only entries (create_skill / create_tool / read_agent_md /
 * update_agent_md) — i.e. exactly `baseToolDefs(1)`.
 *
 * Mirrors the canonical list pinned in test/tools.test.ts (`baseNames`).
 * `recall` is the RAG tool added in v0.1.12 and sits last in the base set.
 */
export const BASE_TOOLS_NAMES_FOR_TEST = [
	"read",
	"write",
	"shell",
	"web_search",
	"spawn_agent",
	"list_agents",
	"send_message",
	"escalate_to_to",
	"wait_for_agents",
	"cancel_agent",
	"recall",
];

/**
 * Re-export of `execRecall` from src/tools.ts, bound to the rag index the
 * caller has already populated (it reads the session index off disk).
 */
export { execRecall };
