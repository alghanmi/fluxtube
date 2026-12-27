// Build-time string literal injected by wrangler. Three injection sites:
//   - Production deploys: `wrangler deploy --define VERSION:'"<version>"'`,
//     run by the deploy (outside this repo) with the released version.
//   - Local `wrangler dev`: wrangler.toml `[define] VERSION = '"0.0.0-dev"'`.
//   - Tests: same wrangler.toml [define] flows through @cloudflare/vitest-plugin,
//     so test assertions see `"0.0.0-dev"`.
// The identifier is a *bare* global, not a property on `env`, because it
// describes the code, not the deployment: a build-time define cannot drift from
// the bundle it was built into.
declare const VERSION: string;
