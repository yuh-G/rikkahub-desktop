# Official Arch Linux AUR Automation (`rikkahub-desktop-bin`)

This folder drives automatic zero-touch publishing of `rikkahub-desktop-bin` to the Arch User Repository (AUR) whenever a stable `v*.*.*` release tag is pushed on GitHub.

## One-time maintainer setup (3 minutes, works from Windows — no Linux PC required)

1. **Create an AUR account**: Register at <https://aur.archlinux.org/register>.
2. **Generate a dedicated Ed25519 SSH keypair** (in Windows PowerShell):
   ```powershell
   ssh-keygen -t ed25519 -C "rikkahub-aur-ci" -f "$HOME\.ssh\rikkahub_aur" -N ""
   ```
3. **Bind the public & private keys**:
   - Copy the **public key** (`Get-Content "$HOME\.ssh\rikkahub_aur.pub"`) into your AUR account profile (**My Account → SSH Public Key**) and save.
   - Copy the **private key** (`Get-Content -Raw "$HOME\.ssh\rikkahub_aur"`) into this GitHub repository's **Settings → Secrets and variables → Actions → New repository secret**:
     - `AUR_SSH_PRIVATE_KEY` *(required)*: full PEM/OpenSSH private key text including `-----BEGIN OPENSSH PRIVATE KEY-----` and `-----END OPENSSH PRIVATE KEY-----`.
     - `AUR_GIT_NAME` *(optional, defaults to `yuh-G`)*: Git commit author name on AUR.
     - `AUR_GIT_EMAIL` *(optional, defaults to `yuh-G@users.noreply.github.com`)*: Git commit author email on AUR.

## How releases work afterwards

- **Normal releases (zero manual steps)**: Whenever you push a stable release tag (e.g. `v2.0.0`, `v2.0.1`), `.github/workflows/build-linux.yml` automatically:
  1. Compiles and attaches `Rikkahub_<version>_linux_x64.tar.gz` to the GitHub Release;
  2. Computes the exact SHA-256 checksum and renders `PKGBUILD` + `.SRCINFO` via `render-aur.ts`;
  3. Clones `ssh://aur@aur.archlinux.org/rikkahub-desktop-bin.git` (creating the AUR package automatically on the first push!) and pushes to `master`.
- **Pre-release tags** (tags containing `-`, such as `v2.0.0-preview-v8`) skip automatic AUR push so daily `yay -Syu` users stay on stable releases.
- **Manual trigger**: From **GitHub Actions → Build Linux Desktop & Server Archive → Run workflow**, you can tick `publish_aur` on any already-published release version to initialize or re-sync AUR on demand.
