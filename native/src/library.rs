//! Library: default agent prompt MD files, skills and custom tools.
//! Mirrors src/library.ts at v0.1.20.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use once_cell::sync::Lazy;
use regex::Regex;
use serde_json::{Map, Value};

use crate::config::get_home;
use crate::fsutil::atomic_write_file;
use crate::prompts::{default_prompt, DEFAULT_LAYER1_MD, DEFAULT_LAYER_MD, DEFAULT_TO_MD, PROMPT_FILES};
use crate::types::{ChatToolDef, LibraryTool, LibraryToolMeta, SkillMeta, ToolInterpreter};
use crate::util::{collapse_whitespace, is_windows_unsafe_name, now_ms, resolve_path};

static TOOL_NAME_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"^[a-zA-Z_][a-zA-Z0-9_-]{0,47}$").unwrap());
static TOOL_SLUG_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"^[a-z_][a-z0-9_-]{0,47}$").unwrap());
static SKILL_SLUG_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[a-z0-9][a-z0-9_-]*$").unwrap());
static FRONTMATTER_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?s)^---\r?\n(.*?)\r?\n---(?:\r?\n|$)").unwrap());
static SLUG_NON_ALNUM_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"[^a-z0-9_-]+").unwrap());
static SLUG_DASHES_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"-+").unwrap());
static SLUG_EDGE_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[-_]+|[-_]+$").unwrap());
static SLUG_TRAIL_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"[-_]+$").unwrap());
static CONTROL_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"[\u{0000}-\u{001f}\u{007f}]").unwrap());
static WHITESPACE_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"\s+").unwrap());

pub fn interpreter_ext(interp: ToolInterpreter) -> &'static str {
    match interp {
        ToolInterpreter::Bash => ".sh",
        ToolInterpreter::Python => ".py",
        ToolInterpreter::Node => ".js",
        ToolInterpreter::Powershell => ".ps1",
    }
}

fn interpreter_shebang(interp: ToolInterpreter) -> &'static str {
    match interp {
        ToolInterpreter::Bash => "#!/usr/bin/env bash",
        ToolInterpreter::Python => "#!/usr/bin/env python3",
        ToolInterpreter::Node => "#!/usr/bin/env node",
        ToolInterpreter::Powershell => "# INCEPTION custom tool (PowerShell)\n[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\n$OutputEncoding = [Console]::OutputEncoding",
    }
}

/// Lowercase, hyphen-separated, filesystem-safe slug. Returns "" when nothing usable remains.
pub fn slugify(input: &str) -> String {
    let trimmed = input.trim().to_lowercase();
    let s1 = SLUG_NON_ALNUM_RE.replace_all(&trimmed, "-");
    let s2 = SLUG_DASHES_RE.replace_all(&s1, "-");
    let s3 = SLUG_EDGE_RE.replace_all(&s2, "");
    let raw = s3.to_string();
    let chars: Vec<char> = raw.chars().collect();
    if chars.len() <= 48 {
        return raw;
    }
    let truncated: String = chars[..48].iter().collect();
    SLUG_TRAIL_RE.replace_all(&truncated, "").to_string()
}

pub fn is_valid_tool_name(name: Option<&str>) -> bool {
    match name {
        Some(n) => TOOL_NAME_RE.is_match(n) && !is_windows_unsafe_name(n),
        None => false,
    }
}

pub fn is_prompt_file(file: &str) -> bool {
    PROMPT_FILES.contains(&file)
}

fn is_plain_object(v: &Value) -> bool {
    v.is_object()
}

fn is_inside_dir(dir: &str, candidate: &str) -> bool {
    let base = resolve_path(Path::new("."), dir);
    let target = resolve_path(Path::new("."), candidate);
    match target.strip_prefix(&base) {
        Ok(rel) => !rel.as_os_str().is_empty() && !rel.to_string_lossy().starts_with(".."),
        Err(_) => false,
    }
}

fn atomic_write(target: &str, content: &str, mode: Option<u32>) {
    if let Some(parent) = Path::new(target).parent() {
        if !parent.exists() {
            let _ = fs::create_dir_all(parent);
        }
    }
    atomic_write_file(target, content.as_bytes(), mode);
    if let Some(m) = mode {
        crate::fsutil::set_mode_best_effort(target, m);
    }
}

fn one_line_text(value: &str) -> String {
    WHITESPACE_RE.replace_all(value.trim(), " ").trim().to_string()
}

