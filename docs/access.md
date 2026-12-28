# Account and sample service

The local adapter runs on loopback with fictional data. Anyone using that development machine can select either fictional identity. Real sign-in and Sprite provisioning require separately verified integrations.

| Surface         | How to exercise it                                          | Isolation                                                                                                                                                         |
| --------------- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Development     | `make dev`                                                  | Editable Amara and Nadia fixtures for UI tests. Keep this service local.                                                                                          |
| Managed fixture | `HERSPACE_SURFACE=managed make dev`                         | API rehearsal for two fictional owners. The access database and each health database live separately under the configured database path with an `-access` suffix. |
| Sample only     | `HERSPACE_SURFACE=sample make dev`                          | Each visitor gets an in-memory sample, with no access to account or personal routes.                                                                              |
| Personal        | Inject an owner and device gate into the dedicated service. | The standalone launcher refuses this mode. Deployment must supply verified routing, identity and scheduler authorization.                                         |

## Sign-in and pairing

`GET /api/session` reports the surface, sample state and current session status without health records. Web mutations use a matching Origin and `X-HerSpace-Request: 1`. Once paired, include the returned scope in `X-HerSpace-Scope` for writes. A mismatched destination is a conflict. Scope only constrains routing. Access always depends on a current session.

1. The identity adapter verifies a fresh sign-in. Only the fictional adapter accepts `POST /api/identity/preview` with `persona` set to `iris` or `june`. Send its five-minute proof in `X-HerSpace-Verification`. Keep proofs in memory and out of URLs.
2. `POST /api/account/start` with an empty object reserves one environment per verified identity. Set `reconnect` to `true` to require an existing mapping. `GET /api/account/status` reports readiness and a support reference. A retry reuses the reservation. Local capacity is 16 by default. Set `HERSPACE_LOCAL_CAPACITY=0` to exercise unavailability.
3. Only a ready response to start includes a five-minute single-use `pairingToken`. Supply it with a recognizable device `name` to `POST /api/devices/pair` using the same verification. The web response sets a Secure, HttpOnly, SameSite=Strict host cookie. The registry keeps a digest. No clinical content enters this registry.
4. The 12-hour session can rotate through `POST /api/session/refresh` before expiry, up to seven days after pairing. Recovery on a new phone uses a fresh verification. Unsynced local entries cannot be recovered from the service.
5. `GET /api/devices` lists names and last use. `DELETE /api/devices/:id` requires new verification for the same owner. Removal closes streams and invalidates outstanding pairing codes. `POST /api/session/logout` revokes the current session.

A provisioning adapter must reuse the assigned environment on every attempt. The local implementation checks SQLite integrity, schema, destination binding and profile isolation before serving an owner. It refuses missing or mismatched storage on return. A scheduler request requires independent service authorization. The fixed Box policy probe is unavailable on personal routes.

## Samples

`POST /api/sample/start` accepts an optional `persona` of `amara` or `nadia`. `GET /api/sample/state` reads that visitor’s fictional records. `POST /api/sample/action` accepts exactly one `preset` from `amara`, `nadia`, `check-in`, `voice`, `message`, `movement`, `urgent` or `document`. A visitor can `POST /api/sample/reset` or `POST /api/sample/exit`. Access expires after 30 minutes. Expired samples are discarded during the next sweep. There is no transfer into an owner environment.

The service emits non-clinical error references. Avoid request-body, header and URL logging at every intermediary. Review [OWASP session management](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html), [request forgery prevention](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html) and [host cookies](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Set-Cookie) when deploying a trusted front end.

## Optional sharing

Read `GET /api/consents` or the `consents` array in the dashboard. Each decision names the recipient, purpose, fields, retention, removal options, effect of declining, version, dates and availability. To accept or withdraw, send `PUT /api/consents/:purpose` with the presented `version` and a boolean `granted`. Re-read after a conflict. A changed destination or disclosure requires review. The `consents_changed` event tells other connected clients to refresh.

| Purpose                                | Data and controls                                                                                                                                                                                                                 |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `box`                                  | Selected originals and explicitly confirmed brief copies. The connector’s broad root access exceeds the app folders. The owner and verified Box account must match on reconnect. Original files remain under the owner’s control. |
| `voice`                                | A recording submitted for Deepgram transcription and permitted reply text for playback. Muting replies is separate. Recording is unavailable in the paired fictional fixture.                                                     |
| `memory`                               | New entries and searches for Pinecone. Only authorized sources can be recalled. Withdrawal blocks access to prior derivatives.                                                                                                    |
| `model`                                | Current request and permitted context for choosing a reply from approved options. The built-in response works without this grant.                                                                                                 |
| `document-memory` and `document-model` | Separate permissions for reviewed results. Require the corresponding memory or model grant. Withdrawing that parent also withdraws its document permission.                                                                       |
| `audit`                                | Optional metadata for mode changes and visit-brief generation through WorkOS. Urgent alerts stay inside the owner environment.                                                                                                    |

`off` means declined or undecided. `waiting` means a related permission is missing. `unavailable` means configuration or reviewed terms are missing. `degraded` records a failed provider operation. `on` allows the corresponding feature. `simulated` identifies the development examples. Managed fixtures also report `fixture: true` and use no external delivery.

Provider terms must be bound to the correct environment and connection by the trusted adapter. Authorization is checked before and after gateway operations. Withdrawal stops subsequent work. It cannot undo a completed transfer. Review the recipient’s retention and removal information for any earlier copies. The service never backfills history when a grant is enabled.
