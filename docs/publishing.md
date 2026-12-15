# Publishing Agentex

The source repository is `treyhuffine/agentex`. The published package names stay
`@agentex/agent`, `@agentex/gateway`, `@agentex/github` and `@agentex/workspace`.
Existing package installations need no changes.

## Trusted publishing after the GitHub transfer

In each package's npm settings, add a GitHub Actions trusted publisher with:

| Setting | Value |
| --- | --- |
| Owner | `treyhuffine` |
| Repository | `agentex` |
| Workflow file | `publish.yml` |
| Environment | `npm-publish` |

Keep these values identical across all four packages. The workflow requests an
OIDC identity instead of using an npm token. Each package's `repository.url`
must match `git+https://github.com/treyhuffine/agentex.git` for provenance.
Keep the `npm-publish` GitHub environment when transferring the repository.

Configure the new publisher before the next release. Remove the old
`dynamismlabs/agentex` publisher after the new identity has published successfully.
Changing metadata alone does not bump a version or republish an existing package.
Publish the next intended version through `.github/workflows/publish.yml`.

Before a release, run `pnpm -r build`, `pnpm -r typecheck` and the changed
package's tests. Existing GitHub links redirect after the transfer. Do not
recreate `dynamismlabs/agentex`, which would remove those redirects.
