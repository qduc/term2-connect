# Term2 Connect

Use Node 24 and `npm ci --include=dev`. Work on a branch, preserve unrelated edits,
and run `npm run verify` for standalone changes. For host or browser changes run
`npm run verify:local` with the trusted sibling Term2 build described in README.md.
Keep privileged NAT fixtures in their disposable namespaces. Do not change the host network.

Keep the agent runtime, grant decisions, machine private keys and native WebRTC
on the host. No general-purpose RPC proxy or public access to the owner BFF. Test
with isolated homes and scripted providers. Never log credentials, SDP or message
contents in infrastructure logs. Update LOCAL-CONTROL.md when changing the boundary.
Do not deploy, modify DNS, activate services or publish packages without approval.
