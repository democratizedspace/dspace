# Outage: Staging Chat relay reservation mismatch

## Incident metadata

- **Date**: 2026-12-05 (UTC)
- **Severity**: minimal (staging only)
- **Status**: Open; staging recovery not yet verified
- **Component**: DSPACE staging Chat with the token.place API v1 relay
- **Incident ID**: `2026-12-05-staging-chat-reservation-mismatch`

## Impact and detection

A manual DSPACE v3.1.0 release check sent a real Chat request from staging to the staging
token.place relay. The relay returned HTTP 409 (`invalid_reservation`) before inference.
Staging was on Helm revision 35, chart 3.1.4, and DSPACE build `1999e6b`. The rollout,
public build identity, and intercepted browser smoke had all passed; the latter did not exercise
relay admission. The observed impact was limited to this staging Chat flow. No production impact
was observed. The first affected request and the overall frequency of failures are unknown.

## Root cause

The source history points to a cross-project compatibility break, not a recent DSPACE
selection regression:

- [DSPACE's original June client](https://github.com/democratizedspace/dspace/commit/0f8fb8d51d0f6ec96a08fcf6da246a8cbd0279ee)
  selected the compute node before creating the request identity. The relay at the time
  queued the encrypted request to the still-registered, client-selected node.
- [token.place #1708](https://github.com/futuroptimist/token.place/pull/1708) changed relay
  admission to use a reservation. Discovery without a request identity no longer returns
  a usable reservation; if submission has no reservation, the relay selects a node again
  and rejects the request if it selects a different node. That behavior is present in the
  [revision verified in staging](https://github.com/futuroptimist/token.place/blob/5e190f5c6ff66e9c05934a0e2ce2c1a440b9ea49/relay.py).
- [DSPACE #4849](https://github.com/democratizedspace/dspace/pull/4849) updated retrieval and
  cleanup, not the earlier selection and submission flow. The
  [staging client](https://github.com/democratizedspace/dspace/blob/1999e6b5b4f4e4198672999744b7e9e4e2f8fda8/frontend/src/utils/tokenPlace.js#L1109-L1135)
  still encrypted for the node returned by discovery without carrying a reservation into
  submission.

This code path explains the observed 409. The exact relay state at rejection was not captured,
so the source trace is not a request-level proof. No Cloudflare configuration change is indicated.

## Recovery and follow-up

Carry the same request identity and reservation from selection through encrypted submission.
Keep the cancellation credential out of URLs and retain the existing ciphertext-only boundary.
Qualify the body-based relay endpoint in staging before rolling out its DSPACE client. Keep this incident open and the production
cutover on hold until an approved staging rollout passes a real Chat request and the remaining
[staging checks](../docs/qa/v3.1-staging-run-sheet.md).
