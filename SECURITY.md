# Security Policy

This policy covers the Chama application: the web/PWA client, desktop (Tauri) and Android (Capacitor) shells, the Nostr escrow protocol, the native Fedimint bridge, and the release/watcher tooling in this repository.

Vulnerabilities specific to the StartOS packaging wrapper (container configuration, StartOS scripts, or `.s9pk` metadata) are covered by [`Start9-Community/chama-startos`](https://github.com/Start9-Community/chama-startos/blob/master/SECURITY.md), which routes reports to the same maintainer.

## Reporting a vulnerability

Please report security vulnerabilities privately — never in a public issue, pull request, or discussion:

- **GitHub Private Vulnerability Reporting:** [Open a private security advisory](https://github.com/jesuspirate/chama/security/advisories/new)
- **Email:** [getchama@proton.me](mailto:getchama@proton.me)
- **OpenPGP key:**
  - Fingerprint: `0CCF412F47859431BDB2C1F1489728C34DF7C33D`
  - Public key: [`chama-release-pgp-key.asc`](https://github.com/jesuspirate/chama/releases/latest/download/chama-release-pgp-key.asc)

Please include:

- The Chama version and platform (web/PWA, Tauri desktop, Android APK, or StartOS package version).
- What an attacker gains, and what access or prerequisites they need.
- Steps to reproduce or a proof of concept.
- Whether you would like credit in the release notes, and the name or handle to use.

## Supported versions

Security fixes are released on the latest `vX.Y.Z` release line from `main`.
