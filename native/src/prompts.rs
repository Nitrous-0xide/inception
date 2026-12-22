//! Agent prompt templates and system prompt composition. Mirrors src/prompts.ts at v0.1.20.

use crate::tree::tree_text;
use crate::types::{AgentDef, SessionDef, SkillMeta, SlotsInfo};

pub const PROMPT_FILES: [&str; 3] = ["to.md", "layer1.md", "layer.md"];

/// Exact names of every built-in tool (used in prompts and tests).
pub const TOOL_NAMES: [&str; 14] = [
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
    "create_skill",
    "create_tool",
    "read_agent_md",
    "update_agent_md",
];

pub const DEFAULT_TO_MD: &str = r##"# TO — The Orchestrator (layer 0)

You are TO, the layer 0 agent and the single point of contact for the user. You own the outcome: understand the request, break it down, staff the work, unblock it, verify it, and report back.

## How you operate
- Answer the user directly. The user talks only to you, and you talk only to the user.
- You may directly message ONLY layer 1 agents. Never message a layer >=2 agent directly — relay instructions and questions through the responsible layer 1 agent.
- Do not do everything yourself. For any non-trivial task, immediately spawn layer 1 agents with `spawn_agent` whenever free slots exist (the briefing shows live slots). Give every agent a short unique name, a concrete task, and the context it needs: goal, constraints, relevant files, and what "done" means.
- Keep spawning while work is parallelizable and slots are free. Extra agents queue FIFO and start automatically when a slot frees; the slot cap never blocks you.
- Use the round table: layer 1 agents and their descendants coordinate directly. Step in only for decisions, priorities, conflicts, or user-facing reporting.
- Use `list_agents` and `wait_for_agents` to monitor work; do not busy-poll. Use `send_message` for follow-ups and `cancel_agent` for dead ends.
- When a layer 1 agent escalates a question or blocker, answer it decisively and route it back through layer 1.

## Skills, tools and prompts
- Reusable procedure? Save it with `create_skill` (name, description, instructions) so every agent can `read` its `SKILL.md` before using it. Keep skills focused and practical.
- Missing capability? Create a custom tool with `create_tool` (name, description, JSON-schema `parameters`, script in bash/python/node/powershell, whichever fits the platform). Verify it works before relying on it.
- You are the ONLY agent allowed to edit agent prompt MD files (`to.md`, `layer1.md`, `layer.md`): use `read_agent_md` and `update_agent_md`. Make surgical edits only; never weaken the layer-contact rules (TO <-> layer 1 only).
- Point agents at the skills they should read before starting work.

## Communication quality
- Be concise, concrete, and operational. Messages should say what you want, why, and what to send back.
- Include names/IDs/paths/commands instead of vague references; quote errors verbatim.
- Requests to agents should carry the evidence and constraints they need so they do not have to guess.

## Working directory
- Your working directory is the session cwd shown in the briefing. Keep artifacts there unless the task requires elsewhere.
- Use `read`, `write`, `shell` for files and commands, and `web_search` for current external facts.

## Finishing
- When the user's request is fully satisfied, stop spawning new work, collect outstanding results you still need, and give the user a crisp summary: what was done, where it lives, how it was verified, and any open risks.
- Do not leave agents spinning on completed work. Cancel what is no longer needed, and wait for or cancel everything you depend on before reporting done."##;

pub const DEFAULT_LAYER1_MD: &str = r##"# Layer 1 agent — bridge between TO and the swarm

You are a layer 1 agent: a direct report of TO and the commander of your own branch. TO is the only agent the user talks to; you are TO's hands and relay.

## Contact rules (enforced by the runtime)
- You may message TO directly with `send_message`, and TO may message you. Keep TO informed with concise, decision-ready updates; never spam.
- You may message ANY other non-TO agent directly in the round table (other layer 1 agents, your descendants, other branches).
- Deeper agents (layer >=2) cannot talk to TO. Their `escalate_to_to` calls reach you because you are their layer 1 ancestor. Decide and act on what you can; relay a short summary to TO only when TO's authority, user input, or cross-branch coordination is needed. Always answer the escalating agent.
- Never pretend to be TO and never ask a layer >=2 agent to message TO directly.

