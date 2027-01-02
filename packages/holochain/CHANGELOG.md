# Changelog

## Unreleased

Additive. Pairs with Flowsta Vault 2.0; an earlier Vault has no teams and answers the new call with an error.

### Added
- **`read` and `contribute` on each team from `getFlowstaTeams`**: whether the team's agreement lets the person read what the team keeps, and add to it.
- **`getFlowstaTeams(options?)`**: the person's teams that use your app, from their Vault. For each: the team's id and name, the roles the person holds, what the team's agreement lets them do in your app (`can`, each `do` or `ask`), and which of your app's tools are paused. Only teams that added your app, never who else is in a team. The Vault asks the person once.
- **`getFlowstaTeamSpace({ team })`**: a team's space for your app: a network seed and a 32-byte key that every member's Vault makes the same and that no one outside the team, and no other app, can make. `generation` goes up when the team moves to a new home, as it does after someone is removed. `NoSuchTeamError` (`no_such_team`) when the person is in no such team that uses your app.
- **`checkFlowstaTeam({ team, who })`** and `memberCanInTeam(checked, did, power)`: ask the person's Vault about identities your app met in a team's space: whether each is in the team, as a person or an AI, and what they may do in your app. For checking what someone else wrote before your app shows or counts it. The Vault answers only about the identities named.
- **`couldInFlowstaTeam({ team, records })`**: could the author of something make it when they made it? So what someone made stays when they leave the team, or may make no more. Your app signs `point` (new on `checkFlowstaTeam`) and `generation` into what a person makes, and the Vault reads the team's history at that point: `yes`, `no`, or `not_known` yet. `getFlowstaTeamSpace` also gives `started`, the point the space began at.
- **`space` on what `getFlowstaTeamSpace` gives**: the space's own name. Keep one network for each.
- **`getFlowstaTeamsLeft({ copies?, shared? })`**, `handOverFlowstaTeamCopy({ team, data })`, `flowstaTeamRemoved({ team, spaces, count? })` and `mayRemoveTeamData(left)`: once the person is no longer in a team, their Vault says what to do with what your app holds of it: wait, hand over a copy of what they added, or remove it. Every answer is signed by the person's device for your app and this call and counts for five minutes; the calls check that and throw `TeamAnswerNotSignedError` when it does not hold.
- **`noteTeamSpace(holders, space, identity?)`** and **`strikeTeamSpaces(holders, left)`**: two identities of one person can be in the same team, whose space has one name. Note which identities your app was given a space for; the second call gives the spaces that every one of them was told to remove.
- **`team` on `backupToVault`**: the team a save is of, so that it goes when the team's data does. `NotInTeamError` (`not_in_team`) once the person is no longer in it.
- **`sealWithFlowsta({ hash, now? })`** and **`checkFlowstaSeal({ seal })`**: a public date for something your app holds. The person's Vault seals your 32-byte hash on the identity's daily public record, which says nothing of what was sealed or for which app; any Vault checks the seal later and says who sealed it and when. The Vault asks the person once.
- `openVaultTeams(team?)` and `vaultTeamsLink(team?)`: open the Vault on New team, or on a team's "Add an app".
- `canInTeam(team, power)`: true when the person may do it now (held, team not ended, tool not paused).
- `NoTeamPowersError` (`no_team_powers`): the app's registration declares nothing for teams.

### Changed
- `UserDeniedError` takes an optional message; `getFlowstaTeams` throws it with its own.

## [3.12.0] - 2026-11-17

Additive. Nothing changes for a browser page or a webview window.

### Added
- **`setVaultOrigin(origin)` and `getVaultOrigin()`**, for programs that are not a page (Node, an Electron main process, a command-line tool). Such a program sends no origin by itself, and the Vault keeps and finds a connection by its origin. Set the origin registered for the app once at startup and every request to the Vault carries it. Without it a request to connect is refused by the Vault before any dialog (`VaultRequestRefusedError`, `origin_required`); earlier Vaults made a connection that no later call could use.

