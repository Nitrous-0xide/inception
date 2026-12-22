//! Embeds the Windows icon and VERSIONINFO resource so Explorer and Task
//! Manager show INCEPTION branding instead of the exe's file name / stale
//! cached metadata.

fn main() {
    println!("cargo:rerun-if-changed=icon.ico");
    println!("cargo:rerun-if-changed=build.rs");
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target_os != "windows" {
        return;
    }
    let manifest_dir = std::env::var("CARGO_MANIFEST_DIR").unwrap_or_else(|_| ".".to_string());
    let out_dir = std::env::var("OUT_DIR").expect("OUT_DIR not set");
    let version = std::env::var("CARGO_PKG_VERSION").unwrap_or_else(|_| "0.0.0".to_string());
    let parts: Vec<u32> = version
        .split('.')
        .map(|p| p.parse::<u32>().unwrap_or(0))
        .collect();
    let num = |i: usize| parts.get(i).copied().unwrap_or(0);
    let file_version = format!("{},{},{},0", num(0), num(1), num(2));

    let ico_path = format!("{}\\icon.ico", manifest_dir).replace('\\', "\\\\");
    let rc_path = format!("{}\\inception.rc", out_dir);
    let res_path = format!("{}\\inception_res.o", out_dir);
    let rc = format!(
        "1 ICON \"{ico}\"\n\
1 VERSIONINFO\n\
FILEVERSION {fv}\n\
PRODUCTVERSION {fv}\n\
FILEFLAGSMASK 0x3fL\n\
FILEFLAGS 0x0L\n\
FILEOS 0x40004L\n\
FILETYPE 0x1L\n\
FILESUBTYPE 0x0L\n\
BEGIN\n\
    BLOCK \"StringFileInfo\"\n\
    BEGIN\n\
        BLOCK \"040904b0\"\n\
        BEGIN\n\
            VALUE \"CompanyName\", \"INCEPTION\"\n\
            VALUE \"FileDescription\", \"INCEPTION\"\n\
            VALUE \"FileVersion\", \"{ver}\"\n\
            VALUE \"InternalName\", \"inception\"\n\
            VALUE \"OriginalFilename\", \"inception.exe\"\n\
            VALUE \"ProductName\", \"INCEPTION\"\n\
            VALUE \"ProductVersion\", \"{ver}\"\n\
        END\n\
    END\n\
    BLOCK \"VarFileInfo\"\n\
    BEGIN\n\
        VALUE \"Translation\", 0x409, 1200\n\
    END\n\
END\n",
        ico = ico_path,
        fv = file_version,
        ver = version
    );
    std::fs::write(&rc_path, rc).expect("failed to write inception.rc");

    let candidates: Vec<String> = std::env::var("WINDRES")
        .ok()
        .into_iter()
        .chain([
            "windres".to_string(),
            r"C:\mingw64\mingw64\bin\windres.exe".to_string(),
        ])
        .collect();
    let mut last_err = String::new();
    for bin in &candidates {
        match std::process::Command::new(bin)
            .args(["-i", &rc_path, "-o", &res_path, "-O", "coff"])
            .output()
        {
            Ok(out) if out.status.success() => {
                println!("cargo:rustc-link-arg={}", res_path);
                return;
            }
            Ok(out) => {
                last_err = format!(
                    "{} exited {:?}: {}",
                    bin,
                    out.status.code(),
                    String::from_utf8_lossy(&out.stderr)
                );
            }
            Err(e) => {
                last_err = format!("{}: {}", bin, e);
            }
        }
    }
    panic!("failed to run windres to embed Windows resources: {}", last_err);
}
