//! Provider-neutral local tool configuration primitives.
//!
//! Pulse retains account-bound Key issuance, audit receipts and feed URLs;
//! base hosts and Pulse share these file, process, JSON and template checks.

pub mod client_version;
pub mod detect;
pub mod files;
pub mod strict_json;
pub mod templates;

pub use strict_json::StrictJsonError as Error;
pub type Result<T> = std::result::Result<T, Error>;

pub fn safe_error(code: &str) -> Error {
    Error(code.into())
}
pub fn digest(raw: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(raw))
}