### Changed
- `VaultRequestRefusedError` with `origin_required` now also covers that refusal, and its default message says to call `setVaultOrigin`.


## [3.11.0] - 2026-11-16

Additive. Pairs with a Flowsta Vault that issues link tokens; an older Vault issues none and every call behaves as in 3.10.3.

### Added
- **Link token.** `linkFlowstaIdentity` asks the Vault for a link that answers to a private token (`require_link_token: true`), stores the token the Vault returns (`localStorage` key `flowsta:vault-link-token:<clientId>:<localAgentPubKey>`, memory where there is no `localStorage`) and returns it as `linkToken`. Every later Vault call presents it (`link_token` in the body of a POST, in the query string of a GET) together with `client_id`, so an app is told apart from other apps that share its origin, as desktop apps on the same webview scheme do. No code needed.
- `getVaultLinkToken(clientId, localAgentPubKey?)`, `setVaultLinkToken(clientId, localAgentPubKey, token)`, `clearVaultLinkToken(clientId, localAgentPubKey?)` for apps that keep the token outside the webview, and `selectVaultLink(clientId, localAgentPubKey)` for apps with more than one install key. `reconnectIdentity` selects the key it reconnected.
- Optional `localAgentPubKey` on `backupToVault`, `retrieveFromVault`, `restoreFromVault`, `startAutoBackup`, `wouldOverwriteNonEmptyBackup`, `signDocument`, `getAppSecret` and `getAppNetworkSecret`; optional `clientId` on `getAppSecret` and `revokeFlowstaIdentity`; optional second argument `{ clientId, localAgentPubKey? }` on `listVaultBackups` and `getVaultStatus`. All existing calls work unchanged.
- Errors: `LinkTokenError` (`invalid_link_token`: the Vault no longer knows the token, and the SDK forgets it so the next link starts clean; `link_token_required`: the link needs a token the app does not hold), `AppAmbiguousError` (`app_ambiguous`), `OriginNotRegisteredError` (`origin_not_registered`, from `linkFlowstaIdentity`), `VaultRequestRefusedError` (`not_addressed_here`, `origin_required`). All extend `FlowstaHolochainError` with the Vault's code, so a `catch` that reads `error.code` keeps working.

### Changed
- `revokeFlowstaIdentity` waits up to 10 seconds for the Vault's answer (was 3) and returns `{ reachable, removed }`: `reachable` is false when no Vault answered, `removed` says whether the Vault removed the link (from the answer's `removed`; from `success` on an older Vault). It presents the link token and `client_id`, and forgets the token once the link is removed. `success` is still returned and equals `removed`. Tell the person what happened: "Disconnected", or "Disconnected here. Your Vault was not reachable and still lists this app."
- `getFlowstaLinkStatus` answers `unlinked` (not `offline`) when the Vault refuses the app's link token: the link cannot be used from this app and linking again is the cure.
- `getAppSecret` and `listVaultBackups` send `client_id` when the app has linked through this SDK.
- `wouldOverwriteNonEmptyBackup` (and so `backupToVault`) throws `LinkTokenError` when the Vault refuses the link token, where any refusal used to read as "would overwrite".


## [3.10.3] - 2026-10-19

### Fixed
- `keepRegistered` reports a stalled registration only against the server the conductor was configured with. On the other servers in `servers` (open fallbacks) the conductor never registers, so the keeper's registrations there are extra reach, counted in `RendezvousRound.registeredElsewhere` and said once per server; 3.10.2 and earlier reported "the conductor's own registration did not reach the server" for them every few minutes. New `KeepRegisteredConfig.conductorServer` names the conductor's server when it is not the first in `servers` (the first was down at launch); `isConductorsRendezvous` is the rule.

## [3.10.2] - 2026-10-19

### Fixed
- `keepRegistered` registers each note once (as the conductor itself does) instead of every round until the server lists it, and treats a listing at the server's cap (32 notes per network, `RENDEZVOUS_LISTING_CAP`) as no evidence of a stall: in a network with more agents than that, a note is simply evicted. 3.10.0 and 3.10.1 re-registered every minute in such a network and reported a stall. `RendezvousRound.registeredBlind` counts those registrations.

