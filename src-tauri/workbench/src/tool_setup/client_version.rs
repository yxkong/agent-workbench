use super::{safe_error, Result};

// Desktop's public version (e.g. 4.23118.0.0) is not SemVer. Compare
// numeric components without losing its fourth component. CLI tools use
// SemVer, including prerelease precedence at the lower compatibility bound.
pub fn parse(tool: &str, raw: &str) -> Result<[u64; 4]> {
    if tool != "claude-desktop" {
        let v = semver::Version::parse(raw).map_err(|_| safe_error("CLIENT_VERSION_UNKNOWN"))?;
        return Ok([v.major, v.minor, v.patch, 0]);
    }
    let parts: Vec<_> = raw.split('.').collect();
    if !(3..=4).contains(&parts.len()) {
        return Err(safe_error("CLIENT_VERSION_UNKNOWN"));
    }
    let mut version = [0; 4];
    for (i, part) in parts.iter().enumerate() {
        if part.is_empty()
            || !part.bytes().all(|b| b.is_ascii_digit())
            || (part.len() > 1 && part.starts_with('0'))
        {
            return Err(safe_error("CLIENT_VERSION_UNKNOWN"));
        }
        version[i] = part
            .parse()
            .map_err(|_| safe_error("CLIENT_VERSION_UNKNOWN"))?;
    }
    Ok(version)
}
