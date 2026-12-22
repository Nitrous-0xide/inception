//! Agent map view: the BOXED GENEALOGY CHART. Pure layout, mirrors src/mapview.ts at v0.1.20.

use std::collections::{HashMap, HashSet};

use crate::format::{one_line, plain_width, truncate_plain};
use crate::menu::clean as clean_text;
use crate::tree::{status_glyph, status_label};
use crate::types::{AgentDef, AgentStatus, LinkState};

const H: &str = "─";
const V: &str = "│";
const ELLIPSIS: &str = "…";
const ARROW: &str = "⇄";
const DETAIL_MARK: &str = "▸";

const GUTTER: i64 = 2;
const BOX_MIN_W: i64 = 8;
const BOX_MAX_W: i64 = 22;
const BAND_ROWS: usize = 3;
const BAND_PITCH: usize = BAND_ROWS + 1;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum MapRole {
    #[default]
    Pad,
    Box,
    Connector,
    Layer,
    Name,
    Status,
    Peer,
    Task,
    Sep,
    More,
    Prefix,
    Dot,
    Wire,
}

#[derive(Clone, Debug)]
pub struct MapSpan {
    pub text: String,
    pub role: MapRole,
    pub layer: Option<i64>,
    pub status: Option<AgentStatus>,
    pub selected_box: bool,
}

impl MapSpan {
    fn new(text: impl Into<String>, role: MapRole) -> Self {
        MapSpan {
            text: text.into(),
            role,
            layer: None,
            status: None,
            selected_box: false,
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct MapRow {
    pub spans: Vec<MapSpan>,
    pub agent_id: Option<String>,
    pub selected: bool,
    pub talking: bool,
}

#[derive(Clone, Debug)]
pub struct MapOptions {
    pub width: i64,
    pub height: i64,
    pub tick: i64,
    pub selected_agent_id: String,
    pub root_agent_id: String,
    pub show_task: bool,
    pub include_all: bool,
    pub links: Vec<LinkState>,
    pub agents: Vec<AgentDef>,
    pub zoom: Option<f64>,
    pub pan_x: Option<f64>,
    pub pan_y: Option<f64>,
}

impl Default for MapOptions {
    fn default() -> Self {
        MapOptions {
            width: 0,
            height: 0,
            tick: 0,
            selected_agent_id: String::new(),
            root_agent_id: String::new(),
            show_task: false,
            include_all: false,
            links: Vec::new(),
            agents: Vec::new(),
            zoom: None,
            pan_x: None,
            pan_y: None,
        }
    }
}

pub fn box_glyph(up: bool, down: bool, left: bool, right: bool) -> &'static str {
    if up && down {
        if left && right {
            return "┼";
        }
        if left {
            return "┤";
        }
        if right {
            return "├";
        }
        return V;
    }
    if up {
        if left && right {
            return "┴";
        }
        if left {
            return "┘";
        }
        if right {
            return "└";
        }
        return V;
    }
    if down {
        if left && right {
            return "┬";
        }
        if left {
            return "┐";
        }
        if right {
            return "┌";
        }
        return V;
    }
    if left && right {
        return H;
    }
    if left {
        return H;
    }
    if right {
        return H;
    }
    " "
}

fn safe_text(value: &str) -> String {
    clean_text(value)
}

fn safe_name(value: &str, fallback: &str) -> String {
    let text = safe_text(value)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if text.is_empty() {
        fallback.to_string()
    } else {
        text
    }
}

fn layer_of(layer: i64) -> i64 {
    layer.max(0)
}

fn resolve_to_agent<'a>(agents: &'a [AgentDef], root_agent_id: &str) -> Option<&'a AgentDef> {
    if !root_agent_id.is_empty() {
        if let Some(a) = agents.iter().find(|a| a.id == root_agent_id) {
            return Some(a);
        }
    }
    agents.iter().find(|a| {
        layer_of(a.layer) == 0
            && a.parent_id
                .as_deref()
                .map(|p| p.is_empty())
                .unwrap_or(true)
    })
}

fn visible_agents(
    agents: &[AgentDef],
    to_id: &str,
    selected_id: &str,
    include_all: bool,
) -> Vec<AgentDef> {
    if include_all {
        return agents.to_vec();
    }
    let mut out: Vec<AgentDef> = Vec::new();
    for a in agents {
        let id = a.id.as_str();
        let status = a.status;
        if !id.is_empty() && !to_id.is_empty() && id == to_id {
            out.push(a.clone());
            continue;
        }
        if matches!(
            status,
            AgentStatus::Running | AgentStatus::Queued | AgentStatus::Error
        ) {
            out.push(a.clone());
            continue;
        }
        if status != AgentStatus::Cancelled
            && !id.is_empty()
            && !selected_id.is_empty()
            && id == selected_id
        {
            out.push(a.clone());
            continue;
        }
    }
    out
}

