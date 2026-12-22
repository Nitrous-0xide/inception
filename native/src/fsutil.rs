//! Small cross-platform filesystem helpers. Mirrors src/fsutil.ts at v0.1.20.

use std::fs;
use std::io::Write;

use crate::util::{now_ms, random_id};

fn block_ms(ms: u64) {
    std::thread::sleep(std::time::Duration::from_millis(ms));
}

/// Atomically write a file (tmp + rename), with retries and a direct-write
/// fallback for Windows where an open target can make rename fail.
pub fn atomic_write_file(file: &str, data: &[u8], mode: Option<u32>) {
    let _ = atomic_write_file_try(file, data, mode);
}

/// Same as `atomic_write_file` but reports a failed initial tmp write.
pub fn atomic_write_file_try(file: &str, data: &[u8], mode: Option<u32>) -> std::io::Result<()> {
    let tmp = format!(
        "{}.{}.{}.{}.tmp",
        file,
        std::process::id(),
        now_ms(),
        random_id("", 6)
    );
    if let Err(e) = write_with_mode(&tmp, data, mode) {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    for attempt in 0..5u64 {
        match fs::rename(&tmp, file) {
            Ok(_) => return Ok(()),
            Err(_) => {
                if attempt == 4 {
                    break;
                }
                block_ms(20 * (attempt + 1));
            }
        }
    }
    let res = write_with_mode(file, data, mode);
    let _ = fs::remove_file(&tmp);
    if let Some(m) = mode {
        set_mode_best_effort(file, m);
    }
    res
}

pub fn write_with_mode(path: &str, data: &[u8], mode: Option<u32>) -> std::io::Result<()> {
    let mut f = fs::File::create(path)?;
    f.write_all(data)?;
    f.flush()?;
    drop(f);
    if let Some(m) = mode {
        set_mode_best_effort(path, m);
    }
    Ok(())
}

#[cfg(unix)]
pub fn set_mode_best_effort(path: &str, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(mode));
}

#[cfg(not(unix))]
pub fn set_mode_best_effort(_path: &str, _mode: u32) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn atomic_write_roundtrip() {
        let dir = std::env::temp_dir().join(format!("inception-fsutil-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let file = dir.join("a.txt");
        let fs_path = file.to_string_lossy().to_string();
        atomic_write_file(&fs_path, b"hello", None);
        assert_eq!(fs::read_to_string(&file).unwrap(), "hello");
        atomic_write_file(&fs_path, b"world", Some(0o600));
        assert_eq!(fs::read_to_string(&file).unwrap(), "world");
        let _ = fs::remove_dir_all(&dir);
    }
}
