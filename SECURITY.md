# Security policy

This is a preview, not an audited Internet service. The SQLite mode has one trusted
owner; the GitHub-backed coordinator accepts a list of numeric account IDs or explicit
self-service signup (`GITHUB_IDS=all-github-users`). Keep development host listeners
private. Pairing grants control of a coding agent and its tools. If a browser is lost,
revoke the grant on the host and follow the session recovery steps in SELF-HOST.md.

Personal servers enrolled via `term2 --login-connect` trust the coordinator and
account rather than requiring independent device pairing. Treat the short code
as private and approve only your own computer. If access is lost, stop remote
access with `term2 --logout-connect` on the host and remove the registration
from the account before enrolling again.

Personal account connections may use optional TURN or WebSocket relays. Keep the
coordinator and the code it serves trusted. The relays handle encrypted application
traffic and can observe sizes, timing and endpoint addresses. The coordinator can
authorize a browser and deliver its code. Encryption cannot protect against a malicious
endpoint or a coordinator that abuses those privileges. Protect TURN shared secrets and
short-lived credentials, limit TURN peers, allocations and bandwidth independently, and
disable payload and signaling logs. See [connection paths](LOCAL-CONTROL.md#account-connection-paths).
Use `TERM2_CONNECT_DIRECT_ONLY=1` on the host to require direct WebRTC.

Report suspected vulnerabilities privately to the repository owner via GitHub
private vulnerability reporting when available, or request a private contact
channel without publishing details. Include the revision, affected boundary,
expected behavior and a minimal isolated reproduction. Do not share pairing keys,
raw SDP, account data, prompts, or logs containing private information.
