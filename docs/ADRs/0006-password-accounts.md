# ADR 0006: Password accounts next to demo sign-in

- Status: accepted
- Date: 2026-12-22

## Context

ADR 0004 allowed demo sign-in only, which refuses to start in production, so the application could not
run as a production service at all. A hosted identity provider would add an account, a cost and a
dependency that a reviewer cannot reproduce.

## Decision

- Email and password accounts, created only by invitation. scrypt from Node's own crypto module;
  no new dependency.
- Demo sign-in and passwords are never both available. The setting that turns one on turns the other
  off, demo users cannot have a password (a database constraint), and a demo session stops working
  when the mode changes.
- The first administrator comes from a command on the server, not from a default account.
- Failed attempts are counted in the database, so the lock holds across processes and addresses.

## Consequences

- No single sign-on, second factor or password reset by email. For real customers, OpenID Connect
  should replace the login route; sessions, roles and tenant scoping stay as they are.
- Someone who forgets a password needs an administrator.
- An attacker can lock a known account for up to 15 minutes at a time. That is the price of a lock
  that does not depend on the address.
