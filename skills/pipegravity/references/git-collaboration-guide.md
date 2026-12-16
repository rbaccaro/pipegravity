# Beginner Onboarding & Safe Git / GitHub Collaboration Playbook

Follow these beginner-friendly best practices whenever helping a user set up projects, share PipeGravity with teammates, or collaborate on GitHub repositories in Antigravity.

## 1. Installing PipeGravity for a Team Project vs. Globally

- **Global Install (All Projects on This Computer):**
  Installs into `~/.gemini/config/plugins/pipegravity` (`%USERPROFILE%\.gemini\config\plugins\pipegravity` on Windows):
  ```bash
  curl -fsSL https://raw.githubusercontent.com/rbaccaro/pipegravity/main/scripts/install.sh | bash
  ```
  *(Windows PowerShell: `irm https://raw.githubusercontent.com/rbaccaro/pipegravity/main/scripts/install.ps1 | iex`)*
- **Per-Project / Team Install (Shared via Git):**
  Installs into `<workspace>/.agents/plugins/pipegravity` so teammates who clone or fork the repository get PipeGravity automatically:
  ```bash
  curl -fsSL https://raw.githubusercontent.com/rbaccaro/pipegravity/main/scripts/install.sh | bash -s -- --local
  ```
  Never edit `~/.gemini/config/config.json` by hand. Manage plugin state via `[pipegravity](customization://pipegravity)` if needed.

## 2. Starting From Scratch (`git init` + Identity + GitHub Auth)

Beginners often hit two hidden blockers on their first commit or push:
1. **Missing Git Author Identity (`Author identity unknown`):**
   - Check `git config user.name` and `git config user.email`.
   - If unset, ask the user what name and email they want on their commits (or help them use their GitHub noreply email) and set it cleanly—or let them fill it directly in PipeGravity's **Start Version History** card.
2. **GitHub CLI (`gh`) Sign-In:**
   - Check `gh --version` and `gh auth status`.
   - If `gh` is missing, offer to install it (`brew install gh` on macOS, `winget install --id GitHub.cli` on Windows, or official Linux package).
   - Guide sign-in with `gh auth login --web -p https` and explain each step in plain language.
3. **Safe `.gitignore` Before First Commit:**
   - Always ensure `.env`, `.env.*` (with `!.env.example`), `node_modules/`, `.DS_Store`, and build caches are in `.gitignore` before staging files.

## 3. Forking & Collaborating on an Existing GitHub Project

When a user wants to customize or contribute to someone else's GitHub repository (e.g., `https://github.com/org/project`):

1. **Fork + Clone in One Step (Starting Fresh):**
   - Run `gh repo fork <owner>/<repo> --clone` inside their projects folder (e.g., `~/Documents/Apps/`).
   - Tell the user how to open that new folder as a workspace in Antigravity (**New Project `+`** in App or **File → Open Folder...** in IDE), then call `open_pipegravity` on it.
2. **Already Cloned Someone Else's Repo (`origin` Is Read-Only):**
   - If the user cloned a repo directly (`git clone https://github.com/org/project`) and lacks push access, run `gh repo fork --remote=true` (or guide them to click **🍴 Fork to My GitHub** in PipeGravity's **Pipeline → GitHub Sync & PRs** card).
   - This automatically sets `origin` to the user's fork and `upstream` to the original repository.
3. **Always Work on a Feature Branch (Never Directly on `main`):**
   - Before making edits for a Pull Request or risky experiment, create a descriptive branch (`git checkout -b feat/<short-topic>` or click **+ New Safe Branch** in PipeGravity).
   - Explain in plain English: *"We're working on a separate branch (`feat/...`) so your `main` copy stays clean and safe."*
4. **Keeping a Fork Updated (`Sync Upstream`):**
   - Fetch from `upstream` (`git fetch upstream`) and fast-forward or rebase onto `upstream/<default-branch>`.
   - If a merge conflict ever happens, never leave the user stranded in a half-rebased state: explain which file has overlapping edits, help resolve it cleanly, and save a checkpoint.
5. **Opening a Pull Request (Draft vs. Ready):**
   - Run tests/checks first (`Fast Check` / `Full Verify`), ensure no secrets are staged, push the feature branch to `origin`, and open a PR (`gh pr create --draft` for early feedback, or `gh pr create` when ready for review).
   - When working in a fork, confirm whether the user wants the PR opened against **their own fork** (`--repo <user>/<repo>`) or contributed back to the **original upstream project** (`--repo <upstream-owner>/<repo>`).
