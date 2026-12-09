// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
//! HMAC signature verification for GitHub webhooks.
//!
//! Supports SHA-256 (preferred) and SHA-1 (legacy) and uses constant-time
//! comparison to prevent timing attacks.

use hmac::{Hmac, Mac};
use sha2::Sha256;
use subtle::ConstantTimeEq;

type HmacSha256 = Hmac<Sha256>;
type HmacSha1 = Hmac<sha1::Sha1>;

/// Verify a GitHub webhook signature (`X-Hub-Signature-256` / `X-Hub-Signature`).
pub fn verify_signature(secret: &str, payload: &[u8], signature: &str) -> bool {
    if let Some(hex_sig) = signature.strip_prefix("sha256=") {
        return verify_sha256(secret, payload, hex_sig);
    }
    if let Some(hex_sig) = signature.strip_prefix("sha1=") {
        return verify_sha1(secret, payload, hex_sig);
    }
    false
}

fn verify_sha256(secret: &str, payload: &[u8], hex_signature: &str) -> bool {
    let Ok(signature_bytes) = hex::decode(hex_signature) else {
        return false;
    };
    let Ok(mut mac) = HmacSha256::new_from_slice(secret.as_bytes()) else {
        return false;
    };
    mac.update(payload);
    let expected = mac.finalize().into_bytes();
    expected.as_slice().ct_eq(&signature_bytes).into()
}

fn verify_sha1(secret: &str, payload: &[u8], hex_signature: &str) -> bool {
    let Ok(signature_bytes) = hex::decode(hex_signature) else {
        return false;
    };
    let Ok(mut mac) = HmacSha1::new_from_slice(secret.as_bytes()) else {
        return false;
    };
    mac.update(payload);
    let expected = mac.finalize().into_bytes();
    expected.as_slice().ct_eq(&signature_bytes).into()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verifies_sha256() {
        let secret = "test-secret";
        let payload = b"test payload";
        let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).unwrap();
        mac.update(payload);
        let sig = format!("sha256={}", hex::encode(mac.finalize().into_bytes()));
        assert!(verify_signature(secret, payload, &sig));
    }

    #[test]
    fn verifies_sha1() {
        let secret = "test-secret";
        let payload = b"test payload";
        let mut mac = HmacSha1::new_from_slice(secret.as_bytes()).unwrap();
        mac.update(payload);
        let sig = format!("sha1={}", hex::encode(mac.finalize().into_bytes()));
        assert!(verify_signature(secret, payload, &sig));
    }

    #[test]
    fn rejects_invalid() {
        let secret = "test-secret";
        let payload = b"test payload";
        assert!(!verify_signature(secret, payload, "sha256=invalid"));
        assert!(!verify_signature(secret, payload, "sha1=invalid"));
        assert!(!verify_signature(secret, payload, "no-prefix"));
        let mut mac = HmacSha256::new_from_slice(b"other").unwrap();
        mac.update(payload);
        let sig = format!("sha256={}", hex::encode(mac.finalize().into_bytes()));
        assert!(!verify_signature(secret, payload, &sig));
    }
}
