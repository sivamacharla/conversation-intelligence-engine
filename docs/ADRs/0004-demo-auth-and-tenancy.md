# ADR 0004: Demo session auth, membership roles, tenant scoping

- Status: accepted for the local demo. Replace the login method before any real deployment.
- Date: 2026-12-20

## Context

The specification asks for server-side authentication, role guards and tenant isolation, and for a
demo that runs without external identity providers or credentials.

## Decision

- **Login:** `POST /v1/auth/demo-login` takes the email of a seeded demo user. It is enabled only when
  `DEMO_LOGIN_ENABLED=true`, and the server refuses to start with it enabled when `NODE_ENV=production`.
- **Sessions:** a session token is 32 random bytes. Only its SHA-256 hash is stored, with an expiry
  and an optional revocation.
  - The browser receives it as an `httpOnly`, `SameSite=Strict` cookie.
  - API clients may send `Authorization: Bearer`.
  - Cookie-authenticated mutations must also send the header `X-CIE-Client: web`; a cross-site form
    cannot set custom headers.
- **Roles:** come from `Membership` (`admin`, `analyst`, `approver`, `viewer`) and are re-read on
  every request, so revoking a membership takes effect immediately.
- **Tenant scoping:** each session is bound to one organisation, and every query includes
  `organization_id` from the session, never from the request. A request for another tenant's
  resource returns `404`, which does not reveal that the resource exists.

## Consequences

- Swapping in OIDC later changes only the login route. The guards and tenant scoping stay as they are.
- Demo login is clearly labelled in the UI and the docs.
