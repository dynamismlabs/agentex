# Publishing Agentex

The source repository is `treyhuffine/agentex`. The package names stay
`@agentex/agent`, `@agentex/gateway`, `@agentex/github` and `@agentex/workspace`.
Existing package installations need no changes.

## Trusted publishing after the GitHub transfer

In each existing package's npm settings, add a GitHub Actions trusted publisher with:

| Setting | Value |
| --- | --- |
| Owner | `treyhuffine` |
| Repository | `agentex` |
| Workflow file | `publish.yml` |
| Environment | `npm-publish` |
| Allowed actions | Enable direct publishing with `npm publish` |

Keep these values identical for every published package. The workflow requests an
OIDC identity instead of using an npm token. Each package's `repository.url`
must match `git+https://github.com/treyhuffine/agentex.git` for provenance.
Keep the `npm-publish` GitHub environment when transferring the repository.

Configure the new publisher before the next release. Remove the old
`dynamismlabs/agentex` publisher after the new identity has published successfully.
Changing metadata alone does not bump a version or republish an existing package.
Publish the next intended version through `.github/workflows/publish.yml`.

Create the new configuration when that release is ready. npm requires its first
successful publish within two days of creation. If it expires, remove that new
configuration and recreate it before the release. Do not publish an unnecessary
version to validate it. See [npm's trusted publishing documentation](https://docs.npmjs.com/trusted-publishers/).

At migration time, `@agentex/agent`, `@agentex/github` and `@agentex/workspace`
are publicly listed on npm. `@agentex/gateway` is not publicly listed. If it has
not been published yet, its first publish is a separate release task: claim the
package with an authenticated maintainer account, then add the same trusted
publisher. Do not publish or bump a package just to transfer its Git repository.

Before a release, run `pnpm -r build`, `pnpm -r typecheck` and the changed
package's tests. Existing GitHub links redirect after the transfer. Do not
recreate `dynamismlabs/agentex`, which would remove those redirects.
