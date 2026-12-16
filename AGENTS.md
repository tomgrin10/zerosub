# zerosub (Tom's fork): the `integration` branch

`integration` is what runs live: the latest upstream `kapybara-org/zerosub` release plus Tom's upstream PRs that
upstream hasn't released yet. Each change here is also opened upstream; drop it once upstream releases it.

## Invariants

- **The client bundle never lists the host's agents or workspaces when the app opens.** It reads Paseo's own client
  state (`useAgent`, `useWorkspace`, the host's composer pill items) inside the components that need it. Data the
  snapshot lacks is fetched lazily for the one agent whose UI needs it; a full listing opens only while the UI that
  needs it is shown, and closes with it. Only an older app without composer pill items keeps the account button's
  listing (`contributeListedPills` in `client/pills.ts`). Tests: "sends no agent or workspace listing when the app
  opens" in `client/pill-item.test.ts`.