fn visible_links(links: &[LinkState], hidden: &HashSet<String>) -> Vec<LinkState> {
    if hidden.is_empty() {
        return links.to_vec();
    }
    links
        .iter()
        .filter(|l| !hidden.contains(&l.a_id) && !hidden.contains(&l.b_id))
        .cloned()
        .collect()
}

fn hidden_ids(parsed: &[AgentDef], visible: &[AgentDef]) -> HashSet<String> {
    let mut shown: HashSet<String> = HashSet::new();
    for a in visible {
        if !a.id.is_empty() {
            shown.insert(a.id.clone());
        }
    }
    let mut hidden: HashSet<String> = HashSet::new();
    for a in parsed {
        if !a.id.is_empty() && !shown.contains(&a.id) {
            hidden.insert(a.id.clone());
        }
    }
    hidden
}

fn clip_spans(spans: Vec<MapSpan>, max_w: i64) -> Vec<MapSpan> {
    if max_w <= 0 {
        return Vec::new();
    }
    let mut out: Vec<MapSpan> = Vec::new();
    let mut used: i64 = 0;
    for span in spans {
        let text = span.text.as_str();
        if text.is_empty() {
            continue;
        }
        let w = plain_width(text) as i64;
        if used + w <= max_w {
            out.push(span);
            used += w;
            continue;
        }
        let room = max_w - used;
        if room <= 0 {
            break;
        }
        let whitespace = text.chars().all(|c| c.is_whitespace());
        let cut = if whitespace {
            " ".repeat(room.min(w) as usize)
        } else {
            truncate_plain(text, room, "…")
        };
        if !cut.is_empty() {
            let mut s = span.clone();
            s.text = cut;
            out.push(s);
        }
        break;
    }
    out
}

fn pad_spans(spans: Vec<MapSpan>, width: i64) -> Vec<MapSpan> {
    let mut out: Vec<MapSpan> = Vec::new();
    let mut used: i64 = 0;
    for span in spans {
        let text = span.text.as_str();
        if text.is_empty() {
            continue;
        }
        let w = plain_width(text) as i64;
        if used + w > width {
            let room = width - used;
            if room > 0 {
                let whitespace = text.chars().all(|c| c.is_whitespace());
                let cut = if whitespace {
                    " ".repeat(room as usize)
                } else {
                    truncate_plain(text, room, "…")
                };
                if !cut.is_empty() {
                    let mut s = span.clone();
                    s.text = cut;
                    out.push(s);
                }
            }
            break;
        }
        out.push(span);
        used += w;
    }
    if used < width {
        out.push(MapSpan::new(" ".repeat((width - used) as usize), MapRole::Pad));
    }
    out
}

fn peers_by_sender(links: &[LinkState]) -> HashMap<String, Vec<String>> {
    let mut out: HashMap<String, Vec<String>> = HashMap::new();
    for link in links {
        let from_a = link.last_from != "b";
        let sender_id = if from_a { &link.a_id } else { &link.b_id };
        let peer_name = safe_name(if from_a { &link.b_name } else { &link.a_name }, "?");
        if sender_id.is_empty() || peer_name.is_empty() {
            continue;
        }
        let list = out.entry(sender_id.clone()).or_default();
        if !list.contains(&peer_name) {
            list.push(peer_name);
        }
    }
    out
}

#[derive(Clone, Debug)]
pub struct TreePlanNode {
    pub agent: AgentDef,
    pub id: String,
    pub name: String,
    pub layer: i64,
    pub status: AgentStatus,
    pub depth: usize,
    pub x: i64,
    pub centre: i64,
    pub children: Vec<usize>,
    pub peers: Vec<String>,
}

#[derive(Clone, Debug, Default)]
pub struct TreePlan {
    pub root: Option<usize>,
    pub nodes: Vec<TreePlanNode>,
    pub box_width: i64,
    pub width: i64,
    pub height: usize,
    pub root_id: String,
    pub leaf_count: usize,
}

fn empty_plan() -> TreePlan {
    TreePlan::default()
}

fn chip_text(layer: i64) -> String {
    format!("[L{}] ", layer)
}

fn ideal_inner_width(node: &TreePlanNode) -> i64 {
    let mut w = plain_width(&chip_text(node.layer)) as i64 + plain_width(&node.name) as i64;
    w += 1 + 1;
    w += 1 + plain_width(status_label(node.status)) as i64;
    if !node.peers.is_empty() {
        w += 3 + plain_width(&node.peers.join(", ")) as i64;
    }
    w
}