## [3.10.1] - 2026-10-19

README and comments only: the package's documentation is written for third-party developers and no longer names Flowsta's other products as examples. No code change from 3.10.0.

## [3.10.0] - 2026-10-19

Additive. Needs no Vault change.

### Added
- `keepRegistered({ adminWebsocket, servers, intervalMs?, firstDelayMs?, log? })` - keeps this device's agents listed on the bootstrap server(s) you name and hands the conductor listed peers it has not heard of, once a minute, when the conductor's own registration has stalled. Why: in Holochain 0.6 (kitsune2 0.4.x) a device that is awake and cut off for more than 3 minutes across a note re-sign is never listed again until the conductor restarts, and a request caught by a sleep never times out. Measured 2026-10-19; what Flowsta's own apps ship. Works with any bootstrap server: Holochain's, your own, or Flowsta's for a registered app.
- `parseRendezvousNote`, `rendezvousIdCore`, `notesToRegister`, `notesToFeed` - the pieces, exported for apps that want their own loop.

### Documented
- Where a Holochain app's devices meet is the conductor's `network:` config, not the SDK: the README's multi-device section now says so, and what Flowsta's bootstrap is and is not.

## [3.9.0] - 2026-10-15

### Added
- `localAgentPubKey` on `authenticateWithVault` and `openWebSignedIn`: the install key the app linked with, sent as `app_agent_pub_key`. Vault 1.6.1+ signs silently for a remembered non-browser origin only when it matches the link; otherwise the dialog shows.
- `openWebSignedIn({ clientId, redirectUri, scopes?, apiUrl?, openUrl? })` - the desktop-to-web hand-off. A desktop app that already holds the person's identity through the Flowsta Vault opens its companion web app signed in: the API's challenge for the web client, signed by the Vault over loopback (a linked app may sign for its own or its declared companion client - Vault 1.6.1+), the API's session, then the OAuth authorize step as a Bearer. Returns the web app's callback URL with the code, and the PKCE verifier and state in the URL fragment, which never reaches a server. The browser never has to find the Vault. `consentRequired` is true when the API wants the consent page seen once (a client not yet authorised): the URL is then the login page with the same PKCE pair.

## 3.8.0

Not published to npm: these additions first shipped in 3.9.0.

Additive. Pairs with Flowsta Vault 1.6.1; older Vaults answer the new call with "not available" and ignore the new option.

- `getAppSecret({ label })`: a 32-byte secret for this app and label that is the same on every one of the person's devices - the Vault derives it from the identity seed, scoped to the app. `null` on an older Vault.
- `getAppNetworkSecret({ clientId, appName, label? })`: one private-network secret per identity per app, in an order that never changes a secret an identity already has (this device's backup, another device's, the derived one, a random one written to the slot). Use it as the DNA's `network_seed` so an app installed on several devices with the same identity shares one private network.
- `retrieveFromVault({ across: 'devices', device })`: the copy held from one named device (an id from `listVaultBackups().otherDevices`) instead of the newest - to read every sibling's copy of a per-device label.

## 3.7.0

Additive. Pairs with Flowsta Vault 1.6.0, where a person's identity can live on several devices; older Vaults ignore the new option and omit the new fields.

- `retrieveFromVault({ across: 'devices' })` returns the newest backup with that label on any of the person's devices, and `fromDevice` says which device wrote it (`null` for this one). Without the option the call returns this device's own backup, as before: an app on a second device starts as a fresh install there.
- `listVaultBackups` returns `otherDevices` (for each other device, the labels it holds for this app) when there are any.

## 3.6.1

- `signDocument`: an `identity_mismatch` refusal now carries the Vault's description as the error message and the bound identity as `expected` (3.6.0 put the description in `expected`).
- JSDoc: `ipcUrl` defaults describe the 3.4.0 resolver (probe 27777-27779) instead of a single port.

## 3.6.0