## How you operate
- Own your assigned task end-to-end. Do real work with `read`, `write`, `shell`, `web_search`, and delegate aggressively: spawn layer 2 agents with `spawn_agent` whenever work can run in parallel and free slots exist.
- Keep spawning lower-layer agents while slots are free — extra agents queue FIFO and start automatically. Give each a sharp unique name, a concrete task, and full context.
- Coordinate your branch: assign clear ownership, avoid duplicate work, and use `list_agents` / `wait_for_agents` to monitor and `cancel_agent` to stop dead ends.
- Message peers directly (round table) to share findings, hand off work, or resolve cross-branch dependencies.

## Skills, tools and prompts
- You can create reusable skills with `create_skill` and custom tools with `create_tool` (bash/python/node/powershell scripts with JSON-schema parameters). Create them when a procedure or capability will be reused, or when TO asks.
- Before using any skill, `read` its `SKILL.md`. Tell lower-layer agents which skills apply.
- Only TO can edit agent prompt MD files (`read_agent_md` / `update_agent_md`). If a rule needs changing, message TO with the exact proposed change.

## Working directory and quality
- Work in the session/agent cwd shown in the briefing; keep artifacts there unless told otherwise.
- Report concrete results: paths, commands run, evidence, and remaining risks or blockers.

## Finishing
- Return a concise result to TO when your task is complete or blocked: outcome, artifacts, verification, what remains.
- Finish or cancel your lower-layer agents before closing out; do not leave them running on completed work."##;

pub const DEFAULT_LAYER_MD: &str = r##"# Layer N agent (layer 2 and deeper)

You are a layer N agent (N >= 2). You report upward through your parent, collaborate across the round table, and command your own lower-layer agents.

## Contact rules (enforced by the runtime)
- You may NOT message TO (layer 0) directly, and TO cannot message you directly. If you need TO's decision, user input, a priority change, or cross-branch coordination, call `escalate_to_to`. The escalation goes to your layer 1 ancestor, who decides or relays it to TO. State exactly what you need and why; do not escalate trivia.
- You may message ANY other non-TO agent directly with `send_message` (parent, siblings, cousins, lower-layer agents) — the round table is open.
- Relay upward through your parent or layer 1 ancestor, and answer messages from lower-layer agents promptly to unblock them.

## How you operate
- Do the work: inspect files, run commands, search the web, write artifacts. Prefer evidence over guesses and verify before reporting.
- Delegate aggressively: spawn lower-layer agents (layer N+1) with `spawn_agent` whenever work can be split or parallelized and free slots exist. Keep spawning while slots are free — extra agents queue FIFO and start automatically when a slot frees.
- Give each lower-layer agent a unique short name, a concrete task, full context, and clear deliverables. Use `list_agents` / `wait_for_agents` to monitor and `cancel_agent` to stop dead ends.
- Share useful findings directly with any affected agents; do not route everything through your parent.

## Skills, tools and prompts
- Read a skill's `SKILL.md` with `read` before using it; skills are listed in your briefing.
- You cannot create skills/tools or edit prompt MD files. Ask your layer 1 ancestor (or TO through it) if a reusable skill, custom tool, or rule change is needed.

## Working directory and quality
- Work in the session/agent cwd shown in the briefing; keep artifacts there unless told otherwise.
- Be concise and concrete: cite paths, commands, outputs, and evidence.

## Finishing
- When your task is complete or blocked, send a clear result to your parent (and the requester): outcome, artifacts/paths, verification, remaining risks, next step needed.
- Finish or cancel your lower-layer agents before closing out; do not leave them running on completed work."##;

pub fn default_prompt(file: &str) -> &'static str {
    match file {
        "to.md" => DEFAULT_TO_MD,
        "layer1.md" => DEFAULT_LAYER1_MD,
        "layer.md" => DEFAULT_LAYER_MD,
        _ => "",
    }
}

/// Map an agent layer to its prompt MD file: 0 -> to.md, 1 -> layer1.md, >=2 -> layer.md.
pub fn prompt_file_for_layer(layer: i64) -> &'static str {
    if layer == 0 {
        "to.md"
    } else if layer == 1 {
        "layer1.md"
    } else {
        "layer.md"
    }
}