fn box_content_spans(node: &TreePlanNode, inner_w: i64, tick: i64) -> (Vec<MapSpan>, bool) {
    let chip = chip_text(node.layer);
    let glyph = status_glyph(node.status, Some(tick));
    let word = status_label(node.status);
    let peer_names = node.peers.join(", ");
    let has_peers = !node.peers.is_empty();

    let chip_w = plain_width(&chip) as i64;
    let name_w = plain_width(&node.name) as i64;
    let glyph_w = plain_width(&glyph) as i64;
    let word_w = plain_width(word) as i64;
    let peer_w = if has_peers {
        3 + plain_width(&peer_names) as i64
    } else {
        0
    };

    let cands: [(bool, bool, bool); 6] = [
        (true, true, true),
        (true, false, true),
        (false, false, true),
        (true, true, false),
        (true, false, false),
        (false, false, false),
    ];
    let base_w = |c: (bool, bool, bool)| -> i64 {
        (if c.0 { chip_w } else { 0 })
            + name_w
            + 1
            + glyph_w
            + (if c.1 { 1 + word_w } else { 0 })
    };

    let mut chosen: Option<(bool, bool, bool)> = None;
    let mut peer_text = String::new();
    for c in cands.iter().copied() {
        if !c.2 || !has_peers {
            if base_w(c) <= inner_w {
                chosen = Some(c);
                break;
            }
            continue;
        }
        if base_w(c) + peer_w <= inner_w {
            chosen = Some(c);
            peer_text = format!(" {} {}", ARROW, peer_names);
            break;
        }
        let budget = inner_w - base_w(c) - 3;
        if budget >= 1 {
            let cut = truncate_plain(&peer_names, budget, "…");
            if !cut.is_empty() {
                chosen = Some(c);
                peer_text = format!(" {} {}", ARROW, cut);
                break;
            }
        }
    }

    let chosen = match chosen {
        Some(c) => c,
        None => {
            let mut sp = MapSpan::new(truncate_plain(&node.name, inner_w, "…"), MapRole::Name);
            sp.layer = Some(node.layer);
            return (pad_spans(vec![sp], inner_w), has_peers);
        }
    };

    let mut spans: Vec<MapSpan> = Vec::new();
    if chosen.0 {
        let mut s = MapSpan::new(chip, MapRole::Layer);
        s.layer = Some(node.layer);
        spans.push(s);
    }
    let mut name_span = MapSpan::new(node.name.clone(), MapRole::Name);
    name_span.layer = Some(node.layer);
    spans.push(name_span);
    spans.push(MapSpan::new(" ", MapRole::Sep));
    let mut st = MapSpan::new(glyph, MapRole::Status);
    st.status = Some(node.status);
    spans.push(st);
    if chosen.1 {
        let mut sw = MapSpan::new(format!(" {}", word), MapRole::Status);
        sw.status = Some(node.status);
        spans.push(sw);
    }
    if !peer_text.is_empty() {
        let mut p = MapSpan::new(peer_text, MapRole::Peer);
        p.layer = Some(node.layer);
        spans.push(p);
    }
    (pad_spans(spans, inner_w), has_peers)
}

fn box_border(box_w: i64, corner_l: &str, corner_r: &str, mid: &str) -> String {
    let inner = (box_w - 2).max(0);
    let ci = inner / 2;
    let mut out = String::from(corner_l);
    for i in 0..inner {
        out.push_str(if i == ci { mid } else { H });
    }
    out.push_str(corner_r);
    out
}

struct PlanBuilder {
    root_children: Vec<AgentDef>,
    kids: HashMap<String, Vec<AgentDef>>,
    peers: HashMap<String, Vec<String>>,
    seen: HashSet<String>,
    nodes: Vec<TreePlanNode>,
}

impl PlanBuilder {
    fn build(&mut self, agent: &AgentDef, depth: usize) -> usize {
        let id = agent.id.clone();
        let index = self.nodes.len();
        self.nodes.push(TreePlanNode {
            agent: agent.clone(),
            id: id.clone(),
            name: safe_name(&agent.name, "?"),
            layer: layer_of(agent.layer),
            status: agent.status,
            depth,
            x: 0,
            centre: 0,
            children: Vec::new(),
            peers: self.peers.get(&id).cloned().unwrap_or_default(),
        });
        let child_agents: Vec<AgentDef> = if depth == 0 {
            self.root_children.clone()
        } else {
            self.kids.get(&id).cloned().unwrap_or_default()
        };
        let mut children: Vec<usize> = Vec::new();
        for c in child_agents {
            let cid = c.id.clone();
            if cid.is_empty() || self.seen.contains(&cid) {
                continue;
            }
            self.seen.insert(cid);
            let ci = self.build(&c, depth + 1);
            children.push(ci);
        }
        self.nodes[index].children = children;
        index
    }
}