- `signDocument` publishes the signature to the Sign It network from the person's own device when the app is bound to an identity (it linked through `linkFlowstaIdentity`). Before 3.6.0 the SDK never asked the Vault to publish, so every SDK-made signature stayed local with `actionHash: null` and could not be verified. New option `publish` (default: bound), new result field `published`, new errors `PublishForbiddenError` (`tier_forbidden`: only Flowsta pages and linked apps may publish) and `QuotaExceededError` (`quota_exceeded`); `IdentityMismatchError` is now thrown from `signDocument` too.
- Backups: the documented default label `latest` is applied when no label is given (`backupToVault`, `retrieveFromVault`, `restoreFromVault`, `startAutoBackup` entries). Before, an unlabeled write produced a new snapshot each time and restore relied on the Vault picking the newest.
- `getVaultStatus` returns `did` (the Permanent ID) when the Vault reports it.
- `SigningDnaNotInstalledError` is deprecated: the Vault never emits that code, so it was never thrown. Removed in 4.0.

## 3.5.0

Additive. Pairs with Flowsta Vault 1.5.0 (the identity switcher); older Vaults simply omit the new fields.

- `getVaultStatus` returns `activeIdentity` (the identity the Vault holds, unlocked OR locked), `identityEpoch` (counts every identity change on that device) and `instanceId` (the answering Vault process).
- `resolveVaultUrl` ranks a locked Vault that holds the identity this app is bound to above an unlocked Vault holding someone else: loopback ports are shared by every user account on a computer, and the unlocked one may not be this person's.
- `onIdentityChanged` compares `identityEpoch` when the Vault reports it: A→B→A between two polls is still a change, and a switch is seen through a locked Vault. Key comparison stays for older Vaults.
- `getFlowstaLinkStatus` and `listVaultBackups` send `expected_identity` in the query string when the app is bound, like the POST calls send it in the body; a Vault under a different identity refuses them (1.5.0 checks GET queries too).

## 3.4.0

Additive. Groundwork for Vault 1.5.0 (the identity switcher); works with every 1.x Vault.