pub struct Frontmatter {
    pub name: String,
    pub description: String,
    pub created_by: String,
    pub body: String,
}

pub fn parse_frontmatter(raw: &str) -> Frontmatter {
    let text = raw.strip_prefix('\u{FEFF}').unwrap_or(raw);
    let m = match FRONTMATTER_RE.captures(text) {
        Some(m) => m,
        None => {
            return Frontmatter {
                name: String::new(),
                description: String::new(),
                created_by: String::new(),
                body: text.trim().to_string(),
            }
        }
    };
    let whole = m.get(0).map(|x| x.as_str().to_string()).unwrap_or_default();
    let header = m.get(1).map(|x| x.as_str()).unwrap_or("");
    let mut fields: BTreeMap<String, String> = BTreeMap::new();
    for line in header.split('\n') {
        let line = line.trim_end_matches('\r');
        let idx = match line.find(':') {
            Some(i) if i > 0 => i,
            _ => continue,
        };
        let key = line[..idx].trim().to_lowercase();
        let mut value = line[idx + 1..].trim().to_string();
        if value.len() >= 2 {
            let bytes = value.as_bytes();
            if (bytes[0] == b'"' && bytes[value.len() - 1] == b'"')
                || (bytes[0] == b'\'' && bytes[value.len() - 1] == b'\'')
            {
                value = value[1..value.len() - 1].to_string();
            }
        }
        fields.insert(key, value);
    }
    let created_by = fields
        .get("created_by")
        .or_else(|| fields.get("createdBy"))
        .cloned()
        .unwrap_or_default();
    Frontmatter {
        name: fields.get("name").cloned().unwrap_or_default(),
        description: fields.get("description").cloned().unwrap_or_default(),
        created_by,
        body: text[whole.len()..].trim().to_string(),
    }
}

fn first_line(text: &str) -> String {
    for line in text.split('\n') {
        let line = line.trim_end_matches('\r');
        let t = line.trim_start_matches('#');
        // /^#+\s*/ strips leading hashes and following whitespace
        let mut hashes = 0usize;
        for c in line.chars() {
            if c == '#' {
                hashes += 1;
            } else {
                break;
            }
        }
        let rest = &line[hashes.min(line.len())..];
        let t = rest.trim_start();
        let t = t.trim();
        if !t.is_empty() {
            return t.to_string();
        }
    }
    String::new()
}

pub fn normalize_interpreter(value: Option<&Value>) -> Result<ToolInterpreter, String> {
    let v = match value {
        None | Some(Value::Null) => return Ok(ToolInterpreter::Bash),
        Some(Value::String(s)) if s.is_empty() => return Ok(ToolInterpreter::Bash),
        Some(Value::String(s)) => s.as_str(),
        Some(other) => {
            let rendered = serde_json::to_string(other).unwrap_or_else(|_| "null".into());
            return Err(format!(
                "Invalid interpreter {}: expected \"bash\", \"python\", \"node\", or \"powershell\"",
                rendered
            ));
        }
    };
    match v {
        "bash" | "sh" | "shell" => Ok(ToolInterpreter::Bash),
        "python" | "python3" | "py" => Ok(ToolInterpreter::Python),
        "node" | "js" | "javascript" => Ok(ToolInterpreter::Node),
        "powershell" | "pwsh" | "ps1" | "ps" => Ok(ToolInterpreter::Powershell),
        _ => Err(format!(
            "Invalid interpreter {}: expected \"bash\", \"python\", \"node\", or \"powershell\"",
            serde_json::to_string(v).unwrap_or_else(|_| "\"\"".into())
        )),
    }
}

pub fn normalize_parameters(parameters: Option<&Value>) -> Result<Value, String> {
    let p = match parameters {
        Some(v) if is_plain_object(v) => v,
        _ => {
            return Err(
                "Tool parameters must be a JSON-schema object, e.g. { \"type\": \"object\", \"properties\": { ... } }"
                    .to_string(),
            )
        }
    };
    if let Some(t) = p.get("type") {
        if t.as_str() != Some("object") {
            return Err("Tool parameters JSON schema must have type \"object\"".to_string());
        }
    }
    if let Some(props) = p.get("properties") {
        if !props.is_null() && !props.is_object() {
            return Err("Tool parameters.properties must be an object".to_string());
        }
    }
    if let Some(req) = p.get("required") {
        if !req.is_null() {
            match req.as_array() {
                Some(arr) if arr.iter().all(|r| r.is_string()) => {}
                _ => return Err("Tool parameters.required must be an array of strings".to_string()),
            }
        }
    }
    let mut out = p.as_object().cloned().unwrap_or_default();
    if !out.contains_key("type") {
        out.insert("type".to_string(), Value::String("object".to_string()));
    }
    Ok(Value::Object(out))
}

