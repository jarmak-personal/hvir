//! Bounded, fail-closed discovery pointer resolution for surviving SSH terminals (ADR-099).
//! Discovery files are targeting data only; authorization always lives in main.

use serde::Deserialize;
use std::fs::{self, File};
use std::io::Read;
use std::os::unix::fs::MetadataExt;
use std::path::Path;

pub const CONTRACT: &str = "1.0";
const MAX_DISCOVERY_BYTES: usize = 4096;
const MAX_PATH_BYTES: usize = 4096;
const MAX_FIELD_BYTES: usize = 256;
const MAX_SOCKET_BYTES: usize = 104;

extern "C" {
    fn geteuid() -> u32;
}

#[derive(Debug, PartialEq, Eq)]
pub enum ClientError {
    Unavailable(String),
    Incompatible(String),
}

impl ClientError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Unavailable(_) => "unavailable",
            Self::Incompatible(_) => "incompatible-client",
        }
    }

    pub fn message(&self) -> &str {
        match self {
            Self::Unavailable(msg) | Self::Incompatible(msg) => msg,
        }
    }
}

#[derive(Deserialize)]
struct DiscoveryRecord {
    contract: Option<serde_json::Value>,
    #[serde(rename = "ownerLineage")]
    owner_lineage: Option<String>,
    #[serde(rename = "sessionId")]
    session_id: Option<String>,
    generation: Option<String>,
    endpoint: Option<String>,
}

fn current_euid() -> u32 {
    // SAFETY: POSIX geteuid has no preconditions and always returns the calling process's EUID.
    unsafe { geteuid() }
}

pub fn validate_socket_endpoint(endpoint: &str) -> Result<(), ClientError> {
    if !endpoint.starts_with('/') || endpoint.len() >= MAX_SOCKET_BYTES || endpoint.contains('\0') {
        return Err(ClientError::Unavailable(
            "Instance selection must be an absolute socket endpoint shorter than 104 bytes".into(),
        ));
    }
    Ok(())
}

