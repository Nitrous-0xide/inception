//! Agent family tree construction and rendering. Mirrors src/tree.ts at v0.1.20.

use std::collections::{HashMap, HashSet};

use crate::format::{one_line, truncate_plain};
use crate::types::{AgentDef, AgentStatus};

pub struct TreeNode<'a> {
    pub agent: &'a AgentDef,
    pub children: Vec<TreeNode<'a>>,
}

#[derive(Clone, Debug)]
pub struct TreeRow {
    pub agent_id: String,
    pub depth: usize,
    pub layer: i64,
    pub name: String,
    pub status: AgentStatus,
    pub prefix: String,
    pub content: String,
    pub line: String,
    pub talking: bool,
}

#[derive(Clone, Debug, Default)]
pub struct TreeRenderOptions {
    pub talking_peers: HashMap<String, Vec<String>>,
    pub show_task: bool,
    pub show_id: bool,
    pub max_task: Option<i64>,
    pub tick: Option<i64>,
    pub show_status: Option<bool>,
}

const SPINNER: [&str; 4] = ["◐", "◓", "◑", "◒"];

pub fn status_glyph(status: AgentStatus, tick: Option<i64>) -> String {
    if status == AgentStatus::Running {
        if let Some(t) = tick {
            let idx = ((t % 4) + 4) % 4;
            return SPINNER[idx as usize].to_string();
        }
    }
    match status {
        AgentStatus::Running => "◉".to_string(),
        AgentStatus::Idle => "○".to_string(),
        AgentStatus::Queued => "◌".to_string(),
        AgentStatus::Error => "✕".to_string(),
        AgentStatus::Cancelled => "⊘".to_string(),
    }
}

pub fn status_label(status: AgentStatus) -> &'static str {
    match status {
        AgentStatus::Running => "running",
        AgentStatus::Idle => "idle",
        AgentStatus::Queued => "queued",
        AgentStatus::Error => "error",
        AgentStatus::Cancelled => "cancelled",
    }
}

pub fn build_tree<'a>(agents: &'a [AgentDef], root_agent_id: &str) -> Option<TreeNode<'a>> {
    let mut by_id: HashMap<&str, &AgentDef> = HashMap::with_capacity(agents.len());
    for a in agents {
        by_id.insert(a.id.as_str(), a);
    }
    let root = *by_id.get(root_agent_id)?;

    let mut children_of: HashMap<&str, Vec<&AgentDef>> = HashMap::new();
    for a in agents {
        if let Some(pid) = a.parent_id.as_deref() {
            if !by_id.contains_key(pid) {
                continue;
            }
            children_of.entry(pid).or_default().push(a);
        }
    }
    for list in children_of.values_mut() {
        list.sort_by(|a, b| a.created_at.cmp(&b.created_at).then_with(|| a.id.cmp(&b.id)));
    }

    fn build<'a>(
        agent: &'a AgentDef,
        children_of: &HashMap<&str, Vec<&'a AgentDef>>,
        seen: &mut HashSet<&'a str>,
    ) -> TreeNode<'a> {
        seen.insert(agent.id.as_str());
        let mut kids: Vec<TreeNode<'a>> = Vec::new();
        if let Some(list) = children_of.get(agent.id.as_str()) {
            for c in list.iter().copied() {
                if !seen.contains(c.id.as_str()) {
                    kids.push(build(c, children_of, seen));
                }
            }
        }
        TreeNode {
            agent,
            children: kids,
        }
    }
    let mut seen = HashSet::new();
    Some(build(root, &children_of, &mut seen))
}

/// Return all ancestors of an agent, nearest parent first. Cycle-safe.
pub fn get_ancestors<'a>(agents: &'a [AgentDef], agent_id: &str) -> Vec<&'a AgentDef> {
    let by_id: HashMap<&str, &AgentDef> = agents.iter().map(|a| (a.id.as_str(), a)).collect();
    let mut out = Vec::new();
    let mut seen: HashSet<&str> = HashSet::new();
    seen.insert(agent_id);
    let mut cur = by_id.get(agent_id).copied();
    while let Some(c) = cur {
        let pid = match c.parent_id.as_deref() {
            Some(p) if !p.is_empty() => p,
            _ => break,
        };
        if seen.contains(pid) {
            break;
        }
        seen.insert(pid);
        match by_id.get(pid) {
            Some(parent) => {
                out.push(*parent);
                cur = Some(*parent);
            }
            None => break,
        }
    }
    out
}

/// Return all descendants of an agent (excluding itself), depth-first in stack pop order.
pub fn get_descendants<'a>(agents: &'a [AgentDef], agent_id: &str) -> Vec<&'a AgentDef> {
    let mut children_of: HashMap<&str, Vec<&AgentDef>> = HashMap::new();
    for a in agents {
        if let Some(pid) = a.parent_id.as_deref() {
            if !pid.is_empty() {
                children_of.entry(pid).or_default().push(a);
            }
        }
    }
    let mut out = Vec::new();
    let mut seen: HashSet<&str> = HashSet::new();
    seen.insert(agent_id);
    let mut stack: Vec<&AgentDef> = children_of
        .get(agent_id)
        .cloned()
        .unwrap_or_default();
    while let Some(a) = stack.pop() {
        if !seen.insert(a.id.as_str()) {
            continue;
        }
        out.push(a);
        if let Some(kids) = children_of.get(a.id.as_str()) {
            stack.extend(kids.iter().copied());
        }
    }
    out
}