fn mtime_ms(path: &Path) -> Option<i64> {
    fs::metadata(path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
}

fn parse_tool_meta(raw: &Value, slug: &str, tools_dir: &str) -> Option<LibraryToolMeta> {
    if !is_plain_object(raw) {
        return None;
    }
    let name = raw
        .get("name")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    if !TOOL_NAME_RE.is_match(&name) {
        return None;
    }
    if name.to_lowercase() != slug {
        return None;
    }
    let description = raw
        .get("description")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    if description.is_empty() {
        return None;
    }
    let interpreter = normalize_interpreter(raw.get("interpreter")).ok()?;
    let parameters = normalize_parameters(raw.get("parameters")).ok()?;

    let mut script_path = Path::new(tools_dir)
        .join(format!("{}{}", slug, interpreter_ext(interpreter)));
    let mut found = script_path.exists();
    if !found {
        if let Some(sp) = raw.get("scriptPath").and_then(|v| v.as_str()) {
            if is_inside_dir(tools_dir, sp) && Path::new(sp).exists() {
                script_path = resolve_path(Path::new("."), sp);
                found = true;
            }
        }
    }
    if !found {
        return None;
    }

    let mut created_at = now_ms();
    match raw.get("createdAt") {
        Some(Value::Number(n)) => {
            if let Some(f) = n.as_f64() {
                if f.is_finite() {
                    created_at = f as i64;
                }
            }
        }
        _ => {
            if let Some(t) = mtime_ms(&script_path) {
                created_at = t;
            }
        }
    }
    let created_by = raw
        .get("createdBy")
        .and_then(|v| v.as_str())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .unwrap_or("unknown")
        .to_string();

    Some(LibraryToolMeta {
        name,
        description,
        parameters,
        interpreter,
        script_path: script_path.to_string_lossy().to_string(),
        created_at,
        created_by,
    })
}

#[derive(Clone, Debug)]
pub struct Library {
    pub home: String,
    pub prompts_dir: String,
    pub skills_dir: String,
    pub tools_dir: String,
}

impl Library {
    pub fn new(home: Option<&str>) -> Self {
        let chosen = match home {
            Some(h) if !h.trim().is_empty() => h.trim().to_string(),
            _ => get_home(),
        };
        let home_path = resolve_path(Path::new("."), &chosen);
        let home = home_path.to_string_lossy().to_string();
        let prompts_dir = home_path.join("prompts").to_string_lossy().to_string();
        let skills_dir = home_path.join("skills").to_string_lossy().to_string();
        let tools_dir = home_path.join("tools").to_string_lossy().to_string();
        Library {
            home,
            prompts_dir,
            skills_dir,
            tools_dir,
        }
    }

    // -----------------------------------------------------------------------
    // Prompt MD files
    // -----------------------------------------------------------------------

    /// Create any missing default prompt files. Existing files are never overwritten.
    pub fn ensure_default_prompts(&self) {
        if !Path::new(&self.prompts_dir).exists() {
            let _ = fs::create_dir_all(&self.prompts_dir);
        }
        for file in PROMPT_FILES {
            let target = Path::new(&self.prompts_dir).join(file);
            if !target.exists() {
                let content = match file {
                    "to.md" => DEFAULT_TO_MD,
                    "layer1.md" => DEFAULT_LAYER1_MD,
                    "layer.md" => DEFAULT_LAYER_MD,
                    _ => default_prompt(file),
                };
                atomic_write(&target.to_string_lossy(), content, Some(0o644));
            }
        }
    }

    pub fn prompt_files(&self) -> Vec<&'static str> {
        PROMPT_FILES
            .iter()
            .copied()
            .filter(|f| Path::new(&self.prompts_dir).join(f).exists())
            .collect()
    }

    fn prompt_path(&self, file: &str) -> Result<PathBuf, String> {
        if !is_prompt_file(file) {
            return Err(format!(
                "Invalid prompt file {}: expected one of {}",
                serde_json::to_string(file).unwrap_or_else(|_| "\"\"".into()),
                PROMPT_FILES.join(", ")
            ));
        }
        Ok(Path::new(&self.prompts_dir).join(file))
    }

    pub fn read_prompt(&self, file: &str) -> Result<String, String> {
        let target = self.prompt_path(file)?;
        self.ensure_default_prompts();
        fs::read_to_string(&target).map_err(|e| e.to_string())
    }

    pub fn write_prompt(&self, file: &str, content: &str) -> Result<(), String> {
        let target = self.prompt_path(file)?;
        if content.trim().is_empty() {
            return Err("Prompt content must not be empty".to_string());
        }
        atomic_write(&target.to_string_lossy(), content, Some(0o644));
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Skills
    // -----------------------------------------------------------------------

    pub fn list_skills(&self) -> Vec<SkillMeta> {
        let dir_path = Path::new(&self.skills_dir);
        if !dir_path.exists() {
            return Vec::new();
        }
        let entries = match fs::read_dir(dir_path) {
            Ok(e) => e,
            Err(_) => return Vec::new(),
        };
        let mut out = Vec::new();
        for entry in entries.flatten() {
            let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
            if !is_dir {
                continue;
            }
            let slug = entry.file_name().to_string_lossy().to_string();
            if !SKILL_SLUG_RE.is_match(&slug) {
                continue;
            }
            let dir = dir_path.join(&slug);
            let file = dir.join("SKILL.md");
            let raw = match fs::read_to_string(&file) {
                Ok(r) => r,
                Err(_) => continue,
            };
            let mtime = mtime_ms(&file).unwrap_or_else(now_ms);
            let fm = parse_frontmatter(&raw);
            let name = one_line_text(&fm.name);
            let name = if name.is_empty() { slug.clone() } else { name };
            let mut description = one_line_text(&fm.description);
            if description.is_empty() {
                description = first_line(&fm.body);
            }
            out.push(SkillMeta {
                name,
                slug,
                description,
                dir: dir.to_string_lossy().to_string(),
                file: file.to_string_lossy().to_string(),
                created_at: mtime,
            });
        }
        out.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.slug.cmp(&b.slug)));
        out
    }

    pub fn read_skill(&self, slug_or_name: &str) -> Option<(SkillMeta, String)> {
        let q = slug_or_name.trim();
        if q.is_empty() || q.contains('/') || q.contains('\\') || q.contains("..") || q.contains('\0') {
            return None;
        }
        let skills = self.list_skills();
        let lower = q.to_lowercase();
        let slug = slugify(q);
        let meta = skills
            .iter()
            .find(|s| s.slug == q)
            .or_else(|| skills.iter().find(|s| s.name == q))
            .or_else(|| skills.iter().find(|s| s.name.to_lowercase() == lower))
            .or_else(|| {
                if !slug.is_empty() {
                    skills.iter().find(|s| s.slug == slug)
                } else {
                    None
                }
            })?;
        let content = fs::read_to_string(&meta.file).ok()?;
        Some((meta.clone(), content))
    }

    pub fn create_skill(&self, name: &str, description: &str, instructions: &str, created_by: &str) -> Result<SkillMeta, String> {
        let raw_name = name.trim().to_string();
        if raw_name.is_empty() {
            return Err("Skill name is required".to_string());
        }
        if raw_name.chars().count() > 80 {
            return Err("Skill name is too long (max 80 characters)".to_string());
        }
        if CONTROL_RE.is_match(&raw_name) {
            return Err("Skill name contains control characters".to_string());
        }
        let description = one_line_text(description);
        if description.is_empty() {
            return Err("Skill description is required".to_string());
        }
        let instructions = instructions.trim().to_string();
        if instructions.is_empty() {
            return Err("Skill instructions are required".to_string());
        }
        let slug = slugify(&raw_name);
        if slug.is_empty() || !SKILL_SLUG_RE.is_match(&slug) {
            return Err(format!(
                "Invalid skill name {}: {} is not a usable slug",
                serde_json::to_string(&raw_name).unwrap(),
                serde_json::to_string(&slug).unwrap()
            ));
        }
        if is_windows_unsafe_name(&slug) {
            return Err(format!(
                "Skill name {} maps to \"{}\", which is reserved on Windows; choose another name",
                serde_json::to_string(&raw_name).unwrap(),
                slug
            ));
        }
        let existing = self.list_skills();
        if existing.iter().any(|s| {
            s.slug.to_lowercase() == slug || s.name.to_lowercase() == raw_name.to_lowercase()
        }) {
            return Err(format!("Skill already exists: {} (slug {})", raw_name, slug));
        }
        let dir = Path::new(&self.skills_dir).join(&slug);
        let file = dir.join("SKILL.md");
        if file.exists() {
            return Err(format!("Skill already exists: {}", slug));
        }
        let mut fm_lines = vec![
            "---".to_string(),
            format!("name: {}", raw_name),
            format!("description: {}", description),
        ];
        let by = one_line_text(created_by);
        if !by.is_empty() && by != "unknown" {
            fm_lines.push(format!("created_by: {}", by));
        }
        fm_lines.push("---".to_string());
        fm_lines.push(String::new());
        fm_lines.push(instructions);
        fm_lines.push(String::new());
        let content = fm_lines.join("\n");
        atomic_write(&file.to_string_lossy(), &content, Some(0o644));
        let created_at = mtime_ms(&file).unwrap_or_else(now_ms);
        Ok(SkillMeta {
            name: raw_name,
            slug,
            description,
            dir: dir.to_string_lossy().to_string(),
            file: file.to_string_lossy().to_string(),
            created_at,
        })
    }

    // -----------------------------------------------------------------------
    // Custom tools
    // -----------------------------------------------------------------------

    pub fn list_tools(&self) -> Vec<LibraryTool> {
        let dir_path = Path::new(&self.tools_dir);
        if !dir_path.exists() {
            return Vec::new();
        }
        let entries = match fs::read_dir(dir_path) {
            Ok(e) => e,
            Err(_) => return Vec::new(),
        };
        let mut out: Vec<LibraryTool> = Vec::new();
        for entry in entries.flatten() {
            let is_file = entry.file_type().map(|t| t.is_file()).unwrap_or(false);
            if !is_file {
                continue;
            }
            let fname = entry.file_name().to_string_lossy().to_string();
            if !fname.ends_with(".json") {
                continue;
            }
            let slug = &fname[..fname.len() - ".json".len()];
            if !TOOL_SLUG_RE.is_match(slug) {
                continue;
            }
            let meta_file = dir_path.join(&fname);
            let raw_text = match fs::read_to_string(&meta_file) {
                Ok(t) => t,
                Err(_) => continue,
            };
            let raw: Value = match serde_json::from_str(&raw_text) {
                Ok(v) => v,
                Err(_) => continue,
            };
            let meta = match parse_tool_meta(&raw, slug, &self.tools_dir) {
                Some(m) => m,
                None => continue,
            };
            let code = match fs::read_to_string(&meta.script_path) {
                Ok(c) => c,
                Err(_) => continue,
            };
            out.push(LibraryTool { meta, code });
        }
        out.sort_by(|a, b| {
            a.meta
                .name
                .cmp(&b.meta.name)
                .then_with(|| a.meta.created_at.cmp(&b.meta.created_at))
        });
        out
    }

    pub fn get_tool(&self, name: &str) -> Option<LibraryTool> {
        let q = name.trim();
        if q.is_empty() || q.contains('/') || q.contains('\\') || q.contains("..") {
            return None;
        }
        let tools = self.list_tools();
        if let Some(t) = tools.iter().find(|t| t.meta.name == q) {
            return Some(t.clone());
        }
        let lower = q.to_lowercase();
        if let Some(t) = tools.iter().find(|t| t.meta.name.to_lowercase() == lower) {
            return Some(t.clone());
        }
        None
    }

    pub fn create_tool(
        &self,
        name: &str,
        description: &str,
        parameters: Option<&Value>,
        script: &str,
        interpreter: Option<&Value>,
        created_by: &str,
    ) -> Result<LibraryTool, String> {
        let name = name.trim().to_string();
        if name.is_empty() {
            return Err("Tool name is required".to_string());
        }
        if !TOOL_NAME_RE.is_match(&name) || is_windows_unsafe_name(&name) {
            return Err(format!(
                "Invalid tool name {}: must match {} (letter or underscore first, up to 48 chars; letters, digits, _ and - allowed) and not be a reserved Windows device name",
                serde_json::to_string(&name).unwrap(),
                TOOL_NAME_RE.as_str()
            ));
        }
        let description = description.trim().to_string();
        if description.is_empty() {
            return Err("Tool description is required".to_string());
        }
        let parameters = normalize_parameters(parameters)?;
        if script.trim().is_empty() {
            return Err("Tool script must not be empty".to_string());
        }
        let interpreter = normalize_interpreter(interpreter)?;
        let slug = name.to_lowercase();
        if !TOOL_SLUG_RE.is_match(&slug) {
            return Err(format!(
                "Invalid tool name {}",
                serde_json::to_string(&name).unwrap()
            ));
        }
        let dir_path = Path::new(&self.tools_dir);
        let meta_file = dir_path.join(format!("{}.json", slug));
        if meta_file.exists() {
            return Err(format!("Tool already exists: {}", name));
        }
        let existing = self.list_tools();
        if existing.iter().any(|t| t.meta.name.to_lowercase() == slug) {
            return Err(format!("Tool already exists: {}", name));
        }
        for ext in [".sh", ".py", ".js", ".ps1"] {
            let p = dir_path.join(format!("{}{}", slug, ext));
            if p.exists() {
                return Err(format!("Tool script already exists: {}{}", slug, ext));
            }
        }
        let ext = interpreter_ext(interpreter);
        let script_path = dir_path.join(format!("{}{}", slug, ext));
        let has_header = if interpreter == ToolInterpreter::Powershell {
            script.starts_with('#')
        } else {
            script.starts_with("#!")
        };
        let with_shebang = if has_header {
            script.to_string()
        } else {
            format!("{}\n{}", interpreter_shebang(interpreter), script)
        };
        let code = if with_shebang.ends_with('\n') {
            with_shebang
        } else {
            format!("{}\n", with_shebang)
        };
        atomic_write(&script_path.to_string_lossy(), &code, Some(0o755));
        let created_at = now_ms();
        let meta = LibraryToolMeta {
            name: name.clone(),
            description,
            parameters,
            interpreter,
            script_path: script_path.to_string_lossy().to_string(),
            created_at,
            created_by: if !created_by.trim().is_empty() {
                created_by.trim().to_string()
            } else {
                "unknown".to_string()
            },
        };
        let meta_json = format!(
            "{}\n",
            serde_json::to_string_pretty(&meta).unwrap_or_else(|_| "{}".into())
        );
        let meta_res = std::panic::catch_unwind(|| {
            atomic_write(&meta_file.to_string_lossy(), &meta_json, Some(0o644));
        });
        if meta_res.is_err() {
            let _ = fs::remove_file(&script_path);
            return Err("Failed to write tool metadata".to_string());
        }
        Ok(LibraryTool { meta, code })
    }

    pub fn tool_defs(&self) -> Vec<ChatToolDef> {
        let mut defs = Vec::new();
        for tool in self.list_tools() {
            if !TOOL_NAME_RE.is_match(&tool.meta.name) {
                continue;
            }
            defs.push(ChatToolDef::new(
                &tool.meta.name,
                &tool.meta.description,
                tool.meta.parameters.clone(),
            ));
        }
        defs
    }
}