pub fn read_discovery_endpoint(path_str: &str) -> Result<String, ClientError> {
    if !path_str.starts_with('/') || path_str.len() > MAX_PATH_BYTES || path_str.contains('\0') {
        return Err(ClientError::Unavailable(
            "SSH agent discovery path is invalid; bridge is unavailable".into(),
        ));
    }
    let path = Path::new(path_str);
    let euid = current_euid();

    let parent = path.parent().ok_or_else(|| {
        ClientError::Unavailable("SSH agent discovery directory is invalid".into())
    })?;
    let parent_meta = fs::symlink_metadata(parent).map_err(|_| {
        ClientError::Unavailable(
            "SSH agent bridge is unavailable; reconnect or enable Agent Access in Settings > Extensions"
                .into(),
        )
    })?;
    if parent_meta.file_type().is_symlink()
        || !parent_meta.is_dir()
        || parent_meta.uid() != euid
        || (parent_meta.mode() & 0o7777) != 0o700
    {
        return Err(ClientError::Unavailable(
            "SSH agent discovery directory failed ownership or 0700 permission verification".into(),
        ));
    }

    let lmeta = fs::symlink_metadata(path).map_err(|_| {
        ClientError::Unavailable(
            "SSH agent bridge is unavailable; reconnect or enable Agent Access in Settings > Extensions"
                .into(),
        )
    })?;
    if lmeta.file_type().is_symlink()
        || !lmeta.is_file()
        || lmeta.uid() != euid
        || (lmeta.mode() & 0o7777) != 0o600
        || lmeta.len() > MAX_DISCOVERY_BYTES as u64
    {
        return Err(ClientError::Unavailable(
            "SSH agent discovery file failed safety, ownership, mode, or size verification".into(),
        ));
    }

    let file = File::open(path).map_err(|_| {
        ClientError::Unavailable(
            "SSH agent bridge is unavailable; discovery file could not be opened".into(),
        )
    })?;
    let fmeta = file.metadata().map_err(|_| {
        ClientError::Unavailable("SSH agent discovery file metadata could not be verified".into())
    })?;
    if !fmeta.is_file()
        || fmeta.dev() != lmeta.dev()
        || fmeta.ino() != lmeta.ino()
        || fmeta.uid() != euid
        || (fmeta.mode() & 0o7777) != 0o600
        || fmeta.len() > MAX_DISCOVERY_BYTES as u64
    {
        return Err(ClientError::Unavailable(
            "SSH agent discovery file changed or failed verification; request was not sent".into(),
        ));
    }

    let mut bytes = Vec::new();
    file.take((MAX_DISCOVERY_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|_| ClientError::Unavailable("Could not read SSH agent discovery file".into()))?;
    if bytes.len() > MAX_DISCOVERY_BYTES {
        return Err(ClientError::Unavailable(
            "SSH agent discovery file exceeds its 4 KiB bound".into(),
        ));
    }

    let record: DiscoveryRecord = serde_json::from_slice(&bytes).map_err(|_| {
        ClientError::Unavailable("SSH agent discovery file is malformed; bridge unavailable".into())
    })?;

    match record.contract.as_ref().and_then(|v| v.as_str()) {
        Some(CONTRACT) => {}
        Some(_) => {
            return Err(ClientError::Incompatible(format!(
                "Incompatible hvir-agent bridge contract; this client supports contract {CONTRACT}. Restart the terminal or update hvir-agent"
            )));
        }
        None => {
            return Err(ClientError::Unavailable(
                "SSH agent discovery file is missing a valid contract version".into(),
            ));
        }
    }

    let valid_token = |value: Option<&str>| -> bool {
        matches!(value, Some(s) if !s.is_empty() && s.len() <= MAX_FIELD_BYTES && !s.contains('\0'))
    };
    if !valid_token(record.owner_lineage.as_deref())
        || !valid_token(record.session_id.as_deref())
        || !valid_token(record.generation.as_deref())
    {
        return Err(ClientError::Unavailable(
            "SSH agent discovery file is missing required session ownership metadata".into(),
        ));
    }

    let endpoint = record.endpoint.unwrap_or_default();
    if endpoint.is_empty() {
        return Err(ClientError::Unavailable(
            "SSH agent bridge is unavailable; reconnect or enable Agent Access in Settings > Extensions"
                .into(),
        ));
    }
    validate_socket_endpoint(&endpoint)?;
    Ok(endpoint)
}

pub fn resolve_endpoint(
    argv: &[String],
    discovery_path: Option<String>,
    inherited_endpoint: Option<String>,
) -> Result<(String, bool), ClientError> {
    let mut explicit = None;
    let mut index = 0;
    while index < argv.len() {
        if argv[index] == "--instance" {
            index += 1;
            explicit = Some(
                argv.get(index)
                    .ok_or_else(|| ClientError::Unavailable("Missing --instance endpoint".into()))?
                    .clone(),
            );
        } else if let Some(value) = argv[index].strip_prefix("--instance=") {
            explicit = Some(value.to_owned());
        }
        index += 1;
    }

    if let Some(target) = explicit {
        validate_socket_endpoint(&target)?;
        let matches_inherited = inherited_endpoint.as_deref() == Some(target.as_str());
        return Ok((target, matches_inherited));
    }

    if let Some(discovery) = discovery_path {
        let endpoint = read_discovery_endpoint(&discovery)?;
        return Ok((endpoint, true));
    }

    let endpoint = inherited_endpoint.ok_or_else(|| {
        ClientError::Unavailable(
            "No hvir SSH endpoint; use an hvir terminal or select --instance".into(),
        )
    })?;
    validate_socket_endpoint(&endpoint)?;
    Ok((endpoint, true))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{symlink, PermissionsExt};
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    fn temp_private_dir() -> std::path::PathBuf {
        let id = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir =
            std::env::temp_dir().join(format!("hvir-agent-disc-{}-{}", std::process::id(), id));
        fs::create_dir_all(&dir).unwrap();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
        dir
    }

    fn write_private(path: &Path, content: &str, mode: u32) {
        fs::write(path, content).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
    }

    #[test]
    fn resolves_valid_private_discovery_pointer() {
        let dir = temp_private_dir();
        let file = dir.join("sess-1");
        write_private(
            &file,
            r#"{"contract":"1.0","ownerLineage":"lin-1","sessionId":"sess-1","generation":"g1","endpoint":"/tmp/hvir-1/a.sock"}"#,
            0o600,
        );
        let result = resolve_endpoint(&[], Some(file.to_string_lossy().into_owned()), None);
        assert_eq!(result.unwrap(), ("/tmp/hvir-1/a.sock".into(), true));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn fails_closed_on_missing_symlink_bad_mode_oversized_or_malformed_discovery() {
        let dir = temp_private_dir();

        // Missing file
        let missing = dir.join("missing");
        assert!(matches!(
            read_discovery_endpoint(&missing.to_string_lossy()),
            Err(ClientError::Unavailable(_))
        ));

        // Symlink file
        let target = dir.join("real");
        write_private(
            &target,
            r#"{"contract":"1.0","ownerLineage":"lin-1","sessionId":"s","generation":"g","endpoint":"/tmp/a.sock"}"#,
            0o600,
        );
        let link = dir.join("link");
        symlink(&target, &link).unwrap();
        assert!(matches!(
            read_discovery_endpoint(&link.to_string_lossy()),
            Err(ClientError::Unavailable(_))
        ));

        // Wrong mode (0644)
        let loose = dir.join("loose");
        write_private(
            &loose,
            r#"{"contract":"1.0","ownerLineage":"lin-1","sessionId":"s","generation":"g","endpoint":"/tmp/a.sock"}"#,
            0o644,
        );
        assert!(matches!(
            read_discovery_endpoint(&loose.to_string_lossy()),
            Err(ClientError::Unavailable(_))
        ));

        // Oversized (> 4096)
        let big = dir.join("big");
        write_private(&big, &" ".repeat(MAX_DISCOVERY_BYTES + 1), 0o600);
        assert!(matches!(
            read_discovery_endpoint(&big.to_string_lossy()),
            Err(ClientError::Unavailable(_))
        ));

        // Malformed JSON
        let bad = dir.join("bad");
        write_private(&bad, "{not-json", 0o600);
        assert!(matches!(
            read_discovery_endpoint(&bad.to_string_lossy()),
            Err(ClientError::Unavailable(_))
        ));

        // Bad parent dir mode (0755)
        let bad_dir = temp_private_dir();
        let file = bad_dir.join("s");
        write_private(
            &file,
            r#"{"contract":"1.0","ownerLineage":"lin-1","sessionId":"s","generation":"g","endpoint":"/tmp/a.sock"}"#,
            0o600,
        );
        fs::set_permissions(&bad_dir, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(matches!(
            read_discovery_endpoint(&file.to_string_lossy()),
            Err(ClientError::Unavailable(_))
        ));

        // Special permission bits on discovery file (sticky 0o1600 / setgid 0o2600) fail closed
        for special_mode in [0o1600, 0o2600] {
            let special = dir.join(format!("special-{special_mode:o}"));
            write_private(
                &special,
                r#"{"contract":"1.0","ownerLineage":"lin-1","sessionId":"s","generation":"g","endpoint":"/tmp/a.sock"}"#,
                special_mode,
            );
            assert!(matches!(
                read_discovery_endpoint(&special.to_string_lossy()),
                Err(ClientError::Unavailable(_))
            ));
        }

        // Special permission bits on parent directory (0o1700) fail closed
        let sticky_dir = temp_private_dir();
        let sticky_file = sticky_dir.join("s");
        write_private(
            &sticky_file,
            r#"{"contract":"1.0","ownerLineage":"lin-1","sessionId":"s","generation":"g","endpoint":"/tmp/a.sock"}"#,
            0o600,
        );
        fs::set_permissions(&sticky_dir, fs::Permissions::from_mode(0o1700)).unwrap();
        assert!(matches!(
            read_discovery_endpoint(&sticky_file.to_string_lossy()),
            Err(ClientError::Unavailable(_))
        ));

        fs::remove_dir_all(&dir).unwrap();
        fs::remove_dir_all(&bad_dir).unwrap();
        fs::remove_dir_all(&sticky_dir).unwrap();
    }

    #[test]
    fn reports_bounded_incompatibility_for_mismatched_discovery_contract() {
        let dir = temp_private_dir();
        let file = dir.join("future");
        write_private(
            &file,
            r#"{"contract":"2.0","ownerLineage":"lin-1","sessionId":"s","generation":"g","endpoint":"/tmp/a.sock"}"#,
            0o600,
        );
        let err = read_discovery_endpoint(&file.to_string_lossy()).unwrap_err();
        assert_eq!(err.code(), "incompatible-client");
        assert!(err.message().contains("contract 1.0"));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn explicit_instance_overrides_discovery_without_inheriting_defaults() {
        let dir = temp_private_dir();
        let file = dir.join("s");
        write_private(
            &file,
            r#"{"contract":"1.0","ownerLineage":"lin-1","sessionId":"s","generation":"g","endpoint":"/tmp/a.sock"}"#,
            0o600,
        );
        let argv = vec![
            "workspaces".into(),
            "--instance".into(),
            "/other.sock".into(),
        ];
        let resolved = resolve_endpoint(
            &argv,
            Some(file.to_string_lossy().into_owned()),
            Some("/terminal.sock".into()),
        )
        .unwrap();
        assert_eq!(resolved, ("/other.sock".into(), false));
        fs::remove_dir_all(&dir).unwrap();
    }
}