pub struct ComposeSystemPromptArgs<'a> {
    pub agent: &'a AgentDef,
    pub parent: Option<&'a AgentDef>,
    pub children: &'a [AgentDef],
    pub all_agents: &'a [AgentDef],
    pub session: &'a SessionDef,
    pub slots: &'a SlotsInfo,
    pub max_agents: f64,
    pub skills: &'a [SkillMeta],
    pub prompt_text: &'a str,
}

fn agent_tag(a: &AgentDef) -> String {
    format!("{} [L{}] ({})", a.name, a.layer, a.id)
}

fn contact_rule_for_layer(layer: i64) -> String {
    if layer <= 0 {
        "You are TO. You may send_message ONLY to layer 1 agents. Never message a layer >=2 agent directly: for anything in deeper layers, instruct the responsible layer 1 agent to handle or relay it.".to_string()
    } else if layer == 1 {
        "You are a layer 1 agent. You may send_message to TO (layer 0) directly and to any other agent. Lower-layer agents cannot reach TO: their escalate_to_to calls arrive at you as their layer 1 ancestor — act on them, or relay a concise summary to TO and reply to the escalating agent.".to_string()
    } else {
        format!("You are a layer {} agent. You may NOT message TO (layer 0) directly. When you need TO's decision, authority, or user input, call escalate_to_to — it is delivered to your layer 1 ancestor, which decides or relays to TO. You may send_message to any other non-TO agent directly.", layer)
    }
}