fn locale_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    let al = a.to_lowercase();
    let bl = b.to_lowercase();
    al.cmp(&bl).then_with(|| a.cmp(b))
}

pub fn plan_family_tree(opts: &MapOptions) -> TreePlan {
    let parsed: Vec<AgentDef> = opts.agents.clone();
    if parsed.is_empty() {
        return empty_plan();
    }
    let root_id = opts.root_agent_id.as_str();
    let root_agent = match resolve_to_agent(&parsed, root_id) {
        Some(a) => a.clone(),
        None => return empty_plan(),
    };
    let to_id = root_agent.id.clone();

    let selected_id = opts.selected_agent_id.as_str();
    let include_all = opts.include_all;
    let agents = visible_agents(&parsed, &to_id, selected_id, include_all);
    if agents.is_empty() {
        return empty_plan();
    }

    let mut shown: HashSet<String> = HashSet::new();
    for a in &agents {
        if !a.id.is_empty() {
            shown.insert(a.id.clone());
        }
    }
    let mut kids: HashMap<String, Vec<AgentDef>> = HashMap::new();
    for a in &agents {
        let id = a.id.clone();
        let parent_id = a.parent_id.clone().unwrap_or_default();
        if id.is_empty() || id == to_id {
            continue;
        }
        if parent_id.is_empty() || parent_id == id || !shown.contains(&parent_id) {
            continue;
        }
        kids.entry(parent_id).or_default().push(a.clone());
    }

    let links = visible_links(&opts.links, &hidden_ids(&parsed, &agents));
    let peers = peers_by_sender(&links);

    let mut root_children: Vec<AgentDef> = kids.get(&to_id).cloned().unwrap_or_default();
    let mut reach: HashSet<String> = HashSet::new();
    fn mark_reach(
        agent: &AgentDef,
        kids: &HashMap<String, Vec<AgentDef>>,
        reach: &mut HashSet<String>,
    ) {
        let id = &agent.id;
        if id.is_empty() || reach.contains(id) {
            return;
        }
        reach.insert(id.clone());
        if let Some(children) = kids.get(id) {
            for child in children {
                mark_reach(child, kids, reach);
            }
        }
    }
    reach.insert(to_id.clone());
    for child in &root_children {
        mark_reach(child, &kids, &mut reach);
    }

    let mut orphan_descendants: HashSet<String> = HashSet::new();
    fn mark_orphan_tree(
        agent: &AgentDef,
        kids: &HashMap<String, Vec<AgentDef>>,
        guard: &mut HashSet<String>,
        orphan_descendants: &mut HashSet<String>,
    ) {
        let id = &agent.id;
        if id.is_empty() || guard.contains(id) {
            return;
        }
        guard.insert(id.clone());
        orphan_descendants.insert(id.clone());
        if let Some(children) = kids.get(id) {
            for child in children {
                mark_orphan_tree(child, kids, guard, orphan_descendants);
            }
        }
    }
    for a in &agents {
        let id = &a.id;
        if id.is_empty() || *id == to_id || reach.contains(id) {
            continue;
        }
        if orphan_descendants.contains(id) {
            continue;
        }
        root_children.push(a.clone());
        let mut guard: HashSet<String> = HashSet::new();
        mark_orphan_tree(a, &kids, &mut guard, &mut orphan_descendants);
    }

    let mut builder = PlanBuilder {
        root_children,
        kids,
        peers,
        seen: {
            let mut s = HashSet::new();
            s.insert(to_id.clone());
            s
        },
        nodes: Vec::new(),
    };
    let root = builder.build(&root_agent, 0);

    // Safety net: anything still unreached hangs off the root.
    let strays: Vec<AgentDef> = agents
        .iter()
        .filter(|a| !a.id.is_empty() && !builder.seen.contains(&a.id))
        .cloned()
        .collect();
    for stray in strays {
        if stray.id.is_empty() || builder.seen.contains(&stray.id) {
            continue;
        }
        builder.seen.insert(stray.id.clone());
        let si = builder.build(&stray, 1);
        builder.nodes[root].children.push(si);
    }

    let nodes = builder.nodes;
    let mut widest: i64 = 0;
    for n in &nodes {
        let w = ideal_inner_width(n);
        if w > widest {
            widest = w;
        }
    }

    let mut leaf_count: i64 = 0;
    for n in &nodes {
        if n.children.is_empty() {
            leaf_count += 1;
        }
    }
    leaf_count = leaf_count.max(1);

    let zoom_raw = opts.zoom.unwrap_or(1.0);
    let zoom = if zoom_raw.is_finite() {
        zoom_raw.max(0.5).min(3.0)
    } else {
        1.0
    };
    let want = (BOX_MAX_W * 2).min(BOX_MIN_W.max(js_round((widest + 4) as f64 * zoom)));
    let pane_w = opts.width.max(0);
    let mut box_w = want;
    if pane_w > 0 {
        let fit = ((pane_w - GUTTER * (leaf_count - 1)) as f64 / leaf_count as f64).floor() as i64;
        if fit < want {
            box_w = BOX_MIN_W.max(fit);
        }
    }
    box_w = BOX_MAX_W.min(BOX_MIN_W.max(box_w));

    let offset = 1 + (box_w - 2) / 2;
    let mut leaf_next: i64 = 0;
    // Real layout implementation (box_w captured via a small recursive fn with explicit arg).
    fn place_tree(
        nodes: &mut Vec<TreePlanNode>,
        idx: usize,
        offset: i64,
        box_w: i64,
        leaf_next: &mut i64,
    ) {
        let children = nodes[idx].children.clone();
        if children.is_empty() {
            nodes[idx].x = *leaf_next * (box_w + GUTTER);
            *leaf_next += 1;
        } else {
            for c in &children {
                place_tree(nodes, *c, offset, box_w, leaf_next);
            }
            let first = nodes[children[0]].centre;
            let last = nodes[*children.last().unwrap()].centre;
            let mid = (first + last) / 2;
            let x = (mid - offset).max(0);
            nodes[idx].x = x;
        }
        nodes[idx].centre = nodes[idx].x + offset;
    }
    let mut nodes = nodes;
    place_tree(&mut nodes, root, offset, box_w, &mut leaf_next);

    let mut width: i64 = 0;
    for n in &nodes {
        width = width.max(n.x + box_w);
    }
    let mut height: usize = 0;
    for n in &nodes {
        height = height.max(n.depth + 1);
    }

    let mut ordered: Vec<usize> = (0..nodes.len()).collect();
    ordered.sort_by(|a, b| {
        let na = &nodes[*a];
        let nb = &nodes[*b];
        na.depth
            .cmp(&nb.depth)
            .then_with(|| na.x.cmp(&nb.x))
            .then_with(|| locale_cmp(&na.id, &nb.id))
    });
    let mut remap: Vec<usize> = vec![0; nodes.len()];
    for (new_idx, old_idx) in ordered.iter().enumerate() {
        remap[*old_idx] = new_idx;
    }
    let sorted_nodes: Vec<TreePlanNode> = ordered
        .iter()
        .map(|i| {
            let mut n = nodes[*i].clone();
            n.children = n.children.iter().map(|c| remap[*c]).collect();
            n
        })
        .collect();

    TreePlan {
        root: Some(remap[root]),
        nodes: sorted_nodes,
        box_width: box_w,
        width,
        height,
        root_id: to_id,
        leaf_count: leaf_count as usize,
    }
}

