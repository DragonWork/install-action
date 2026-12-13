# DragonWork/install-action

[![Tests](https://img.shields.io/github/actions/workflow/status/DragonWork/install-action/ci.yml?branch=main&label=tests&logo=githubactions&logoColor=white)](https://github.com/DragonWork/install-action/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/DragonWork/install-action?color=0969da)](https://github.com/DragonWork/install-action/releases/latest)
[![License](https://img.shields.io/github/license/DragonWork/install-action)](LICENSE)

Install prebuilt CLI tools from crates.io in GitHub Actions. The installer picks the binary for your runner, verifies its SHA-256 checksum, and adds it to `PATH` for the rest of the job.

[![Search CLI tools](https://img.shields.io/badge/Search_CLI_tools_%E2%86%92-0969da?style=for-the-badge&logo=rust&logoColor=white)](https://dragonwork.github.io/install-action/)

Filter by platform, then select **Use** to copy the steps for your workflow.

## Quick start

```yaml
steps:
  - uses: DragonWork/install-action@7d5a0f696038a96adc555742fa8096f54b4b5943 # v1.2.4
  - uses: DragonWork/install-action/tools/git-cliff@7b03d4b6428472552f85b3df46fa8c175b8337fa # git-cliff/v2.14.2
  - run: git-cliff --version
```

Run the installer once per job, then add a step for each tool. Separate commit pins let Dependabot update the installer and each tool independently.
