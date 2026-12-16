CREATE TABLE accounts (
  github_id bigint PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE login_attempts (
  state_hash text PRIMARY KEY,
  verifier text NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT now() + interval '5 minutes'
);
CREATE TABLE browser_sessions (
  session_hash text PRIMARY KEY,
  owner bigint NOT NULL REFERENCES accounts(github_id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL DEFAULT now() + interval '12 hours'
);
CREATE INDEX session_expiry ON browser_sessions(expires_at);
CREATE TABLE machines (
  id uuid PRIMARY KEY,
  owner bigint NOT NULL REFERENCES accounts(github_id) ON DELETE CASCADE,
  name text NOT NULL CHECK(name ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$'),
  token_hash text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(owner,name)
);