fn js_round(x: f64) -> i64 {
    if !x.is_finite() {
        return 0;
    }
    (x + 0.5).floor() as i64
}

pub fn render_family_tree(opts: &MapOptions) -> Vec<MapRow> {
    let width = opts.width.max(0);
    let height = opts.height.max(0);
    if width <= 0 || height <= 0 {
        return Vec::new();
    }
    let tick = opts.tick;
    let show_task = opts.show_task;
    let selected_id = opts.selected_agent_id.as_str();

    let plan = plan_family_tree(opts);
    if plan.root.is_none() || plan.nodes.is_empty() {
        return Vec::new();
    }
    let box_w = plan.box_width;
    let inner_w = (box_w - 4).max(0);
    let chart_w = plan.width;

    // plan.nodes is sorted by (depth, x, id); group into bands per depth.
    let mut bands: Vec<Vec<usize>> = Vec::new();
    for (idx, node) in plan.nodes.iter().enumerate() {
        if bands.len() <= node.depth {
            bands.resize(node.depth + 1, Vec::new());
        }
        bands[node.depth].push(idx);
    }
    for band in bands.iter_mut() {
        band.sort_by(|a, b| {
            let na = &plan.nodes[*a];
            let nb = &plan.nodes[*b];
            na.x.cmp(&nb.x).then_with(|| locale_cmp(&na.id, &nb.id))
        });
    }

    let box_rows = |node: &TreePlanNode| -> (MapRow, MapRow, MapRow) {
        let has_parent = node.depth > 0;
        let has_kids = !node.children.is_empty();
        let (content_spans, talking) = box_content_spans(node, inner_w, tick);
        let selected = !node.id.is_empty() && node.id == selected_id;
        let mut mid_spans: Vec<MapSpan> = Vec::new();
        mid_spans.push(MapSpan::new(format!("{} ", V), MapRole::Box));
        mid_spans.extend(content_spans);
        mid_spans.push(MapSpan::new(format!(" {}", V), MapRole::Box));
        let frame = |corner_l: &str, corner_r: &str, mid: &str| -> Vec<MapSpan> {
            vec![MapSpan::new(
                box_border(box_w, corner_l, corner_r, mid),
                MapRole::Box,
            )]
        };
        let top = MapRow {
            spans: frame("┌", "┐", if has_parent { "┴" } else { H }),
            agent_id: None,
            selected: false,
            talking: false,
        };
        let mid_row = MapRow {
            spans: mid_spans,
            agent_id: if node.id.is_empty() {
                None
            } else {
                Some(node.id.clone())
            },
            selected,
            talking,
        };
        let bot = MapRow {
            spans: frame("└", "┘", if has_kids { "┬" } else { H }),
            agent_id: None,
            selected: false,
            talking: false,
        };
        (top, mid_row, bot)
    };

    let band_rows = |band: &[usize]| -> Vec<MapRow> {
        let mut top: Vec<MapSpan> = Vec::new();
        let mut mid: Vec<MapSpan> = Vec::new();
        let mut bot: Vec<MapSpan> = Vec::new();
        let mut col: i64 = 0;
        let mut owner: Option<(Option<String>, bool)> = None;
        let mut band_talking = false;
        for idx in band {
            let node = &plan.nodes[*idx];
            if node.x > col {
                let gap = " ".repeat((node.x - col) as usize);
                top.push(MapSpan::new(gap.clone(), MapRole::Pad));
                mid.push(MapSpan::new(gap.clone(), MapRole::Pad));
                bot.push(MapSpan::new(gap, MapRole::Pad));
                col = node.x;
            }
            let (r_top, r_mid, r_bot) = box_rows(node);
            top.extend(r_top.spans);
            for span in r_mid.spans {
                let mut s = span;
                s.selected_box = r_mid.selected;
                mid.push(s);
            }
            bot.extend(r_bot.spans);
            if owner.is_none() || r_mid.selected {
                owner = Some((r_mid.agent_id.clone(), r_mid.selected));
            }
            if r_mid.talking {
                band_talking = true;
            }
            col = node.x + box_w;
        }
        let tail = (chart_w - col).max(0);
        if tail > 0 {
            let gap = " ".repeat(tail as usize);
            top.push(MapSpan::new(gap.clone(), MapRole::Pad));
            mid.push(MapSpan::new(gap.clone(), MapRole::Pad));
            bot.push(MapSpan::new(gap, MapRole::Pad));
        }
        let (owner_id, owner_sel) = match owner {
            Some((id, sel)) => (id, sel),
            None => (None, false),
        };
        let mid_row = MapRow {
            spans: mid,
            agent_id: owner_id,
            selected: owner_sel,
            talking: band_talking,
        };
        vec![
            MapRow {
                spans: top,
                agent_id: None,
                selected: false,
                talking: false,
            },
            mid_row,
            MapRow {
                spans: bot,
                agent_id: None,
                selected: false,
                talking: false,
            },
        ]
    };

    let connector_row = |upper: &[usize]| -> MapRow {
        let mut up: HashSet<i64> = HashSet::new();
        let mut down: HashSet<i64> = HashSet::new();
        let mut left: HashSet<i64> = HashSet::new();
        let mut right: HashSet<i64> = HashSet::new();
        let add = |set: &mut HashSet<i64>, col: i64| {
            if col >= 0 && col < chart_w {
                set.insert(col);
            }
        };
        for parent_idx in upper {
            let parent = &plan.nodes[*parent_idx];
            let children = &parent.children;
            if children.is_empty() {
                continue;
            }
            add(&mut up, parent.centre);
            for child in children {
                add(&mut down, plan.nodes[*child].centre);
            }
            if children.len() > 1 {
                let first = plan.nodes[children[0]].centre;
                let last = plan.nodes[*children.last().unwrap()].centre;
                let mut c = first;
                while c <= last {
                    if c > first {
                        add(&mut left, c);
                    }
                    if c < last {
                        add(&mut right, c);
                    }
                    c += 1;
                }
            }
        }
        let mut chars: Vec<&str> = vec![" "; chart_w.max(0) as usize];
        for c in 0..chart_w {
            chars[c as usize] = box_glyph(
                up.contains(&c),
                down.contains(&c),
                left.contains(&c),
                right.contains(&c),
            );
        }
        MapRow {
            spans: vec![MapSpan::new(chars.concat(), MapRole::Connector)],
            agent_id: None,
            selected: false,
            talking: false,
        }
    };

    let mut rows: Vec<MapRow> = Vec::new();
    let mut band_content_row: Vec<i64> = Vec::new();
    let mut band_agents: Vec<i64> = Vec::new();
    for b in 0..bands.len() {
        let band = &bands[b];
        if band.is_empty() {
            band_content_row.push(-1);
            band_agents.push(0);
            continue;
        }
        band_content_row.push(rows.len() as i64 + 1);
        band_agents.push(band.iter().filter(|i| !plan.nodes[**i].id.is_empty()).count() as i64);
        rows.extend(band_rows(band));
        let next_empty = bands.get(b + 1).map(|n| n.is_empty()).unwrap_or(true);
        if !next_empty {
            rows.push(connector_row(band));
        }
    }

    let view_w = chart_w.min(width);
    let mut view_left: i64 = match opts.pan_x {
        Some(px) => {
            let px_i = if px.is_finite() { px.trunc() as i64 } else { 0 };
            px_i.max(0)
        }
        None => 0,
    };
    if chart_w > width {
        if let Some(px) = opts.pan_x {
            let px_i = if px.is_finite() { px.trunc() as i64 } else { 0 };
            view_left = px_i.max(0).min(chart_w - width);
        } else {
            let sel = plan
                .nodes
                .iter()
                .find(|n| !n.id.is_empty() && n.id == selected_id);
            let focus = sel.map(|n| n.centre).unwrap_or(chart_w / 2);
            view_left = js_round(focus as f64 - (width as f64 - 1.0) / 2.0);
            if let Some(sel) = sel {
                if box_w <= width {
                    view_left = (sel.x + box_w - width).max(view_left.min(sel.x));
                }
            }
            view_left = view_left.max(0).min(chart_w - width);
        }
    }
    let windowed: Vec<MapRow> = rows
        .iter()
        .map(|r| window_row(r, view_left, view_w))
        .collect();

    let sel_band = plan
        .nodes
        .iter()
        .find(|n| !n.id.is_empty() && n.id == selected_id)
        .map(|n| n.depth)
        .unwrap_or(0);
    let total_agents: i64 = band_agents.iter().sum();

    let hint_row = |hidden: i64| -> MapRow {
        let text = format!(
            "{} {} more agent{}",
            ELLIPSIS,
            hidden,
            if hidden == 1 { "" } else { "s" }
        );
        MapRow {
            spans: clip_spans(
                vec![
                    MapSpan::new("  ", MapRole::Pad),
                    MapSpan::new(text, MapRole::More),
                ],
                width,
            ),
            agent_id: None,
            selected: false,
            talking: false,
        }
    };

    let detail: Option<MapRow> = if show_task {
        plan.nodes
            .iter()
            .find(|n| !n.id.is_empty() && n.id == selected_id)
            .and_then(|sel| {
                let task = one_line(&safe_text(&sel.agent.task), 2000, "…");
                if task.is_empty() {
                    return None;
                }
                let mut spans: Vec<MapSpan> = Vec::new();
                spans.push(MapSpan::new(format!("{} ", DETAIL_MARK), MapRole::Sep));
                let mut chip = MapSpan::new(chip_text(sel.layer), MapRole::Layer);
                chip.layer = Some(sel.layer);
                spans.push(chip);
                let mut nm = MapSpan::new(sel.name.clone(), MapRole::Name);
                nm.layer = Some(sel.layer);
                spans.push(nm);
                spans.push(MapSpan::new(" ", MapRole::Sep));
                let mut glyph = MapSpan::new(status_glyph(sel.status, Some(tick)), MapRole::Status);
                glyph.status = Some(sel.status);
                spans.push(glyph);
                let mut word = MapSpan::new(format!(" {}", status_label(sel.status)), MapRole::Status);
                word.status = Some(sel.status);
                spans.push(word);
                spans.push(MapSpan::new(" — ", MapRole::Sep));
                spans.push(MapSpan::new(task, MapRole::Task));
                Some(MapRow {
                    spans: clip_spans(spans, width),
                    agent_id: if sel.id.is_empty() {
                        None
                    } else {
                        Some(sel.id.clone())
                    },
                    selected: false,
                    talking: false,
                })
            })
    } else {
        None
    };

    let cut_counts = |start: usize, end: usize| -> (i64, i64) {
        let mut above = 0i64;
        let mut below = 0i64;
        for b in 0..band_content_row.len() {
            let n = band_agents.get(b).copied().unwrap_or(0);
            if n == 0 {
                continue;
            }
            let cr = band_content_row[b];
            if cr < 0 {
                continue;
            }
            if (cr as usize) < start {
                above += n;
            } else if cr as usize >= end {
                below += n;
            }
        }
        (above, below)
    };

    let mut out: Vec<MapRow>;
    if windowed.len() <= height as usize {
        out = windowed;
    } else if height <= 1 {
        out = vec![hint_row(total_agents)];
    } else {
        let must_first = (BAND_PITCH * sel_band) as i64;
        let must_last = must_first + BAND_ROWS as i64 - 1;
        let content_idx = |i: i64| i % BAND_PITCH as i64 == 1;
        let mut best: Option<(usize, usize, i64)> = None;
        for start in 0..windowed.len() {
            let start_i = start as i64;
            let max_end = windowed.len().min(start + height as usize);
            let mut end = max_end;
            while end > start {
                let (above, below) = cut_counts(start, end);
                let cost = (end - start) as i64
                    + if above > 0 { 1 } else { 0 }
                    + if below > 0 { 1 } else { 0 };
                if cost > height {
                    end -= 1;
                    continue;
                }
                let end_last = end as i64 - 1;
                let contains_band = start_i <= must_first && end_last >= must_last;
                let contains_content = start_i <= must_first + 1 && end_last >= must_first + 1;
                let mut score: i64 = if contains_content { 100000 } else { 0 };
                score += (end - start) as i64 * 1000;
                if contains_band {
                    score += 500;
                }
                if start_i == must_first - 1 || start_i == must_first {
                    score += 60;
                } else if start_i % BAND_PITCH as i64 == 0 || content_idx(start_i) {
                    score += 20;
                }
                score -= if above > 0 { 5 } else { 0 } + if below > 0 { 5 } else { 0 };
                if best.map(|b| score > b.2).unwrap_or(true) {
                    best = Some((start, end, score));
                }
                break;
            }
        }
        match best {
            None => out = vec![hint_row(total_agents)],
            Some((start, end, _)) => {
                let (above, below) = cut_counts(start, end);
                out = Vec::new();
                if above > 0 {
                    out.push(hint_row(above));
                }
                out.extend(windowed[start..end].iter().cloned());
                if below > 0 {
                    out.push(hint_row(below));
                }
            }
        }
    }

    if let Some(d) = detail {
        if out.len() + 1 <= height as usize {
            out.push(d);
        }
    }
    out.truncate(height.max(0) as usize);
    out
}