#[allow(dead_code)]
fn _touch_map(_m: Map<String, Value>) {}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn temp_home(tag: &str) -> String {
        let dir = std::env::temp_dir().join(format!(
            "inception-lib-{}-{}-{}",
            tag,
            std::process::id(),
            now_ms()
        ));
        let _ = fs::create_dir_all(&dir);
        dir.to_string_lossy().to_string()
    }

    #[test]
    fn slugify_cases() {
        assert_eq!(slugify("Hello World!"), "hello-world");
        assert_eq!(slugify("  ---abc--- "), "abc");
        assert_eq!(slugify("!!!"), "");
    }

    #[test]
    fn skill_and_tool_roundtrip() {
        let home = temp_home("rt");
        let lib = Library::new(Some(&home));
        let skill = lib.create_skill("My Skill", "does stuff", "step 1", "TO").unwrap();
        assert_eq!(skill.slug, "my-skill");
        let listed = lib.list_skills();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].name, "My Skill");
        let (_, content) = lib.read_skill("my-skill").unwrap();
        assert!(content.contains("step 1"));

        let params = json!({"type": "object", "properties": {"x": {"type": "string"}}});
        let tool = lib
            .create_tool("my_tool", "a tool", Some(&params), "echo hi", Some(&json!("bash")), "TO")
            .unwrap();
        assert_eq!(tool.meta.interpreter, ToolInterpreter::Bash);
        assert!(tool.code.starts_with("#!/usr/bin/env bash\necho hi\n"));
        assert_eq!(lib.list_tools().len(), 1);
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn frontmatter_parsing() {
        let fm = parse_frontmatter("---\nname: Test\ndescription: \"Desc here\"\n---\nBody text\n");
        assert_eq!(fm.name, "Test");
        assert_eq!(fm.description, "Desc here");
        assert_eq!(fm.body, "Body text");
    }
}