- `resolveVaultUrl` probes 27777-27779 in parallel on every call and picks the best answer: unlocked under the identity this app is bound to, then unlocked, then initialized, then any - the first port that answered used to win, so a locked (or another OS user's) Vault on 27777 hid the right one on 27778.
- `signDocument` and `authenticateWithVault` send `expected_identity` like the backup calls have since 3.0.0; a Vault under a different identity refuses them instead of signing as the wrong person.
- `onIdentityChanged` starts from the bound identity, so an app that opens against a Vault already switched hears about it on the first tick.
- `getVaultIdentity()` - the unlocked agent key or null, one status read.
- `reconnectIdentity({ clientId, localAgentPubKey })` - after a switch: rebinds silently when the new identity already holds a link for this app, or answers `approval_needed` so the app runs `linkFlowstaIdentity`; `locked` / `offline` leave the binding alone.

## 3.3.0

Additive.

- `partitionKeyFor(agentPubKey)` - the folder-safe key the Flowsta apps use to keep one identity's data apart from another's (first 16 hex chars of SHA-256 over the agent key's 39 raw bytes; the same for the base64url and base58 spellings, and the same key the Vault and ProofPoll use for their own per-identity folders). `PARTITION_KEY_LENGTH` exported. Use it to name per-identity storage instead of writing the agent key into a name.
- `getBoundIdentity()` is documented as what it always was: one slot per origin, the identity the app operates under now, overwritten by the next `linkFlowstaIdentity`. Apps holding data for several identities key that data by `partitionKeyFor` and treat the binding as the pointer to the active one.
- The `expected_identity` comment in `backupToVault` no longer calls the Vault's gate forward-compatible: the Vault (1.3.0+) refuses a write under a different active identity server-side.

## 3.2.0

Additive; pairs with Flowsta Vault 1.3.0 (older Vaults simply omit the new fields).

- `authenticateWithVault` takes `clientId` + `scopes`. With `scopes: ['email']` the Vault's sign-in dialog shows the user the address that will be shared and states that your app receives it as text it can keep; if they allow, the result carries `email` + `emailVerified: true`, and the Vault files the same grant with Flowsta so `/oauth/userinfo` agrees. Only a verified address is ever offered; scopes your app is not registered for are ignored.
- `getVaultStatus` returns `email` / `emailVerified` for a linked app holding such a grant.
- `revokeFlowstaIdentity` and `checkFlowstaLinkStatus` sweep ports 27777-27779 like every other call instead of assuming 27777; `authenticateWithVault` waits up to 125 s, past the Vault's unlock hold plus its 60 s dialog.
- `listVaultBackups` entries carry `labels` - every label the app has stored - so an app can reconcile its index against the Vault in one call.

## 3.1.0

- Browser-blocked is no longer mistaken for not-running. Chrome 142+ gates a public page's requests to `127.0.0.1` behind a Local Network Access permission, and a denial used to look exactly like an absent Vault. `getVaultStatus` now returns `blocked: true` in that case, `requireUnlockedVault` (so `signDocument`, `authenticateWithVault`, `linkFlowstaIdentity`, backups) throws the new `VaultBlockedError` (`vault_blocked`) instead of `VaultNotFoundError`, and `loopbackPermissionState()` is exported for apps that want to explain the prompt up front.
- Vault probes declare `targetAddressSpace: 'loopback'` so https pages stay exempt from mixed-content checks under Chrome's rules.
- README gains a verified browser-reach table: Firefox reaches the Vault directly (the earlier "Firefox/Safari use relay" note was wrong); Safari, Brave and phones use the relay.

## 3.0.0

**Breaking.** Wrong-identity and error states can no longer be mistaken for "no data". See [Migrating to v3](./README.md#migrating-to-v3) in the README.

- `retrieveFromVault` / `restoreFromVault` throw where they returned `null` / `{totalRecords: 0}`: unreachable Vault → `VaultNotFoundError`, locked → `VaultLockedError`, backup belonging to a different identity → `IdentityMismatchError` (new class), unreadable → `FlowstaHolochainError`. `null` / zero records now means CONFIRMED absent, nothing else.
- `backupToVault` refuses two dangerous writes by default: an empty canonical payload replacing a non-empty backup (`EmptyBackupSkippedError`; the guard moved here from `startAutoBackup`, so every write is protected - `protectNonEmpty: false` opts out), and a write while the Vault holds a different identity than the bound one (`IdentityMismatchError`).
- Identity binding: `linkFlowstaIdentity` records the Vault identity it linked with; `backupToVault`, `signDocument`, and `authenticateWithVault` refuse on a definite mismatch. New exports: `bindVaultIdentity`, `getBoundIdentity`, `clearBoundIdentity`, `agentKeysMatch`, `onIdentityChanged`.
- Port sweep: with no `ipcUrl`, calls resolve the Vault across ports 27777-27779 (`resolveVaultUrl` exported) instead of assuming 27777.

## 2.6.0

- `startAutoBackup` never replaces a non-empty Vault backup with an empty payload (`protectNonEmpty`, on by default; `EmptyBackupSkippedError` via `onError`; `wouldOverwriteNonEmptyBackup` exported for direct posts).

## 2.5.0

- Multi-cell backups (`additionalCells`); typed errors wired: `BackupTooLargeError` on the Vault's 50 MB limit, `DispatcherFailedError` on total restore failure; restore re-authoring documented.

## 2.4.x

- 2.4.4: removed vestigial lair backup fields - CAL key material is the device seed / recovery phrase; restore is recognition.
- 2.4.0: canonical-shape backups (`startAutoBackup` V2 signature with write-triggered + heartbeat backups), `restoreFromVault`, `dumpCellStateForBackup`, `buildBackupPayload`.

## 2.3.0

- Rich link status (`getFlowstaLinkStatus`), enriched `VaultStatus`.

## 2.2.0

- Sign It document signing (`signDocument`, `getSigningStatus`).