fn drop_cols(text: &str, cols: i64) -> String {
    if cols <= 0 {
        return text.to_string();
    }
    let mut used: i64 = 0;
    let chars: Vec<char> = text.chars().collect();
    let mut i = 0usize;
    while i < chars.len() {
        if used >= cols {
            break;
        }
        let cw = plain_width(&chars[i].to_string()) as i64;
        if used + cw > cols {
            let mut out = " ".repeat((cols - used) as usize);
            for c in &chars[i + 1..] {
                out.push(*c);
            }
            return out;
        }
        used += cw;
        i += 1;
    }
    chars[i..].iter().collect()
}

fn take_cols(text: &str, cols: i64) -> String {
    if cols <= 0 {
        return String::new();
    }
    let mut used: i64 = 0;
    let chars: Vec<char> = text.chars().collect();
    let mut i = 0usize;
    while i < chars.len() {
        let cw = plain_width(&chars[i].to_string()) as i64;
        if used + cw > cols {
            break;
        }
        used += cw;
        i += 1;
    }
    chars[..i].iter().collect()
}

fn window_row(row: &MapRow, left: i64, w: i64) -> MapRow {
    if w <= 0 {
        return MapRow::default();
    }
    let mut spans: Vec<MapSpan> = Vec::new();
    let mut col: i64 = 0;
    let mut used: i64 = 0;
    for span in &row.spans {
        let text = span.text.as_str();
        if text.is_empty() {
            continue;
        }
        let sw = plain_width(text) as i64;
        let span_start = col;
        col += sw;
        if col <= left {
            continue;
        }
        if used >= w {
            break;
        }
        let mut piece = text.to_string();
        if span_start < left {
            piece = drop_cols(text, left - span_start);
        }
        let room = w - used;
        piece = take_cols(&piece, room);
        if !piece.is_empty() {
            used += plain_width(&piece) as i64;
            let mut s = span.clone();
            s.text = piece;
            spans.push(s);
        }
    }
    if used < w {
        spans.push(MapSpan::new(" ".repeat((w - used) as usize), MapRole::Pad));
    }
    MapRow {
        spans,
        agent_id: row.agent_id.clone(),
        selected: row.selected,
        talking: row.talking,
    }
}

pub fn map_row_text(row: &MapRow) -> String {
    let mut out = String::new();
    for span in &row.spans {
        out.push_str(&span.text);
    }
    out
}

pub fn map_link_count(rows: &[MapRow]) -> usize {
    let mut n = 0;
    for row in rows {
        for span in &row.spans {
            if span.text.contains(ARROW) {
                n += 1;
            }
        }
    }
    n
}