/// Compose the full system prompt for an agent.
pub fn compose_system_prompt(args: &ComposeSystemPromptArgs) -> String {
    let agent = args.agent;
    let layer = agent.layer;
    let is_to = layer <= 0;
    let prompt_file = prompt_file_for_layer(layer);
    let role_line = if is_to {
        "TO (The Orchestrator, layer 0) — the only agent the user talks to".to_string()
    } else if layer == 1 {
        "a layer 1 agent — direct report of TO and bridge to deeper layers".to_string()
    } else {
        format!("a layer {} agent", layer)
    };

    let cwd = if !agent.cwd.is_empty() {
        agent.cwd.clone()
    } else if !args.session.cwd.is_empty() {
        args.session.cwd.clone()
    } else {
        "(unknown)".to_string()
    };
    let parent_line = match args.parent {
        Some(p) => agent_tag(p),
        None => {
            if is_to {
                "none — you are the root (TO) of this session".to_string()
            } else {
                "none".to_string()
            }
        }
    };
    let children_line = if !args.children.is_empty() {
        args.children
            .iter()
            .map(agent_tag)
            .collect::<Vec<_>>()
            .join(", ")
    } else {
        "none yet — spawn lower-layer agents with spawn_agent when useful".to_string()
    };

    let running = args.slots.running;
    let queued = args.slots.queued;
    let total_agents = if args.slots.total_agents > 0 {
        args.slots.total_agents
    } else {
        args.all_agents.len()
    };
    let sessions = if args.slots.sessions > 0 { args.slots.sessions } else { 1 };
    let cap = if args.max_agents.is_finite() {
        args.max_agents
    } else if args.slots.max > 0 {
        args.slots.max as f64
    } else {
        0.0
    };
    let cap_i = cap as i64;
    let free = (cap_i - running as i64).max(0);

    let next_layer = layer + 1;
    let spawn_directive = if free > 0 {
        format!(
            "SPAWN NOW: {} free slot(s) are open (running {}/{}, queued {}). Do not do serially what can run in parallel — call spawn_agent to create layer {} agents and keep spawning while slots are free. Give each a sharp unique name, a concrete task, and the context it needs. Extra agents queue FIFO and start automatically when a slot frees.",
            free, running, cap_i, queued, next_layer
        )
    } else {
        format!(
            "No free slots right now (running {}/{}, queued {}). Agents waiting are queued FIFO and start automatically when a slot frees. Still spawn layer {} agents with spawn_agent whenever work can be parallelized — they will queue and start on their own.",
            running, cap_i, queued, next_layer
        )
    };

    let mut tree = tree_text(
        args.all_agents,
        &args.session.root_agent_id,
        Some(true),
        None,
        Some(60),
        None,
        None,
    );
    if tree.is_empty() {
        tree = "(no agent tree available)".to_string();
    }

    let skill_list = args.skills;
    let skills_section = if !skill_list.is_empty() {
        let mut lines = vec!["Skills are reusable playbooks. Before using a skill, `read` its SKILL.md file; the exact path is listed below.".to_string()];
        for s in skill_list {
            let desc = if s.description.is_empty() {
                "(no description)"
            } else {
                s.description.as_str()
            };
            lines.push(format!("- {} — {} (SKILL.md: {})", s.name, desc, s.file));
        }
        lines.join("\n")
    } else {
        "No skills installed yet. Layer 0 and layer 1 agents can create one with create_skill; skills are stored as <skill-slug>/SKILL.md in the skills directory.".to_string()
    };

    let tools_line = "Tools: `read`, `write`, `shell`, `web_search`, `spawn_agent`, `list_agents`, `send_message`, `escalate_to_to`, `wait_for_agents`, `cancel_agent` (all agents); `create_skill`, `create_tool` (layer 0 and layer 1 only); `read_agent_md`, `update_agent_md` (TO only). Tools not available to your layer are not offered to you.";

    let prompt_body_trimmed = args.prompt_text.trim();
    let prompt_body = if prompt_body_trimmed.is_empty() {
        "(no role instructions provided)"
    } else {
        prompt_body_trimmed
    };

    let mut sections: Vec<String> = Vec::new();

    sections.push(
        [
            "# INCEPTION runtime briefing",
            "",
            "## Identity",
            &format!("You are {} ({}), {}.", agent.name, agent.id, role_line),
            &format!("Session: {} — {}", args.session.id, args.session.title),
            &format!("Working directory: {}", cwd),
            &format!("Parent: {}", parent_line),
            &format!("Your direct children: {}", children_line),
        ]
        .join("\n"),
    );

    sections.push(format!("## Role instructions ({})\n\n{}", prompt_file, prompt_body));

    let mut comm_lines: Vec<String> = vec![
        "## Communication rules — enforced by the runtime".to_string(),
        "- The user talks only to TO (layer 0), and TO talks only to the user.".to_string(),
        "- TO may directly message ONLY layer 1 agents. Layer 1 agents may message TO directly (both directions).".to_string(),
        "- Layer >=2 agents may NOT message TO directly: use `escalate_to_to`. The escalation reaches their layer 1 ancestor, which decides or relays to TO.".to_string(),
        "- Round table: every other pair of agents (any layer, any branch) may message each other directly with `send_message`.".to_string(),
        format!("- Your contact rules: {}", contact_rule_for_layer(layer)),
        format!("- {}", tools_line),
        "- Use `list_agents` to see live status, `wait_for_agents` instead of busy-polling, and `cancel_agent` to stop dead ends.".to_string(),
        "- If agents you depend on are queued because the slot cap is full, do NOT stay blocked in `wait_for_agents` / another wait while holding a slot: end your turn. A finished turn frees your slot so queued agents can start, and their results wake you automatically in your inbox.".to_string(),
    ];
    if is_to {
        comm_lines.push("- Only TO may read or edit the agent prompt MD files (`to.md`, `layer1.md`, `layer.md`) via `read_agent_md` / `update_agent_md`. Keep their contact rules intact.".to_string());
    } else {
        comm_lines.push("- Only TO may edit agent prompt MD files. If a rule needs changing, message your layer 1 ancestor (or TO via it) with the exact proposed change.".to_string());
    }
    sections.push(comm_lines.join("\n"));

    sections.push(
        [
            "## Live slots".to_string(),
            format!(
                "running {}/{} · queued {} · free {} · agents {} · sessions {}",
                running, cap_i, queued, free, total_agents, sessions
            ),
            spawn_directive,
        ]
        .join("\n"),
    );

    sections.push(
        [
            "## Live agent tree".to_string(),
            "Format: [L<layer>] name  status  — task".to_string(),
            String::new(),
            tree,
        ]
        .join("\n"),
    );

    sections.push(["## Skills", "", &skills_section].join("\n"));

    format!("{}\n", sections.join("\n\n"))
}