pub fn is_descendant(agents: &[AgentDef], candidate_id: &str, ancestor_id: &str) -> bool {
    if candidate_id == ancestor_id {
        return false;
    }
    let by_id: HashMap<&str, &AgentDef> = agents.iter().map(|a| (a.id.as_str(), a)).collect();
    let mut seen: HashSet<&str> = HashSet::new();
    let mut cur = by_id.get(candidate_id).copied();
    while let Some(c) = cur {
        match c.parent_id.as_deref() {
            Some(pid) if !pid.is_empty() => {
                if pid == ancestor_id {
                    return true;
                }
                if !seen.insert(pid) {
                    return false;
                }
                cur = by_id.get(pid).copied();
            }
            _ => return false,
        }
    }
    false
}

/// Find the layer-1 ancestor of an agent (or the agent itself if it is layer 1).
pub fn find_layer1_ancestor<'a>(agents: &'a [AgentDef], agent_id: &str) -> Option<&'a AgentDef> {
    let by_id: HashMap<&str, &AgentDef> = agents.iter().map(|a| (a.id.as_str(), a)).collect();
    let mut cur = by_id.get(agent_id).copied();
    let mut seen: HashSet<&str> = HashSet::new();
    while let Some(c) = cur {
        if c.layer == 1 {
            return Some(c);
        }
        let pid = match c.parent_id.as_deref() {
            Some(p) if !p.is_empty() => p,
            _ => return None,
        };
        if seen.contains(c.id.as_str()) {
            return None;
        }
        seen.insert(c.id.as_str());
        cur = by_id.get(pid).copied();
    }
    None
}

pub fn render_tree_rows(
    agents: &[AgentDef],
    root_agent_id: &str,
    opts: &TreeRenderOptions,
) -> Vec<TreeRow> {
    let root = match build_tree(agents, root_agent_id) {
        Some(r) => r,
        None => return Vec::new(),
    };
    let show_task = opts.show_task;
    let show_id = opts.show_id;
    let show_status = opts.show_status.unwrap_or(true);
    let max_task = opts.max_task.unwrap_or(32);

    fn walk(
        node: &TreeNode,
        prefix: &str,
        branch: &str,
        depth: usize,
        opts: &TreeRenderOptions,
        out: &mut Vec<TreeRow>,
    ) {
        let show_task = opts.show_task;
        let show_id = opts.show_id;
        let show_status = opts.show_status.unwrap_or(true);
        let max_task = opts.max_task.unwrap_or(32);
        let a = node.agent;
        let peers: &[String] = opts
            .talking_peers
            .get(&a.id)
            .map(|v| v.as_slice())
            .unwrap_or(&[]);
        let talking = !peers.is_empty();
        let mut content = format!("[L{}] {}", a.layer, a.name);
        if show_id {
            content.push_str(&format!(" ({})", a.id));
        }
        if show_status {
            content.push_str(&format!(
                "  {} {}",
                status_glyph(a.status, opts.tick),
                status_label(a.status)
            ));
        }
        if !peers.is_empty() {
            content.push_str(&format!("  ⇄ {}", peers.join(", ")));
        }
        if show_task && !a.task.is_empty() {
            let snippet = one_line(&a.task, max_task, "…");
            if !snippet.is_empty() {
                content.push_str(&format!("  — {}", snippet));
            }
        }
        let row_prefix = format!("{}{}", prefix, branch);
        out.push(TreeRow {
            agent_id: a.id.clone(),
            depth,
            layer: a.layer,
            name: a.name.clone(),
            status: a.status,
            prefix: row_prefix.clone(),
            content: content.clone(),
            line: format!("{}{}", row_prefix, content),
            talking,
        });
        let child_prefix = format!(
            "{}{}",
            prefix,
            if depth == 0 {
                ""
            } else if branch == "└─ " {
                "   "
            } else {
                "│  "
            }
        );
        let n = node.children.len();
        for (idx, child) in node.children.iter().enumerate() {
            let is_last = idx == n - 1;
            walk(
                child,
                &child_prefix,
                if is_last { "└─ " } else { "├─ " },
                depth + 1,
                opts,
                out,
            );
        }
    }
    let mut rows = Vec::new();
    walk(&root, "", "", 0, opts, &mut rows);
    rows
}

#[allow(clippy::too_many_arguments)]
pub fn tree_text(
    agents: &[AgentDef],
    root_agent_id: &str,
    show_task: Option<bool>,
    show_id: Option<bool>,
    max_task: Option<i64>,
    tick: Option<i64>,
    talking_peers: Option<HashMap<String, Vec<String>>>,
) -> String {
    let opts = TreeRenderOptions {
        talking_peers: talking_peers.unwrap_or_default(),
        show_task: show_task.unwrap_or(false),
        show_id: show_id.unwrap_or(false),
        max_task,
        tick,
        show_status: Some(true),
    };
    render_tree_rows(agents, root_agent_id, &opts)
        .iter()
        .map(|r| r.line.clone())
        .collect::<Vec<_>>()
        .join("\n")
}

pub fn summarize_agents(agents: &[AgentDef], root_agent_id: &str) -> String {
    if build_tree(agents, root_agent_id).is_none() {
        return "(no agents)".to_string();
    }
    let mut counts: Vec<(AgentStatus, usize)> = Vec::new();
    for a in agents {
        if let Some(c) = counts.iter_mut().find(|(s, _)| *s == a.status) {
            c.1 += 1;
        } else {
            counts.push((a.status, 1));
        }
    }
    let parts: Vec<String> = counts
        .iter()
        .map(|(s, n)| format!("{} {}", n, status_label(*s)))
        .collect();
    format!("{} agents ({})", agents.len(), parts.join(", "))
}

pub fn truncate_plain_export(s: &str, width: i64, ellipsis: &str) -> String {
    truncate_plain(s, width, ellipsis)
}
